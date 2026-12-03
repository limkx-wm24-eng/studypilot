import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AuthPolicies, PolicyRejected, loadPolicyConfig, AUTH_POLICY_LEASE_MS, cleanupAuthTokens, TOKEN_RETENTION_MS, type PolicyConfig, type Policy } from '../src/authPolicies.js';
import { AbuseUnavailable } from '../src/abuseStore.js';
import { migrate, type Database } from '../src/db.js';
import { LoginLimits } from '../src/loginLimits.js';
import { durableTestPair, clockedDatabase, syntheticAbuseConfig } from './support/durableLogin.js';
import { testDialect } from './support/database.js';

const defaults = loadPolicyConfig({NODE_ENV:'test'});
const policies = (db: Database, config: PolicyConfig = defaults) => new AuthPolicies(db, config, syntheticAbuseConfig());
const deferred = () => { let resolve!:()=>void; const promise = new Promise<void>(done=>{resolve=done;}); return {resolve,promise}; };
const rejected = (promise: Promise<unknown>, seconds?: number) => assert.rejects(promise, error => error instanceof PolicyRejected && Number.isFinite(error.retryAfter) && error.retryAfter > 0 && (seconds === undefined || error.retryAfter === seconds));
const input = (policy: Policy, value='192.0.2.1') => [{policy,values:[value]}];
const state = async (db:Database) => Object.fromEntries(await Promise.all(['auth_abuse_control','auth_abuse_keys','auth_abuse_reservations','auth_policy_control','auth_policy_keys','auth_policy_reservations','auth_policy_claims'].map(async table=>[table,await db.all(`SELECT * FROM ${table} ORDER BY 1,2`)])));

test('P2-B2 configuration requires explicit production decisions and bounded integers',()=>{
  const values = {NODE_ENV:'production',AUTH_WORK_PER_MINUTE:'512',AUTH_WORK_PER_CLIENT_MINUTE:'512',AUTH_WORK_PENDING:'64',AUTH_REGISTER_PER_IP_HOUR:'512',AUTH_REGISTER_PER_HOUR:'512'};
  assert.deepEqual(loadPolicyConfig(values),defaults);
  for(const name of ['AUTH_WORK_PER_MINUTE','AUTH_WORK_PER_CLIENT_MINUTE'])assert.throws(()=>loadPolicyConfig({...values,[name]:'1'}),/between 2 and 512/);
  assert.equal(loadPolicyConfig({...values,AUTH_WORK_PER_MINUTE:'2',AUTH_WORK_PER_CLIENT_MINUTE:'2'}).workPerMinute,2);
  for(const name of Object.keys(values).filter(name=>name!=='NODE_ENV')) {
    assert.throws(()=>loadPolicyConfig({...values,[name]:''}),/explicit production/);
    for(const value of ['-1','0','1.5','NaN','513',' 1']) assert.throws(()=>loadPolicyConfig({...values,[name]:value}));
  }
});

test(`P2-B2 (${testDialect}): fresh/populated 014 is additive, atomic, repeatable and preserves 013 security state`,async()=>{
  const pair=await durableTestPair(13),db=pair.db;
  try {
    const login=new LoginLimits(db,syntheticAbuseConfig()),ticket=await login.begin('preserved@example.test','192.0.2.10');assert.ok('finish'in ticket);await ticket.finish('incorrect');
    const pending=await login.begin('pending@example.test','192.0.2.11');assert.ok('finish'in pending);
    const user=randomUUID(),klass=randomUUID(),slot=randomUUID();
    await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[user,'migration-014@example.test','synthetic-only']);
    await db.run('INSERT INTO classes(id,user_id,name,color) VALUES(?,?,?,?)',[klass,user,'Synthetic','#123456']);
    await db.run('INSERT INTO slots(id,class_id,kind,weekday,start_time,end_time) VALUES(?,?,?,?,?,?)',[slot,klass,'Lecture',1,'08:00','10:00']);
    await db.run('INSERT INTO attendance(slot_id,date,status) VALUES(?,?,?)',[slot,'2026-11-02','present']);
    await db.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?)',[randomUUID(),user,'verify','synthetic-token-hash',Date.now()+86400000,Date.now()]);
    const tables=['users','classes','slots','attendance','auth_tokens','auth_abuse_control','auth_abuse_keys','auth_abuse_reservations','schema_migrations'];
    const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,await db.all(`SELECT * FROM ${table} ORDER BY 1`)])));
    const before=await snapshot();
    const faulty:Database={...db,dialect:db.dialect,all:db.all.bind(db),get:db.get.bind(db),run:db.run.bind(db),exec:db.exec.bind(db),close:async()=>{},transaction:(op,options)=>db.transaction(tx=>op({...tx,run:async(sql,values=[])=>{if(sql.startsWith('INSERT INTO schema_migrations')&&String(values[0]).startsWith('014_'))throw new Error('Synthetic 014 interruption');return tx.run(sql,values);}}),options)};
    await assert.rejects(migrate(faulty,testDialect,14),/Synthetic 014/);assert.deepEqual(await snapshot(),before);
    assert.equal(await db.get(testDialect==='postgres'?"SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() AND tablename='auth_policy_keys'":"SELECT name FROM sqlite_master WHERE name='auth_policy_keys'"),undefined);
    // This regression isolates 014; current initialization and 015 have their
    // own full-ledger/atomic-preservation coverage.
    await migrate(db,testDialect,14);await migrate(db,testDialect,14);
    const after=await snapshot();assert.equal(after.schema_migrations.length,before.schema_migrations.length+1);delete before.schema_migrations;delete after.schema_migrations;assert.deepEqual(after,before);
    await policies(db).initialize();assert.equal((await db.all("SELECT id FROM schema_migrations WHERE id LIKE '014_%'")).length,1);
    await assert.rejects(db.run('INSERT INTO classes(id,user_id,name,color) VALUES(?,?,?,?)',[randomUUID(),'missing','Synthetic','#123456']));
    if(testDialect==='sqlite'){assert.equal((await db.get('PRAGMA foreign_keys'))!.foreign_keys,1);assert.deepEqual(await db.all('PRAGMA foreign_key_check'),[]);}
  }finally{await pair.close();}
});

