import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {AuthPolicies,PolicyRejected,loadPolicyConfig} from '../src/authPolicies.js';
import {AbuseUnavailable,loadAbuseConfig} from '../src/abuseStore.js';
import {PasswordService} from '../src/passwords.js';
import {createApp} from '../src/app.js';
import {loadIngressConfig} from '../src/ingress.js';
import type{Database,DbValue} from '../src/db.js';
import {durableTestPair,clockedDatabase,syntheticAbuseConfig} from './support/durableLogin.js';
import {testDialect} from './support/database.js';

const config=loadPolicyConfig({NODE_ENV:'test'});
const limits=(db:Database)=>new AuthPolicies(db,config,syntheticAbuseConfig());
async function bulk(db:Database,table:string,columns:string,rows:DbValue[][]){for(let start=0;start<rows.length;start+=200){const batch=rows.slice(start,start+200);await db.run(`INSERT INTO ${table} (${columns}) VALUES ${batch.map(row=>`(${row.map(()=>'?').join(',')})`).join(',')}`,batch.flat());}}
async function worker(db:Database,path?:string){
  const schema=testDialect==='postgres'?String((await db.get('SELECT current_schema() AS name'))!.name):'';
  const child=fork(new URL('./support/loginAbuseWorker.mjs',import.meta.url),[],{execArgv:['--import','tsx'],env:{...process.env,DATABASE_URL:'',INGRESS_MODE:'direct',AUTH_RATE_LIMIT_KEY:'17'.repeat(32),STUDYPILOT_ABUSE_TEST_PATH:path??'',STUDYPILOT_TEST_SCHEMA:schema},stdio:['ignore','ignore','ignore','ipc']});
  const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();let sequence=0;
  await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(new Error('Synthetic policy worker startup deadline'));},20000);child.on('message',(message:any)=>{if(message.ready){clearTimeout(timer);resolve();}if(message.failed&&message.id===undefined){clearTimeout(timer);reject(new Error('Synthetic policy worker startup failed'));}const request=pending.get(message.id);if(request){clearTimeout(request.timer);pending.delete(message.id);message.failed?request.reject(new Error('Synthetic policy worker request failed')):request.resolve(message.value);}});child.once('error',()=>{clearTimeout(timer);reject(new Error('Synthetic policy worker launch failed'));});});
  return{async send(op:string,args:Record<string,unknown>={}){const id=++sequence;return new Promise<any>((resolve,reject)=>{pending.set(id,{resolve,reject,timer:setTimeout(()=>{pending.delete(id);reject(new Error('Synthetic policy worker request deadline'));},20000)});child.send({id,op,...args});});},async stop(){for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('Synthetic worker stopped'));}pending.clear();if(child.exitCode===null&&child.signalCode===null)await new Promise<void>(done=>{child.once('exit',()=>done());child.kill();});}};
}

test(`P2-B2 (${testDialect}): real HTTP processes share token budgets and a process restart retains them`,async()=>{
  const pair=await durableTestPair(),children:Awaited<ReturnType<typeof worker>>[]=[];
  try{const a=await worker(pair.db,pair.path),b=await worker(pair.db,pair.path);children.push(a,b);const pa=(await a.send('serve')).port,pb=(await b.send('serve')).port;
    const send=(port:number)=>fetch(`http://127.0.0.1:${port}/api/auth/confirm-email-change`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const results=await Promise.all(Array.from({length:14},(_,i)=>send(i%2?pa:pb)));assert.equal(results.filter(r=>r.status===400).length,10);assert.equal(results.filter(r=>r.status===429).length,4);
    await a.stop();const restarted=await worker(pair.db,pair.path);children.push(restarted);const port=(await restarted.send('serve')).port;assert.equal((await send(port)).status,429);
  }finally{for(const child of children)await child.stop();await pair.close();}
});

for(const mode of ['legacy','registration','work'])test(`P2-B2 (${testDialect}): terminating a ${mode} worker leaves bounded recoverable reservations`,async()=>{
  const pair=await durableTestPair();let child:Awaited<ReturnType<typeof worker>>|undefined;let now=Date.now();
  try{child=await worker(pair.db,pair.path);await child.send('policy-begin',{mode});assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,1);await child.stop();child=undefined;
    now=Number((await pair.db.get('SELECT lease_expires_at FROM auth_policy_reservations'))!.lease_expires_at)+1;await limits(clockedDatabase(pair.db,()=>now)).sweep();assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_claims')).length,0);
    const rows=await pair.db.all('SELECT history FROM auth_policy_keys');assert.ok(rows.length>0);for(const row of rows)assert.ok(JSON.parse(String(row.history)).length>=1);
    now+=86400000;await limits(clockedDatabase(pair.db,()=>now)).sweep();assert.equal((await pair.db.all('SELECT * FROM auth_policy_keys')).length,0);
  }finally{await child?.stop();await pair.close();}
});

