import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { LoginLimits, LOGIN_LEASE_MS, LOGIN_WINDOW_MS, type LoginLimiter, type LoginOutcome } from '../src/loginLimits.js';
import { PasswordService, HashQueue, AUTH_BUSY_MESSAGE } from '../src/passwords.js';
import { requireTestDatabaseUrl } from '../test/support/postgresSafety.js';

const BASELINE = '97fc5581e57eb568ff1e87989e231dfc5e1bce6c';
const postgres = process.argv.includes('--postgres');
process.env.DATABASE_URL = ''; process.env.DB_PATH = ':memory:'; process.env.NODE_ENV = 'test';
process.env.MAIL_API_KEY = ''; process.env.MAIL_PROVIDER = ''; process.env.AUTH_RATE_LIMIT_KEY = '17'.repeat(32);
process.env.INGRESS_MODE = 'direct'; process.env.TRUSTED_PROXY_CIDRS = '';
process.env.STUDYPILOT_TEST_POSTGRES = postgres ? '1' : '';
if (postgres) requireTestDatabaseUrl(process.env.TEST_DATABASE_URL);
const mode = process.argv.find(arg => arg.startsWith('--mode='))?.slice(7);
const samples = (values: number[]) => {
  const sorted = [...values].sort((a,b) => a-b);
  return { samples: sorted.length, medianMs: sorted[Math.ceil(sorted.length*.5)-1], p95Ms: sorted[Math.ceil(sorted.length*.95)-1], maxMs: sorted.at(-1) };
};