for(const policy of ['reset','verify','confirm'] as const)test(`P2-B2 (${testDialect}): ${policy} allows exactly ten concurrent requests, isolates dimensions and expires`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=policies(clockedDatabase(pair.db,()=>now)),b=policies(clockedDatabase(pair.peer,()=>now));
  try {
    const results=await Promise.allSettled(Array.from({length:20},(_,i)=>(i%2?a:b).request(input(policy),async()=>true)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,10);for(const result of results)if(result.status==='rejected')assert.ok(result.reason instanceof PolicyRejected);
    await rejected(a.request(input(policy),async()=>{}),900);
    await b.request(input(policy,'192.0.2.2'),async()=>{});
    await b.request(input(policy==='reset'?'verify':'reset'),async()=>{});
    now+=900000;await a.request(input(policy),async()=>{});
    const text=JSON.stringify(await pair.db.all('SELECT * FROM auth_policy_keys'));assert.ok(!text.includes('192.0.2.'));assert.ok(!text.includes('@'));
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): resend minute/day histories persist across instances with exact Retry-After`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=policies(clockedDatabase(pair.db,()=>now)),b=policies(clockedDatabase(pair.peer,()=>now));
  try {
    for(const policy of ['resend-user','resend-disabled'] as const){const start=now;await a.request(input(policy),async()=>{});await rejected(b.request(input(policy),async()=>{}),60);
      for(let i=1;i<5;i++){now=start+i*61000;await b.request(input(policy),async()=>{});}now=start+600000;await rejected(a.request(input(policy),async()=>{}),85800);now=start+86400000;await a.request(input(policy),async()=>{});}
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): legacy pending budgets are atomic, success clears only email and duplicate completion is inert`,async()=>{
  const pair=await durableTestPair(),a=policies(pair.db),b=policies(pair.peer);
  try {
    const tickets=await Promise.all(Array.from({length:5},(_,i)=>(i%2?a:b).legacy('synthetic@example.test','192.0.2.1')));
    await rejected(b.legacy('other@example.test','192.0.2.1'),1);
    await tickets[0].finish('incorrect');await tickets[1].finish('request');await tickets[2].finish('success');
    let called=0;assert.equal((await tickets[2].finish('success',async()=>{called++;})).accepted,false);assert.equal(called,0);
    const rows=await pair.db.all('SELECT policy,history,pending FROM auth_policy_keys ORDER BY policy');
    assert.equal(JSON.parse(String(rows.find(r=>r.policy==='failure-email')!.history)).length,0);assert.equal(JSON.parse(String(rows.find(r=>r.policy==='failure-ip')!.history)).length,2);
    assert.equal(rows.find(r=>r.policy==='failure-ip')!.pending,2);await tickets[3].finish('cancelled');await tickets[4].finish('infrastructure');
    assert.equal((await pair.db.all('SELECT * FROM auth_policy_claims')).length,0);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): successful-registration budgets include pending work and preserve shared-network independence`,async()=>{
  const pair=await durableTestPair(),config={...defaults,registrationPerIpHour:2,registrationPerHour:3},a=policies(pair.db,config),b=policies(pair.peer,config);
  try {
    const first=await a.registration('192.0.2.1'),second=await b.registration('192.0.2.1');await rejected(a.registration('192.0.2.1'),1);
    await first.finish('success');await second.finish('success');await rejected(b.registration('192.0.2.1'));
    const third=await b.registration('192.0.2.2');await third.finish('success');await rejected(a.registration('192.0.2.3'));
    assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='register-global'"))!.history)).length,3);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): aggregate work charges cancellation, queue/infrastructure rejection and upgrade units without refund`,async()=>{
  const pair=await durableTestPair(),config={...defaults,workPerMinute:4,workPerClientMinute:3,workPending:2},a=policies(pair.db,config),b=policies(pair.peer,config);
  try {
    const first=await a.expensive('192.0.2.1'),second=await b.expensive('192.0.2.2');await rejected(a.expensive('192.0.2.3'),1);
    await first.finish('cancelled');await second.finish('infrastructure');
    const upgrade=await a.expensive('192.0.2.1',2);await upgrade.finish('success');
    await rejected(a.expensive('192.0.2.3'),60);await rejected(b.expensive('192.0.2.1'),60);
    assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='work-global'"))!.history)).length,4);
    assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): lease expiry charges abandoned work once and late finalization cannot authorize mutations`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=policies(clockedDatabase(pair.db,()=>now));
  try {
    for(const mode of ['legacy','registration','work'] as const){const ticket=mode==='legacy'?await a.legacy('synthetic@example.test','192.0.2.1'):mode==='registration'?await a.registration('192.0.2.1'):await a.expensive('192.0.2.1');now+=AUTH_POLICY_LEASE_MS;
      let called=0;assert.equal((await ticket.finish('success',async()=>{called++;})).accepted,false);assert.equal((await ticket.finish('success')).accepted,false);assert.equal(called,0);}
    assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_claims')).length,0);
    now+=86400000;await a.sweep();assert.equal((await pair.db.all('SELECT * FROM auth_policy_keys')).length,0);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): expiration during a finalization callback rolls back its writes`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=policies(clockedDatabase(pair.db,()=>now));
  try {
    const ticket=await a.expensive('192.0.2.1'),user=randomUUID();
    await assert.rejects(ticket.finish('success',async tx=>{await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[user,'late@example.test','synthetic-only']);now+=AUTH_POLICY_LEASE_MS;}),AbuseUnavailable);
    assert.equal(await pair.db.get('SELECT id FROM users WHERE id=?',[user]),undefined);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,1);
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): configuration mismatch and key rotation fail closed without changing history`,async()=>{
  const pair=await durableTestPair(),a=policies(pair.db);
  try{await a.request(input('reset'),async()=>{});const before=await state(pair.db);await assert.rejects(policies(pair.peer,{...defaults,workPending:63}).initialize(),AbuseUnavailable);assert.deepEqual(await state(pair.db),before);}
  finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): unrelated expired backlog cannot strand a touched key and rejection commits reconciliation`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=policies(clockedDatabase(pair.db,()=>now));
  try{for(let i=0;i<24;i++)await a.legacy(`other-${i}@example.test`,`192.0.2.${i+1}`);for(let i=0;i<5;i++)await a.legacy('target@example.test','198.51.100.1');now+=60000;
    await rejected(a.legacy('target@example.test','198.51.100.1'),900);
    const key=await pair.db.get("SELECT pending,history FROM auth_policy_keys WHERE policy='failure-ip' AND key_hash=?",[a.hmac.identifier('auth-policy:failure-ip',['198.51.100.1'])]);assert.equal(key!.pending,0);assert.equal(JSON.parse(String(key!.history)).length,5);
    now+=900000;const ticket=await a.legacy('target@example.test','198.51.100.1');await ticket.finish('success');
  }finally{await pair.close();}
});