for(const phase of ['during','after'])test(`P2-B2 (${testDialect}): work reservations survive process termination ${phase} real native verification`,async()=>{
  const pair=await durableTestPair();let child:Awaited<ReturnType<typeof worker>>|undefined;
  try{child=await worker(pair.db,pair.path);const reserved=await child.send('policy-begin',{mode:'work',nativePhase:phase});if(phase==='during')assert.equal(reserved.nativeActive,true);await child.stop();child=undefined;
    const now=Number((await pair.db.get('SELECT lease_expires_at FROM auth_policy_reservations'))!.lease_expires_at)+1;await limits(clockedDatabase(pair.db,()=>now)).sweep();
    assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_claims')).length,0);for(const row of await pair.db.all('SELECT history FROM auth_policy_keys'))assert.equal(JSON.parse(String(row.history)).length,1);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,0);
  }finally{await child?.stop();await pair.close();}
});

test(`P2-B2 (${testDialect}): all 4096 policy-key slots reject new identities without evicting active budgets`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=limits(clockedDatabase(pair.db,()=>now));
  try{await a.initialize();const rows=Array.from({length:4096},(_,slot)=>['reset',slot,slot.toString(16).padStart(64,'0'),JSON.stringify(Array(10).fill(now)),0,now+900000]);await bulk(pair.db,'auth_policy_keys','policy,slot,key_hash,history,pending,expires_at',rows);
    const before=await pair.db.all('SELECT * FROM auth_policy_keys ORDER BY slot');await assert.rejects(a.request([{policy:'reset',values:['192.0.2.1']}],async()=>{}),PolicyRejected);assert.deepEqual(await pair.db.all('SELECT * FROM auth_policy_keys ORDER BY slot'),before);
    await assert.rejects(pair.db.run('INSERT INTO auth_policy_keys(policy,slot,key_hash,pending,expires_at) VALUES(?,?,?,?,?)',['reset',4096,'f'.repeat(64),0,now]));
    now+=900000;await a.request([{policy:'reset',values:['192.0.2.1']}],async()=>{});assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_policy_keys'))!.n),4089);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): 8192 valid reservations impose hard backpressure and an old ID cannot affect reused slots`,async()=>{
  const pair=await durableTestPair(),a=limits(pair.db),now=Date.now();
  try{const old=await a.legacy(undefined,'192.0.2.1');await old.finish('cancelled');
    const keys=Array.from({length:4096},(_,slot)=>['failure-ip',slot,a.hmac.identifier('auth-policy:failure-ip',[slot?'synthetic-'+slot:'192.0.2.1']),'[]',2,now+960000]);
    await bulk(pair.db,'auth_policy_keys','policy,slot,key_hash,history,pending,expires_at',keys);
    const reservations=Array.from({length:8192},(_,slot)=>[1,slot,randomUUID(),'legacy',now,now+60000]);await bulk(pair.db,'auth_policy_reservations','partition_id,slot,id,mode,admitted_at,lease_expires_at',reservations);
    await bulk(pair.db,'auth_policy_claims','partition_id,reservation_slot,position,policy,key_slot',Array.from({length:8192},(_,slot)=>[1,slot,0,'failure-ip',Math.floor(slot/2)]));
    await assert.rejects(a.legacy(undefined,'192.0.2.1'),PolicyRejected);let calls=0;assert.equal((await old.finish('success',async()=>{calls++;})).accepted,false);assert.equal(calls,0);
    assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_policy_reservations'))!.n),8192);assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM auth_policy_claims'))!.n),8192);
    await assert.rejects(pair.db.run('INSERT INTO auth_policy_reservations(partition_id,slot,id,mode,admitted_at,lease_expires_at) VALUES(?,?,?,?,?,?)',[1,8192,randomUUID(),'legacy',now,now+60000]));
    await assert.rejects(pair.db.run('INSERT INTO auth_policy_claims(partition_id,reservation_slot,position,policy,key_slot) VALUES(?,?,?,?,?)',[1,0,2,'failure-ip',0]));
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): schema constrains policy scopes, global slots, histories and foreign keys`,async()=>{
  const pair=await durableTestPair(),now=Date.now();
  try{for(const [policy,slot,history,pending]of[['reset',4096,'[]',0],['reset',-1,'[]',0],['register-global',1,'[]',0],['not-a-policy',0,'[]',0],['reset',0,'x'.repeat(16385),0],['reset',0,'[]',513]]as const)await assert.rejects(pair.db.run('INSERT INTO auth_policy_keys(policy,slot,key_hash,history,pending,expires_at) VALUES(?,?,?,?,?,?)',[policy,slot,'a'.repeat(64),history,pending,now]));
    if(testDialect==='sqlite')await assert.rejects(pair.db.run('INSERT INTO auth_policy_keys(policy,slot,key_hash,pending,expires_at) VALUES(?,?,?,?,?)',['reset',0.5,'a'.repeat(64),0,now]));
    await assert.rejects(pair.db.run('INSERT INTO auth_policy_claims(partition_id,reservation_slot,position,policy,key_slot) VALUES(?,?,?,?,?)',[1,0,0,'reset',0]));
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): cleanup batches preserve active state while admission and cleanup race`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=limits(clockedDatabase(pair.db,()=>now)),b=limits(clockedDatabase(pair.peer,()=>now));
  try{const active=await a.legacy('active@example.test','192.0.2.1');await active.finish('incorrect');const before=await pair.db.all("SELECT * FROM auth_policy_keys WHERE policy IN ('failure-email','failure-ip') ORDER BY policy,slot");
    await bulk(pair.db,'auth_policy_keys','policy,slot,key_hash,history,pending,expires_at',Array.from({length:100},(_,slot)=>['reset',slot,slot.toString(16).padStart(64,'0'),'[]',0,now-1]));
    await Promise.all([a.sweep(),b.request([{policy:'verify',values:['192.0.2.2']}],async()=>{})]);const remaining=Number((await pair.db.get("SELECT COUNT(*) AS n FROM auth_policy_keys WHERE policy='reset'"))!.n);assert.ok(remaining>=84&&remaining<100);assert.deepEqual(await pair.db.all("SELECT * FROM auth_policy_keys WHERE policy IN ('failure-email','failure-ip') ORDER BY policy,slot"),before);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): secret rotation rejection preserves every existing policy record`,async()=>{
  const pair=await durableTestPair(),a=limits(pair.db);
  try{const ticket=await a.expensive('192.0.2.1');await ticket.finish('success');const before=await pair.db.all('SELECT * FROM auth_policy_keys ORDER BY policy,slot');const other=new AuthPolicies(pair.peer,config,loadAbuseConfig({AUTH_RATE_LIMIT_KEY:'18'.repeat(32)}));await assert.rejects(other.initialize(),AbuseUnavailable);assert.deepEqual(await pair.db.all('SELECT * FROM auth_policy_keys ORDER BY policy,slot'),before);}
  finally{await pair.close();}
});

for(const stage of ['guard','reservation','completion'])test(`P2-B2 (${testDialect}): ${stage} storage failure rolls back and recovers`,async()=>{
  const pair=await durableTestPair();let fault=false;
  const wrapped:Database={dialect:pair.db.dialect,all:pair.db.all.bind(pair.db),get:pair.db.get.bind(pair.db),run:pair.db.run.bind(pair.db),exec:pair.db.exec.bind(pair.db),close:async()=>{},transaction:(op,options)=>pair.db.transaction(tx=>op({...tx,run:async(sql,args=[])=>{if(fault&&sql.includes(stage==='guard'?'UPDATE auth_policy_control':stage==='reservation'?'INSERT INTO auth_policy_reservations':'DELETE FROM auth_policy_reservations'))throw new Error('Synthetic store failure');return tx.run(sql,args);}}),options)};
  const a=limits(wrapped);
  try{await a.initialize();if(stage==='completion'){const ticket=await a.expensive('192.0.2.1');fault=true;await assert.rejects(ticket.finish('success'),AbuseUnavailable);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,1);fault=false;await ticket.finish('success');}else{fault=true;await assert.rejects(a.expensive('192.0.2.1'),AbuseUnavailable);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_keys')).length,0);fault=false;const ticket=await a.expensive('192.0.2.1');await ticket.finish('success');}}
  finally{await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: uncertain committed registration publishes no cookie or mail and retains atomic security state`,async()=>{
  const pair=await durableTestPair();let fail=true;
  const wrapped:Database={dialect:pair.db.dialect,all:pair.db.all.bind(pair.db),get:pair.db.get.bind(pair.db),run:pair.db.run.bind(pair.db),exec:pair.db.exec.bind(pair.db),close:async()=>{},transaction:async(op,options)=>{let inserted=false;const result=await pair.db.transaction(tx=>op({...tx,run:async(sql,args=[])=>{if(sql.startsWith('INSERT INTO users'))inserted=true;return tx.run(sql,args);}}),options);if(inserted&&fail){fail=false;throw new Error('Synthetic lost commit acknowledgement');}return result;}};
  class Synthetic extends PasswordService{override async hash(){return'synthetic-only';}}
  let mail=0;const server=createApp(wrapped,{ingress:loadIngressConfig({INGRESS_MODE:'direct'}),passwords:new Synthetic(),authPolicies:limits(wrapped),mailer:{enabled:true,async send(){mail++;}}}).listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));const base=`http://127.0.0.1:${(server.address()as{port:number}).port}`;
  try{const body={email:'uncertain@example.test',password:'synthetic-password-123'},send=()=>fetch(base+'/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const response=await send();assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);assert.equal(mail,0);assert.equal((await fetch(base+'/api/auth/me')).status,401);
    assert.equal((await pair.db.all('SELECT * FROM users')).length,1);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,1);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);
    assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='register-global'"))!.history)).length,1);assert.equal((await send()).status,409);
  }finally{await new Promise<void>(done=>server.close(()=>done()));await pair.close();}
});

