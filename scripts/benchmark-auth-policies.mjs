import assert from 'node:assert/strict';
import{execFileSync}from'node:child_process';
import{mkdtempSync,mkdirSync,openSync,closeSync,readFileSync,writeFileSync}from'node:fs';
import{tmpdir,cpus,totalmem}from'node:os';
import{join,resolve}from'node:path';
import{fileURLToPath}from'node:url';
import{randomUUID}from'node:crypto';
import{syntheticPolicyDockerArgs}from'../test/support/policyConfig.mjs';
const BASELINE='40c824122b2653534c59cf2011b704a34702209a',repo=fileURLToPath(new URL('../',import.meta.url)),evidence=mkdtempSync(join(tmpdir(),'studypilot-auth-benchmark-'));
const prefix=`studypilot-auth-bench-${randomUUID().replaceAll('-','').slice(0,12)}`,network=`${prefix}-network`,pg=`${prefix}-pg`;let networkCreated=false,pgCreated=false;
const results=[],cleanupFailures=[];
const docker=(args,options={})=>execFileSync('docker',args,{cwd:repo,encoding:'utf8',maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe'],...options}).trim();
function build(role,commit){let root=repo;if(commit){assert.equal(execFileSync('git',['rev-parse',`${commit}^{commit}`],{cwd:repo,encoding:'utf8'}).trim(),commit);root=join(evidence,role);mkdirSync(root);const archive=join(evidence,`${role}.tar`);execFileSync('git',['archive','--format=tar','--output',archive,commit],{cwd:repo});execFileSync('tar',['-xf',archive,'-C',root]);}
  const identity=join(evidence,`${role}.id`),fd=openSync(join(evidence,`${role}-build.log`),'w');try{execFileSync('docker',['build','--iidfile',identity,root],{cwd:repo,stdio:['ignore',fd,fd]});}finally{closeSync(fd);}return readFileSync(identity,'utf8').trim();}
try{
  const images={p2b1:build('p2b1',BASELINE),candidate:build('candidate')};writeFileSync(join(evidence,'images.json'),JSON.stringify(images,null,2));
  docker(['network','create','--internal',network]);networkCreated=true;docker(['run','--detach','--name',pg,'--network',network,'--cpus','1','--memory','512m','--memory-swap','512m','--env','POSTGRES_HOST_AUTH_METHOD=trust','--env','POSTGRES_DB=studypilot_mixed_test','--env','POSTGRES_USER=studypilot','postgres:16-alpine']);pgCreated=true;
  let ready=false;for(let i=0;i<100;i++){try{docker(['exec',pg,'pg_isready','-h','127.0.0.1','-U','studypilot','-d','studypilot_mixed_test']);ready=true;break;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}assert.ok(ready);
  for(const dialect of ['sqlite','postgres'])for(const role of ['p2b1','candidate']){
    const url=new URL('postgresql://localhost');url.hostname=pg;url.username='studypilot';url.pathname='/studypilot_mixed_test';
    const schema=`studypilot_test_${randomUUID().replaceAll('-','')}`;
    const result=JSON.parse(docker(['run','--rm','--network',dialect==='postgres'?network:'none','--cpus','2','--memory','512m','--memory-swap','512m','--env','NODE_ENV=test','--env','DATABASE_URL=','--env','INGRESS_MODE=direct','--env','MAIL_API_KEY=','--env','MAIL_PROVIDER=','--env','APP_URL=https://synthetic.example.test','--env',`AUTH_RATE_LIMIT_KEY=${'17'.repeat(32)}`,...syntheticPolicyDockerArgs,'--env','STUDYPILOT_MIXED_FIXTURE=1','--env',`STUDYPILOT_BENCH_DIALECT=${dialect}`,'--env',`STUDYPILOT_BENCH_ROLE=${role}`,'--env',`STUDYPILOT_BENCH_SCHEMA=${schema}`,'--env','TEST_DATABASE_URL','--mount',`type=bind,source=${resolve(repo,'test/support')},target=/review,readonly`,'--entrypoint','node',images[role],'/review/mixedAuthBench.mjs'],{env:{...process.env,TEST_DATABASE_URL:dialect==='postgres'?url.toString():''}}));
    results.push(result);writeFileSync(join(evidence,'partial-results.json'),JSON.stringify(results,null,2));console.log(`${dialect}/${role}: mixed benchmark passed`);
  }
  const count=docker(['exec',pg,'psql','-U','studypilot','-d','studypilot_mixed_test','-Atc',"SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE 'studypilot_test_%'"]);assert.equal(count,'0');
  writeFileSync(join(evidence,'results.json'),JSON.stringify({baseline:BASELINE,images,environment:{cpu:cpus()[0]?.model,hostLogicalCpus:cpus().length,hostMemoryMiB:totalmem()/2**20,applicationContainer:{cpus:2,memoryMiB:512,swap:false,processes:2},postgresContainer:{version:'16-alpine',cpus:1,memoryMiB:512,swap:false},network:'isolated Docker network/loopback fixture proxy',sampleOrder:['p2b1','candidate'],nativePolicy:'16384/8/5; 34MiB; 2 active/8 waiting per process'},results},null,2));
}catch(error){process.exitCode=1;if(error.stderr)writeFileSync(join(evidence,'fixture-diagnostic.log'),String(error.stderr));console.error('Synthetic mixed benchmark failed; private errors suppressed.');}
finally{if(pgCreated){try{docker(['stop',pg]);docker(['rm','-v',pg]);}catch{cleanupFailures.push(pg);}}if(networkCreated){try{docker(['network','rm',network]);}catch{cleanupFailures.push(network);}}if(cleanupFailures.length)process.exitCode=1;writeFileSync(join(evidence,'cleanup.json'),JSON.stringify({cleanupFailures}));console.log(`Mixed benchmark evidence: ${evidence}`);}
