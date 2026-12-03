import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,openSync,closeSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {syntheticPolicyDockerArgs} from '../test/support/policyConfig.mjs';

const checkpoint='578b8530c7b1f7cde5936e0eed3b647b62d45525';
const repo=fileURLToPath(new URL('../',import.meta.url));
const evidence=mkdtempSync(join(tmpdir(),'studypilot-academic-recovery-'));
const observations=join(evidence,'observations');mkdirSync(observations);
const prefix=`studypilot-rollback-${randomUUID().replaceAll('-','').slice(0,12)}`;
const pg=prefix+'-pg',network=prefix+'-network',app=prefix+'-app',volume=prefix+'-sqlite';
const roots={candidate:repo,p5d:join(evidence,'p5d')};
let phase='build',createdApp=false,createdPg=false,createdNetwork=false,createdVolume=false;
const results=[];
const docker=(args,options={})=>execFileSync('docker',args,{cwd:repo,encoding:'utf8',maxBuffer:16*1024*1024,stdio:['pipe','pipe','pipe'],...options}).trim();
const stop=()=>{if(createdApp){docker(['stop',app]);docker(['rm','-v',app]);createdApp=false;}};
function build(role){
  if(role==='p5d'){
    assert.equal(execFileSync('git',['rev-parse',`${checkpoint}^{commit}`],{cwd:repo,encoding:'utf8'}).trim(),checkpoint);
    mkdirSync(roots.p5d);const archive=join(evidence,'p5d.tar');
    execFileSync('git',['archive','--format=tar','--output',archive,checkpoint],{cwd:repo});
    execFileSync('tar',['-xf',archive,'-C',roots.p5d]);
  }
  const identity=join(evidence,role+'-image.id'),fd=openSync(join(evidence,role+'-build.log'),'w');
  try{execFileSync('docker',['build','--iidfile',identity,roots[role]],{cwd:repo,stdio:['ignore',fd,fd]});}finally{closeSync(fd);}
  console.log(`Built academic ${role} image with its own manifests/lockfiles.`);return readFileSync(identity,'utf8').trim();
}
function settings(dialect,role,profile=1){
  const url=new URL(`postgresql://studypilot@${pg}/studypilot_academic_recovery_test`);url.searchParams.set('options',`-c extra_float_digits=${profile}`);
  return {env:{...process.env,DATABASE_URL:dialect==='postgres'?url.toString():''},args:[
    '--network',dialect==='postgres'?network:'none','--env','DATABASE_URL','--env','NODE_ENV=production','--env','INGRESS_MODE=direct','--env','TRUSTED_PROXY_CIDRS=',
    '--env',`AUTH_RATE_LIMIT_KEY=${'17'.repeat(32)}`,...syntheticPolicyDockerArgs,'--env','MAIL_API_KEY=','--env','MAIL_PROVIDER=brevo',
    '--env','DB_PATH=/data/studypilot.db','--env','STUDYPILOT_ROLLBACK_FIXTURE=1',
    '--env',`COURSE_CREDIT_LEGACY_OBSERVATION_FILE=/credit-observations/${dialect}.json`,
    '--mount',`type=bind,source=${resolve(repo,'test/support')},target=/review,readonly`,
    '--mount',`type=bind,source=${observations},target=/credit-observations`,
    '--mount',`type=bind,source=${roots[role]},target=/academic-source,readonly`,
    ...(dialect==='sqlite'?['--mount',`type=volume,source=${volume},target=/data`]:[]),
  ]};
}
const rpc=command=>JSON.parse(docker(['exec','-i',app,'node','/review/rollbackProbe.mjs'],{input:JSON.stringify(command)}));
const request=(path,method='GET',data,cookie)=>rpc({op:'request',path,method,data,cookie});
const snapshot=()=>rpc({op:'academic-snapshot'});
async function launch(image,dialect,role,profile=1){
  const s=settings(dialect,role,profile);docker(['run','--detach','--name',app,...s.args,image],{env:s.env});createdApp=true;
  let ready=false;for(let i=0;i<100;i++){try{if(request('/api/health').status===200){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
  assert.ok(ready,'Academic recovery app did not become ready');
}
function login(who){const r=request('/api/auth/login','POST',{email:`academic-${who}@example.test`,password:'synthetic-recovery-123'});assert.equal(r.status,200);return r.cookies[0].split(';')[0];}
const matrix=[1,3,6,12,.1,.2,.25,.5,1.25,.3333333333333333,1.2345678901234567,1e-20,1e-40,1e-46,1e-100,Number.MIN_VALUE,2.2250738585072014e-308,11.999999999999998];
try{
  const candidate=build('candidate'),p5d=build('p5d');
  writeFileSync(join(evidence,'images.json'),JSON.stringify({checkpoint,candidate,p5d},null,2));
  docker(['network','create','--internal',network]);createdNetwork=true;
  docker(['run','--detach','--name',pg,'--network',network,'--env','POSTGRES_HOST_AUTH_METHOD=trust','--env','POSTGRES_DB=studypilot_academic_recovery_test','--env','POSTGRES_USER=studypilot','postgres:16-alpine']);createdPg=true;
  let ready=false;for(let i=0;i<100;i++){try{docker(['exec',pg,'pg_isready','-h','127.0.0.1','-U','studypilot','-d','studypilot_academic_recovery_test']);ready=true;break;}catch{}await new Promise(r=>setTimeout(r,100));}assert.ok(ready);
  docker(['volume','create',volume]);createdVolume=true;
  for(const dialect of ['sqlite','postgres']){
    phase=`${dialect}: seed original credits through 014`;
    const s=settings(dialect,'candidate');
    const legacy=JSON.parse(docker(['run','--rm','-i',...s.args,'--entrypoint','node',candidate,'/review/rollbackProbe.mjs'],{env:s.env,input:JSON.stringify({op:'academic-seed'})}));
    const boundaryId=legacy.rows.find(r=>r.semesterLabel==='Boundary'&&r.grade==='A').id;
    phase=`${dialect}: immutable P5-D observes original legacy API values`;
    await launch(p5d,dialect,'p5d');assert.deepEqual(snapshot(),legacy);
    if(dialect==='postgres')assert.equal(rpc({op:'academic-profile'}).profile,'1');
    const legacyCookie=login('alice'),legacyRead=request('/api/courses','GET',undefined,legacyCookie);
    assert.equal(legacyRead.status,200);
    for(const row of legacy.rows.filter(r=>r.userId==='academic-alice'))assert.deepEqual(legacyRead.data.find(r=>r.id===row.id),{id:row.id,semesterLabel:row.semesterLabel,courseName:row.courseName,creditHours:row.creditHours,grade:row.grade});
    stop();
    phase=`${dialect}: candidate applies actual 015`;await launch(candidate,dialect,'candidate');
    const upgraded=snapshot();assert.deepEqual(upgraded.rows,legacy.rows);assert.deepEqual(upgraded.academics,legacy.academics);
    assert.equal(upgraded.type,dialect==='postgres'?'double precision':'REAL');
    assert.equal(upgraded.ledger.filter(r=>r.id.startsWith('015_')).length,dialect==='postgres'?1:0);
    phase=`${dialect}: candidate API login`;
    const alice=login('alice'),bob=login('bob');const precision=[];
    phase=`${dialect}: candidate precision matrix`;
    for(const [i,creditHours]of matrix.entries()){
      const grade=['A','F',null][i%3];const r=request('/api/courses','POST',{semesterLabel:'Precision',courseName:`Synthetic boundary ${i}`,creditHours,grade},alice);
      assert.equal(r.status,201);assert.ok(Object.is(r.data.creditHours,creditHours));precision.push(r.data);
    }
    assert.equal(request(`/api/courses/${boundaryId}`,'PATCH',{grade:'A'},bob).status,404);
    const before=snapshot();stop();
    if(dialect==='postgres'){
      phase='postgres: demonstrate immutable P5-D requires a controlled output profile';
      await launch(p5d,dialect,'p5d',0);assert.deepEqual(rpc({op:'academic-profile'}),{profile:'0',near_twelve:12});
      const imprecise=request('/api/courses','GET',undefined,alice);assert.equal(imprecise.status,200);
      const nearTwelve=precision.find(r=>r.creditHours===11.999999999999998);
      assert.equal(imprecise.data.find(r=>r.id===nearTwelve.id).creditHours,12);stop();
    }
    phase=`${dialect}: immutable P5-D read/write`;await launch(p5d,dialect,'p5d');
    assert.deepEqual(snapshot(),before);assert.equal(request('/api/auth/me','GET',undefined,alice).status,200);
    const read=request('/api/courses','GET',undefined,alice);assert.equal(read.status,200);
    for(const row of precision)assert.deepEqual(read.data.find(r=>r.id===row.id),row);
    for(const creditHours of [1.2345678901234567,1e-100,Number.MIN_VALUE]){
      const r=request('/api/courses','POST',{semesterLabel:'Recovery writes',courseName:'Synthetic recovery',creditHours,grade:'F'},alice);
      assert.equal(r.status,201);assert.ok(Object.is(r.data.creditHours,creditHours));
      const updatedCredit=creditHours===1e-100?1.2345678901234567:creditHours===Number.MIN_VALUE?1e-46:1e-100;
      const updated=request(`/api/courses/${r.data.id}`,'PATCH',{creditHours:updatedCredit,grade:null},alice);
      assert.equal(updated.status,200);assert.ok(Object.is(updated.data.creditHours,updatedCredit));assert.equal(updated.data.grade,null);
      assert.equal(request(`/api/courses/${r.data.id}`,'PATCH',{courseName:'Forbidden'},bob).status,404);
    }
    const unrelated=request(`/api/courses/${boundaryId}`,'PATCH',{courseName:'Synthetic unrelated rename'},alice);assert.equal(unrelated.status,200);assert.equal(unrelated.data.creditHours,.1);
    const after=snapshot();stop();
    phase=`${dialect}: immutable P5-D restart`;await launch(p5d,dialect,'p5d');assert.deepEqual(snapshot(),after);stop();
    phase=`${dialect}: candidate return`;await launch(candidate,dialect,'candidate');assert.deepEqual(snapshot(),after);
    assert.equal(request('/api/auth/me','GET',undefined,alice).status,200);assert.equal(request('/api/auth/me','GET',undefined,bob).status,200);
    const returned=request('/api/courses','GET',undefined,alice);assert.equal(returned.status,200);
    for(const row of after.rows.filter(r=>r.userId==='academic-alice'))assert.deepEqual(returned.data.find(r=>r.id===row.id),{id:row.id,semesterLabel:row.semesterLabel,courseName:row.courseName,creditHours:row.creditHours,grade:row.grade});
    assert.equal(request(`/api/courses/${boundaryId}`,'PATCH',{grade:'F'},bob).status,404);
    assert.equal(snapshot().type,dialect==='postgres'?'double precision':'REAL');stop();
    const result={dialect,status:'passed',checkpoint,boundaryRecords:matrix.length,legacyValuesAndExactAcademicOutputsPreserved:true,FAndPendingPreserved:true,readCreateUpdateOwnershipAndUnrelatedEdits:true,restartAndCandidateReturn:true,newerLedgerAccepted:true,noColumnNarrowing:true,historicalPostgresRequiresExternalProfile:dialect==='postgres'};
    results.push(result);console.log(JSON.stringify(result));
  }
  console.log(`Academic recovery evidence: ${evidence}`);
}catch(error){
  const location=String(error?.stack??'').split('\n').find(line=>line.includes('test-academic-recovery.mjs:'))?.trim();
  writeFileSync(join(evidence,'failure.json'),JSON.stringify({phase,name:error?.name,code:error?.code,location},null,2));
  process.exitCode=1;console.error(`Academic recovery failed during ${phase}; ${location??'no source location'}; private responses suppressed. Evidence: ${evidence}`);
}finally{
  const cleanupFailures=[];
  try{stop();}catch{cleanupFailures.push(app);}
  if(createdPg)try{docker(['stop',pg]);docker(['rm','-v',pg]);}catch{cleanupFailures.push(pg);}
  if(createdVolume)try{docker(['volume','rm',volume]);}catch{cleanupFailures.push(volume);}
  if(createdNetwork)try{docker(['network','rm',network]);}catch{cleanupFailures.push(network);}
  if(cleanupFailures.length)process.exitCode=1;
  writeFileSync(join(evidence,'results.json'),JSON.stringify({checkpoint,results,cleanupFailures},null,2));
}