async function run() {
  const evidence = await mkdtemp(join(tmpdir(), 'studypilot-abuse-benchmark-'));
  if (!mode) {
    const results = [];
    for (const selected of ['memory','durable']) {
      const child = spawnSync(process.execPath, ['--import','tsx',fileURLToPath(import.meta.url),`--mode=${selected}`,...(postgres?['--postgres']:[])], { encoding:'utf8', env:process.env, maxBuffer:4*1024*1024 });
      assert.equal(child.status,0,'Private comparative benchmark failed');
      results.push(JSON.parse(child.stdout));
    }
    const report = { baseline:BASELINE, environment:{ node:process.version, platform:process.platform, architecture:process.arch, cpu:cpus()[0]?.model, logicalCpus:cpus().length, hostMemoryMiB:totalmem()/2**20, database:postgres?'postgres16-docker':'sqlite-file', constrained:false }, warmups:3, samples:30, results };
    await writeFile(join(evidence,'results.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report)); console.log(`Comparative benchmark evidence: ${evidence}`);
    return;
  }
  assert.ok(mode==='memory'||mode==='durable');
  const { durableTestPair, clockedDatabase, syntheticAbuseConfig } = await import('../test/support/durableLogin.ts');
  const pair = await durableTestPair();
  const admission: number[] = [], completion: number[] = []; let measuring = false;
  const historicPath = join(evidence,'historical-limiter.mts');
  await writeFile(historicPath,execFileSync('git',['show',`${BASELINE}:src/loginLimits.ts`],{encoding:'utf8'}));
  const { LoginLimits: MemoryLimits } = await import(pathToFileURL(historicPath).href);
  const legacy = (db: typeof pair.db): LoginLimiter => {
    const memory = new MemoryLimits();
    return { async begin(email,ip) {
      const ticket = memory.begin(email,ip);
      if ('retryAfter' in ticket) return ticket;
      let done = false;
      const finish = async (outcome:LoginOutcome) => { if(done)return{accepted:false}; done=true;return{accepted:true,retryAfter:ticket.finish(outcome==='success',outcome==='incorrect')}; };
      return { id:'benchmark-memory-only', finish, async commit(operation) {
        const result = await db.transaction(operation);
        const settled = await finish(result.authenticated?'success':'incorrect');
        return { ...settled,value:result.value };
      } };
    } };
  };
  const measure = (limiter:LoginLimiter):LoginLimiter => ({ async begin(email,ip) {
    const started=performance.now(),ticket=await limiter.begin(email,ip);if(measuring)admission.push(performance.now()-started);
    if('retryAfter'in ticket)return ticket;
    return {id:ticket.id,async finish(outcome){const start=performance.now();try{return await ticket.finish(outcome);}finally{if(measuring)completion.push(performance.now()-start);}},async commit(operation){const start=performance.now();try{return await ticket.commit(operation);}finally{if(measuring)completion.push(performance.now()-start);}}};
  } });
  const raw = [pair.db,pair.peer].map(db=>mode==='durable'?new LoginLimits(db,syntheticAbuseConfig()):legacy(db));
  const limiters = raw.map(measure);
  const servers:ReturnType<ReturnType<typeof createApp>['listen']>[]=[];
  const loop=monitorEventLoopDelay({resolution:10});loop.enable();
  try {
    for(let i=-3;i<30;i++){
      measuring=i>=0;const ticket=await limiters[i%2===0?0:1].begin('component@example.test','192.0.2.1');assert.ok('finish'in ticket);await ticket.finish('success');
    }
    const component={admission:samples(admission),completion:samples(completion)};admission.length=0;completion.length=0;measuring=false;
    const queue=new HashQueue();let peakActive=0,peakWaiting=0;
    const observe=()=>{peakActive=Math.max(peakActive,queue.status.active);peakWaiting=Math.max(peakWaiting,queue.status.waiting);};
    const queueRun=queue.run.bind(queue);
    queue.run=operation=>{const pending=queueRun(operation);observe();return pending;};
    for(let i=0;i<2;i++){
      const app=createApp(i?pair.peer:pair.db,{loginLimits:limiters[i],passwords:new PasswordService(queue),mailer:{enabled:false,async send(){}}});
      const server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));servers.push(server);
    }
    const bases=servers.map(server=>`http://127.0.0.1:${(server.address()as AddressInfo).port}`);
    const send=(index:number,path:string,body?:unknown)=>fetch(bases[index%2]+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const registered=await send(0,'/api/auth/register',{email:'http@example.test',password:'synthetic-password-123'});assert.equal(registered.status,201);await registered.json();
    const record=(await pair.db.get('SELECT password_hash FROM users WHERE email=?',['http@example.test']))!.password_hash as string;
    for(let i=0;i<24;i++)await pair.db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[`synthetic-burst-${i}`,`burst-${i}@example.test`,record]);
    const http:number[]=[];
    for(let i=-3;i<30;i++){
      measuring=i>=0;const started=performance.now(),response=await send(i%2===0?0:1,'/api/auth/login',{email:'http@example.test',password:'synthetic-password-123'});assert.equal(response.status,200);await response.json();if(i>=0)http.push(performance.now()-started);
    }
    const httpResult={latency:samples(http),admission:samples(admission),completionIncludingSession:samples(completion)};
    admission.length=0;completion.length=0;measuring=true;
    const concurrentStarted=performance.now();
    await Promise.all(Array.from({length:16},async(_,i)=>{const ticket=await limiters[i%2].begin(`concurrent-${i}@example.test`,'198.51.100.1');assert.ok('finish'in ticket);await ticket.finish('cancelled');}));
    const elapsedMs=performance.now()-concurrentStarted;
    const concurrent={instances:2,operations:16,elapsedMs,operationsPerSecond:16000/elapsedMs,admissionIncludingContention:samples(admission),completionIncludingContention:samples(completion)};
    measuring=false;
    const health:number[]=[];let probing=true;
    const probe=(async()=>{while(probing){const started=performance.now();assert.equal((await send(0,'/api/health')).status,200);health.push(performance.now()-started);await new Promise(done=>setTimeout(done,20));}})();
    const burstStarted=performance.now();
    const responses=await Promise.all(Array.from({length:24},(_,i)=>send(i,'/api/auth/login',{email:`burst-${i}@example.test`,password:'synthetic-password-123'})));
    probing=false;await probe;
    for(const response of responses){assert.ok([200,503].includes(response.status));const body=await response.json();if(response.status===503){assert.deepEqual(body,{error:AUTH_BUSY_MESSAGE});assert.equal(response.headers.get('Retry-After'),'1');}}
    assert.equal((await send(0,'/api/auth/login',{email:'http@example.test',password:'synthetic-password-123'})).status,200);
    assert.deepEqual(queue.status,{active:0,waiting:0});assert.ok(peakActive<=2&&peakWaiting<=8);
    const burst={requests:24,status200:responses.filter(r=>r.status===200).length,status503:responses.filter(r=>r.status===503).length,elapsedIncludingRecoveryMs:performance.now()-burstStarted,peakActive,peakWaiting,recovered:true,health:samples(health)};
    let cleanup:unknown;
    if(mode==='durable'){
      let now=Date.now();const limits=new LoginLimits(clockedDatabase(pair.db,()=>now),syntheticAbuseConfig());
      for(let i=0;i<128;i++){const ticket=await limits.begin(`cleanup-${i}@example.test`,`198.18.0.${i+1}`);assert.ok('finish'in ticket);await ticket.finish('incorrect');}
      const before=Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_abuse_keys'))!.n);now+=900_001;const batches:number[]=[];
      for(let i=0;i<4;i++){const start=performance.now();await limits.sweep();batches.push(performance.now()-start);}
      const after=Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_abuse_keys'))!.n);
      const leaseBatches:number[]=[];
      for(let batch=0;batch<3;batch++){
        // Global slots precede the targeted IP slots, so this admission must
        // reconcile all 8 + 30 distinct expired reservations under one guard.
        for(let i=0;i<8;i++){const ticket=await limits.begin(`lease-global-${batch}-${i}@example.test`,`198.19.0.${i+1}`);assert.ok('finish'in ticket);}
        for(let i=0;i<30;i++){const ticket=await limits.begin(`lease-target-${batch}-${i}@example.test`,'203.0.113.1');assert.ok('finish'in ticket);}
        now+=LOGIN_LEASE_MS;
        const start=performance.now();assert.deepEqual(await limits.begin('lease-fresh@example.test','203.0.113.1'),{retryAfter:900});leaseBatches.push(performance.now()-start);
        assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_abuse_reservations'))!.n),0);
        now+=LOGIN_WINDOW_MS+1;await limits.sweep();await limits.sweep();
        assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_abuse_keys'))!.n),0);
      }
      const bytes=postgres?Number((await pair.db.get("SELECT SUM(pg_total_relation_size((quote_ident(current_schema()) || '.' || quote_ident(tablename))::regclass)) AS bytes FROM pg_tables WHERE schemaname=current_schema() AND tablename IN ('auth_abuse_control','auth_abuse_keys','auth_abuse_reservations')"))!.bytes):Number((await pair.db.get('PRAGMA page_count'))!.page_count)*Number((await pair.db.get('PRAGMA page_size'))!.page_size);
      assert.equal(before,256);assert.equal(after,0);cleanup={seededKeys:before,remainingKeys:after,boundedBatches:samples(batches),leaseRecovery:{expiredPerAdmission:38,latency:samples(leaseBatches)},allocatedBytes:bytes,allocationScope:postgres?'three-abuse-tables-including-indexes':'whole-synthetic-sqlite-database'};
    }
    loop.disable();
    console.log(JSON.stringify({mode,component,http:httpResult,concurrent,burst,cleanup,eventLoop:{p95Ms:loop.percentile(95)/1e6,maxMs:loop.max/1e6},processMaxRssMiB:process.resourceUsage().maxRSS/1024}));
  } finally {loop.disable();await Promise.all(servers.map(server=>new Promise<void>(done=>server.close(()=>done()))));await pair.close();}
}

try { await run(); }
catch { console.error('Synthetic comparative benchmark failed; private responses suppressed.');process.exitCode=1; }