if(testDialect==='sqlite')test('P2-B2 (sqlite): an authenticated read waits cooperatively for another process connection exclusive lock',async()=>{
  const pair=await durableTestPair();let locked=false,settled=false;let reading:Promise<unknown>|undefined;
  try{await pair.db.exec('BEGIN EXCLUSIVE');locked=true;reading=pair.peer.get('SELECT COUNT(*) AS n FROM users').finally(()=>{settled=true;});await new Promise<void>(done=>setImmediate(done));assert.equal(settled,false);
    await pair.db.exec('COMMIT');locked=false;assert.equal(Number((await reading as{n:number}).n),0);
  }finally{if(locked)await pair.db.exec('ROLLBACK');await reading;await pair.close();}
});

if(testDialect==='sqlite')test('P2-B2 (sqlite): busy commit retries without rerunning mutations after an independent reader releases',async()=>{
  const pair=await durableTestPair();let reading=false,settled=false,operations=0;let write:Promise<unknown>|undefined;
  try{await pair.peer.exec('BEGIN');reading=true;await pair.peer.get('SELECT COUNT(*) AS n FROM users');
    write=pair.db.transaction(async tx=>{operations++;await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[randomUUID(),'commit-retry@example.test','synthetic-only']);return true;},{timeoutMs:2000}).finally(()=>{settled=true;});
    // Let the first COMMIT reach the independent read lock; no time-based
    // assumption about how long native work or the host scheduler takes.
    await new Promise<void>(done=>setImmediate(done));assert.equal(settled,false);
    await pair.peer.exec('COMMIT');reading=false;assert.equal(await write,true);assert.equal(operations,1);assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM users'))!.n),1);
  }finally{if(reading)await pair.peer.exec('ROLLBACK');await write?.catch(()=>{});await pair.close();}
});

if(testDialect==='sqlite')test('P2-B2 (sqlite): a busy commit deadline rolls back its mutation and then recovers',async()=>{
  const pair=await durableTestPair();let reading=false;
  try{await pair.peer.exec('BEGIN');reading=true;await pair.peer.get('SELECT COUNT(*) AS n FROM users');const started=performance.now();
    await assert.rejects(pair.db.transaction(async tx=>{await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[randomUUID(),'commit-timeout@example.test','synthetic-only']);},{timeoutMs:150}));
    assert.ok(performance.now()-started>=100);assert.ok(performance.now()-started<1500);await pair.peer.exec('COMMIT');reading=false;assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM users'))!.n),0);
    await pair.db.transaction(tx=>tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[randomUUID(),'commit-recovered@example.test','synthetic-only']),{timeoutMs:2000});assert.equal(Number((await pair.db.get('SELECT COUNT(*) AS n FROM users'))!.n),1);
  }finally{if(reading)await pair.peer.exec('ROLLBACK');await pair.close();}
});
