// Mounted into disposable Docker images only. No production fixture endpoints.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createServer,request} from 'node:http';
import {randomUUID,createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {stat} from 'node:fs/promises';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {openDb} from '/app/dist/db.js';
import {createApp} from '/app/dist/app.js';
import {LoginLimits} from '/app/dist/loginLimits.js';
import {passwordQueue,hashPassword} from '/app/dist/passwords.js';
import {loadIngressConfig} from '/app/dist/ingress.js';

assert.equal(process.env.STUDYPILOT_MIXED_FIXTURE,'1');
assert.equal(process.env.DATABASE_URL,'');
const candidate=process.env.STUDYPILOT_BENCH_ROLE==='candidate';
const policyModule=candidate?await import('/app/dist/authPolicies.js'):undefined;
const sqlite=process.env.STUDYPILOT_BENCH_DIALECT==='sqlite';
const path='/tmp/studypilot-mixed-test.sqlite';
const summary=values=>{const sorted=[...values].sort((a,b)=>a-b);return sorted.length?{samples:sorted.length,medianMs:sorted[Math.ceil(sorted.length*.5)-1],p95Ms:sorted[Math.ceil(sorted.length*.95)-1],maxMs:sorted.at(-1)}:{samples:0};};
const sha=value=>createHash('sha256').update(value).digest('hex');
const url=sqlite?undefined:new URL(process.env.TEST_DATABASE_URL);
if(url){assert.match(url.hostname,/^studypilot-auth-bench-[a-f0-9]+-pg$/);assert.equal(url.pathname,'/studypilot_mixed_test');}
const schema=process.env.STUDYPILOT_BENCH_SCHEMA;
if(schema){assert.match(schema,/^studypilot_test_[a-f0-9]+$/);url?.searchParams.set('options',`-c search_path=${schema}`);}
const open=()=>openDb(path,{databaseUrl:url?.toString()??''});
let phase='initialization';

async function serverWorker(){
  phase='server-startup';
  const db=await open(),login=new LoginLimits(db),policies=candidate?new policyModule.AuthPolicies(db):undefined;
  await login.initialize();await policies?.initialize();
  let measuring=false,peakActive=0,peakWaiting=0;const metrics={};
  const record=(name,start)=>{if(measuring)(metrics[name]??=[]).push(performance.now()-start);};
  const begin=login.begin.bind(login);login.begin=async(...args)=>{const start=performance.now();let ticket;try{ticket=await begin(...args);}finally{record('loginAdmission',start);}if('retryAfter'in ticket)return ticket;
    return{...ticket,async finish(...args){const start=performance.now();try{return await ticket.finish(...args);}finally{record('loginCompletion',start);}},async commit(...args){const start=performance.now();try{return await ticket.commit(...args);}finally{record('loginCompletion',start);}}};};
  if(policies){const begin=policies.begin.bind(policies);policies.begin=async(mode,...args)=>{const start=performance.now();let ticket;try{ticket=await begin(mode,...args);}finally{record(mode==='work'?'workAdmission':'routeAdmission',start);}return{...ticket,async finish(...args){const start=performance.now();try{return await ticket.finish(...args);}finally{record(mode==='work'?'workCompletion':'routeCompletion',start);}}};};
    const accept=policies.request.bind(policies);policies.request=async(...args)=>{const start=performance.now();try{return await accept(...args);}finally{record('requestTransaction',start);}};}
  const run=passwordQueue.run.bind(passwordQueue);passwordQueue.run=operation=>{const result=run(operation);if(measuring){peakActive=Math.max(peakActive,passwordQueue.status.active);peakWaiting=Math.max(peakWaiting,passwordQueue.status.waiting);}return result;};
  let deliveries=0;
  const app=createApp(db,{loginLimits:login,authPolicies:policies,ingress:loadIngressConfig({INGRESS_MODE:'trusted-proxy',TRUSTED_PROXY_CIDRS:'127.0.0.2/32'}),mailer:{enabled:true,async send(){deliveries++;}}});
  const backend=app.listen(0,'127.0.0.1');await new Promise(resolve=>backend.once('listening',resolve));
  const proxy=createServer((incoming,outgoing)=>{const headers={...incoming.headers},identity=headers['x-studypilot-bench-client'];delete headers['x-studypilot-bench-client'];
    if(typeof identity!=='string'||! /^(192\.0\.2|198\.51\.100)\.\d{1,3}$/.test(identity)){outgoing.writeHead(400);outgoing.end();return;}
    headers['x-forwarded-for']=identity;const upstream=request({host:'127.0.0.1',port:backend.address().port,localAddress:'127.0.0.2',path:incoming.url,method:incoming.method,headers},response=>{outgoing.writeHead(response.statusCode,response.headers);response.pipe(outgoing);});upstream.on('error',()=>{outgoing.writeHead(502);outgoing.end();});incoming.pipe(upstream);
  }).listen(0,'127.0.0.1');await new Promise(resolve=>proxy.once('listening',resolve));
  const loop=monitorEventLoopDelay({resolution:10});loop.enable();
  process.on('message',async message=>{try{if(message.op==='measure'){measuring=true;for(const key of Object.keys(metrics))delete metrics[key];peakActive=0;peakWaiting=0;loop.reset();process.send({id:message.id,value:true});}
    else if(message.op==='cleanup'){const start=performance.now();let failures=0,value;
      for(const operation of [()=>login.sweep(),...(policies?[()=>policies.sweep(),async()=>{value=await policyModule.cleanupAuthTokens(db);}]:[])])try{await operation();}catch{failures++;}
      process.send({id:message.id,value:{durationMs:performance.now()-start,tokenCleanup:value??null,failures}});}
    else if(message.op==='stats')process.send({id:message.id,value:{metrics,peakActive,peakWaiting,queue:passwordQueue.status,deliveries,eventLoop:{p95Ms:loop.percentile(95)/1e6,maxMs:loop.max/1e6},resource:process.resourceUsage()}});
    else if(message.op==='stop'){loop.disable();await new Promise(resolve=>proxy.close(resolve));await new Promise(resolve=>backend.close(resolve));await db.close();process.send({id:message.id,value:true});process.disconnect();}
  }catch{process.send({id:message.id,failed:true});}});
  process.send({ready:true,port:proxy.address().port});
}

async function coordinator(){
  let admin,db,schemaCreated=false;const children=[];let healthTimer;const healthPending=[];
  try{
    if(!sqlite){assert.ok(schema);const{Pool}=createRequire('/app/package.json')('pg');const plain=new URL(url);plain.search='';admin=new Pool({connectionString:plain.toString(),connectionTimeoutMillis:5000,max:1});await admin.query(`CREATE SCHEMA "${schema}"`);schemaCreated=true;}
    phase='fixture-seed';db=await open();const stored=await hashPassword('synthetic-benchmark-123'),fixtures=[];
    await db.transaction(async tx=>{for(let round=0;round<33;round++){const fixture={};for(const role of ['login','forgot','reset','verify','resend','change','confirm','study']){
      const id=randomUUID(),email=`${role}-${round}@example.test`,session=randomUUID();await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[id,email,stored]);await tx.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)',[sha(session),id,Date.now()+86400000]);
      const token=randomUUID(),purpose=role==='reset'?'password_reset':role==='confirm'?'change_email':'verify';
      if(['reset','verify','confirm'].includes(role))await tx.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,new_email,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',[randomUUID(),id,purpose,sha(token),purpose==='change_email'?`confirmed-${round}@example.test`:null,Date.now()+86400000,Date.now()]);
      fixture[role]={id,email,cookie:`sp_session=${session}`,token};
    }fixtures.push(fixture);}
    const owner=fixtures[0].study.id;for(let i=0;i<4096;i++)await tx.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?,?)',[randomUUID(),owner,'verify',sha(`synthetic-obsolete-${i}`),Date.now()-172800000,null,Date.now()-259200000]);});
    const storage=async()=>sqlite?(await stat(path)).size:Number((await db.get("SELECT COALESCE(SUM(pg_total_relation_size(quote_ident(current_schema()) || '.' || quote_ident(tablename))),0) AS bytes FROM pg_tables WHERE schemaname=current_schema() AND (tablename LIKE 'auth_%' OR tablename='sessions')")).bytes);
    const storageBefore=await storage();
    async function launch(){const child=fork(new URL(import.meta.url),['--server'],{stdio:['ignore','ignore','ignore','ipc'],env:process.env});let sequence=0;const pending=new Map();let port;
      await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(new Error('Synthetic benchmark worker startup'));},20000);child.on('message',message=>{if(message.failed&&message.id===undefined){clearTimeout(timer);child.kill();reject(new Error('Synthetic worker startup rejected'));}if(message.ready){clearTimeout(timer);port=message.port;resolve();}const waiter=pending.get(message.id);if(waiter){clearTimeout(waiter.timer);pending.delete(message.id);message.failed?waiter.reject(new Error('Synthetic worker operation failed')):waiter.resolve(message.value);}});child.on('error',()=>{clearTimeout(timer);reject(new Error('Synthetic worker failed'));});});
      const worker={child,port,send(op){const id=++sequence;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject,timer:setTimeout(()=>{pending.delete(id);reject(new Error('Synthetic worker operation deadline'));},20000)});child.send({id,op});});}};children.push(worker);return worker;}
    phase='worker-launch';await launch();await launch();
    const timings={},successfulTimings={},cleanup=[],statuses={};let cleanupFailures=0;
    const send=async(worker,method,path,body,cookie,ip='192.0.2.1',measure=false,label=path)=>{const start=performance.now(),response=await fetch(`http://127.0.0.1:${worker.port}${path}`,{method,headers:{'Content-Type':'application/json','X-StudyPilot-Bench-Client':ip,...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});await response.arrayBuffer();if(measure){const elapsed=performance.now()-start;(timings[label]??=[]).push(elapsed);if(response.status<400)(successfulTimings[label]??=[]).push(elapsed);}return response.status;};
    const health=[];healthTimer=setInterval(()=>{healthPending.push((async()=>{const start=performance.now();assert.equal(await send(children[0],'GET','/api/health'),200);health.push(performance.now()-start);})());},50);
    let started;
    for(let round=0;round<33;round++){phase=`round-${round}`;if(round===3){await Promise.all(children.map(child=>child.send('measure')));started=performance.now();health.length=0;}const f=fixtures[round],measure=round>=3,ip=`192.0.2.${round+10}`;
      const cleanupPromise=children[round%2].send('cleanup').then(value=>{if(measure){cleanup.push(value.durationMs);cleanupFailures+=value.failures;}}).catch(error=>{phase=`round-${round}-cleanup`;throw error;});
      const operations=[
        [0,'POST','/api/auth/login',{email:f.login.email,password:'synthetic-benchmark-123'},undefined,200,'login'],
        [1,'POST','/api/auth/register',{email:`registered-${round}@example.test`,password:'synthetic-benchmark-123'},undefined,201,'registration'],
        [0,'POST','/api/auth/forgot',{email:f.forgot.email},undefined,200,'forgot'],
        [1,'POST','/api/auth/reset',{token:f.reset.token,newPassword:'synthetic-benchmark-123'},undefined,200,'reset'],
        [0,'POST','/api/auth/verify-email',{token:f.verify.token},undefined,200,'verification'],
        [1,'POST','/api/auth/resend-verification',{},f.resend.cookie,202,'resend'],
        [0,'PATCH','/api/auth/email',{newEmail:`new-request-${round}@example.test`,password:'synthetic-benchmark-123'},f.change.cookie,202,'emailChange'],
        [1,'POST','/api/auth/confirm-email-change',{token:f.confirm.token},f.confirm.cookie,200,'confirmation'],
        [0,'GET','/api/classes',undefined,f.study.cookie,200,'studyRead'],
      ];
      await Promise.all([...operations.map(async([index,method,path,body,cookie,expected,label])=>{const status=await send(children[index],method,path,body,cookie,ip,measure,label);
        // Immutable P2-B1 has unbounded/no-retry SQLite transactions on these
        // routes. Record its real busy failures; never call them fast successes.
        if(!(status===expected||status===503||(!candidate&&sqlite&&status===500))){phase=`round-${round}-${label}-status-${status}`;throw new Error('Synthetic mixed operation rejected');}
        if(measure){const counts=statuses[label]??={};counts[status]=(counts[status]??0)+1;}}),cleanupPromise]);
    }
    const elapsedMs=performance.now()-started;
    phase='burst';
    const burstStart=performance.now();const burst=await Promise.all(Array.from({length:32},(_,i)=>send(children[i%2],'POST','/api/auth/login',{email:`missing-burst-${i}@example.test`,password:'synthetic-benchmark-123'},undefined,`198.51.100.${i+1}`)));const burstMs=performance.now()-burstStart;
    if(!burst.every(status=>[401,503].includes(status))){phase=`burst-statuses-${[...new Set(burst)].join('-')}`;throw new Error('Synthetic burst response invalid');}
    phase='queue-recovery';assert.equal(await send(children[0],'POST','/api/auth/login',{email:fixtures[0].login.email,password:'synthetic-benchmark-123'},undefined,'198.51.100.200'),200);
    clearInterval(healthTimer);healthTimer=undefined;await Promise.all(healthPending);
    phase='worker-statistics';const workers=await Promise.all(children.map(child=>child.send('stats')));for(const worker of workers)assert.deepEqual(worker.queue,{active:0,waiting:0});
    const combined={};for(const worker of workers)for(const[name,values]of Object.entries(worker.metrics))(combined[name]??=[]).push(...values);
    const rows={};for(const table of ['users','sessions','auth_tokens','auth_abuse_keys','auth_abuse_reservations',...(candidate?['auth_policy_keys','auth_policy_reservations','auth_policy_claims']:[])])rows[table]=Number((await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n);
    return{role:process.env.STUDYPILOT_BENCH_ROLE,dialect:process.env.STUDYPILOT_BENCH_DIALECT,node:process.version,warmups:3,samplesPerRoute:30,applicationProcesses:2,elapsedMs,authenticationOperationsPerSecond:240/(elapsedMs/1000),statuses,timings:Object.fromEntries(Object.entries(timings).map(([name,values])=>[name,summary(values)])),successfulTimings:Object.fromEntries(Object.entries(successfulTimings).map(([name,values])=>[name,summary(values)])),components:Object.fromEntries(Object.entries(combined).map(([name,values])=>[name,summary(values)])),cleanup:summary(cleanup),cleanupFailures,health:summary(health),burst:{requests:32,elapsedMs:burstMs,statuses:Object.fromEntries([...new Set(burst)].map(status=>[status,burst.filter(value=>value===status).length]))},workers:workers.map(({metrics,...rest})=>rest),storageBeforeBytes:storageBefore,storageAfterBytes:await storage(),rows};
  }finally{
    clearInterval(healthTimer);await Promise.allSettled(healthPending);
    for(const worker of children){try{await worker.send('stop');}finally{if(worker.child.exitCode===null&&worker.child.connected)worker.child.kill();}}
    await db?.close();if(admin){try{if(schemaCreated)await admin.query(`DROP SCHEMA "${schema}" CASCADE`);}finally{await admin.end();}}
  }
}
try{if(process.argv.includes('--server'))await serverWorker();else process.stdout.write(JSON.stringify(await coordinator()));}
catch(error){process.stderr.write(`Synthetic mixed authentication benchmark failed during ${phase}; ${error?.name??'Error'}; private details suppressed.\n`);process.send?.({failed:true});process.exitCode=1;}