test(`P2-B2 (${testDialect}): indexed token cleanup retains live/recent tokens and deletes at most 128 obsolete rows`,async()=>{
  const pair=await durableTestPair();const now=Date.now(),db=clockedDatabase(pair.db,()=>now),user=randomUUID();
  try {
    await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[user,'cleanup@example.test','synthetic-only']);
    await db.transaction(async tx=>{for(let i=0;i<130;i++)for(const mode of ['expired','consumed'])await tx.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?,?)',[`${mode}-${i}`,user,'verify',`${mode}-${i}`,mode==='expired'?now-TOKEN_RETENTION_MS:now+86400000,mode==='consumed'?now-TOKEN_RETENTION_MS:null,now-2*TOKEN_RETENTION_MS]);
      for(const [id,expiry,used] of [['valid',now+86400000,null],['recent-expired',now-1,null],['recent-used',now+86400000,now-1]] as const)await tx.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?,?)',[id,user,'verify',id,expiry,used,now]);});
    assert.deepEqual(await cleanupAuthTokens(db),{expired:64,consumed:64});assert.deepEqual(await cleanupAuthTokens(db),{expired:64,consumed:64});assert.deepEqual(await cleanupAuthTokens(db),{expired:2,consumed:2});
    assert.deepEqual((await db.all('SELECT id FROM auth_tokens ORDER BY id')).map(r=>r.id),['recent-expired','recent-used','valid']);
  }finally{await pair.close();}
});

if(testDialect==='postgres')test('P2-B2 (postgres): route coordination does not block independent login/work admission',async()=>{
  const pair=await durableTestPair(),a=policies(pair.db),b=policies(pair.peer),entered=deferred(),release=deferred();
  await a.initialize();await b.initialize();const login=new LoginLimits(pair.peer,syntheticAbuseConfig());
  const held=a.routes.transaction(async()=>{entered.resolve();await release.promise;});
  try{await entered.promise;const ticket=await login.begin('independent@example.test','192.0.2.1');assert.ok('finish'in ticket);await ticket.finish('success');const work=await b.expensive('192.0.2.1');await work.finish('success');}
  finally{release.resolve();await held;await pair.close();}
});
