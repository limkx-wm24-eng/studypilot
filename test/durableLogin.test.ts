import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LoginLimits, LOGIN_WINDOW_MS, LOGIN_LEASE_MS } from '../src/loginLimits.js';
import { AbuseUnavailable, loadAbuseConfig } from '../src/abuseStore.js';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { PasswordService, AUTH_BUSY_MESSAGE } from '../src/passwords.js';
import { openTestDb, testDialect } from './support/database.js';
import { durableTestPair, clockedDatabase, syntheticAbuseConfig } from './support/durableLogin.js';
import { securityHarness } from './support/securityHarness.ts';
import { legacyHash } from './support/legacyPassword.ts';

const barrier = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { resolve, promise }; };
const counts = async (db: Database) => ({ keys: Number((await db.get('SELECT COUNT(*) AS n FROM auth_abuse_keys'))!.n), reservations: Number((await db.get('SELECT COUNT(*) AS n FROM auth_abuse_reservations'))!.n) });
const begin = async (limits: LoginLimits, email = 'synthetic@example.test', ip = '192.0.2.1') => {
  const ticket = await limits.begin(email, ip); assert.ok('finish' in ticket); return ticket;
};
const decorate = (db: Database, transform: (tx: Database) => Database): Database => ({
  dialect: db.dialect, all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), exec: db.exec.bind(db), close: async () => {},
  transaction: (op, options) => db.transaction(tx => op(transform(tx)), options),
});

async function worker(db: Database, path?: string) {
  const schema = testDialect === 'postgres' ? String((await db.get('SELECT current_schema() AS name'))!.name) : '';
  const child = fork(new URL('./support/loginAbuseWorker.mjs', import.meta.url), [], { execArgv: ['--import', 'tsx'],
    env: { ...process.env, DATABASE_URL: '', AUTH_RATE_LIMIT_KEY: '17'.repeat(32), STUDYPILOT_ABUSE_TEST_PATH: path ?? '', STUDYPILOT_TEST_SCHEMA: schema }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let sequence = 0;
  try { await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Synthetic abuse worker startup timed out')), 15_000);
    child.on('message', (message: any) => {
      if (message.ready) { clearTimeout(timer); resolve(); }
      if (message.failed && message.id === undefined) { clearTimeout(timer); reject(new Error('Synthetic abuse worker startup failed')); }
      const request = pending.get(message.id);
      if (request) { pending.delete(message.id); clearTimeout(request.timer); message.failed ? request.reject(new Error('Synthetic abuse worker operation failed')) : request.resolve(message.value); }
    });
    child.once('error', () => { clearTimeout(timer); reject(new Error('Synthetic abuse worker could not start')); });
  }); } catch { child.kill(); throw new Error('Synthetic abuse worker startup failed'); }
  return { child, send(op: string, args: Record<string, unknown> = {}) {
    const id = ++sequence;
    return new Promise<any>((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(new Error('Synthetic abuse worker operation timed out')); }, 15_000) });
      child.send({ id, op, ...args });
    });
  }, async stop() {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Synthetic abuse worker stopped')); } pending.clear();
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>(done => { child.once('exit', () => done()); child.kill(); });
  } };
}

test(`durable login (${testDialect}): configuration is explicit, domain-separated, stable and rotation fails closed`, async () => {
  for (const value of [undefined, '', 'x'.repeat(64), '17'.repeat(31), '17'.repeat(33), ' ' + '17'.repeat(32)]) {
    assert.throws(() => loadAbuseConfig({ NODE_ENV: 'production', AUTH_RATE_LIMIT_KEY: value }), /AUTH_RATE_LIMIT_KEY/);
  }
  const config = syntheticAbuseConfig(), again = syntheticAbuseConfig();
  assert.ok(config.identifier('login-ip', ['192.0.2.1']) === again.identifier('login-ip', ['192.0.2.1']));
  assert.ok(config.identifier('login-pair', ['a','bc']) !== config.identifier('login-pair', ['ab','c']));
  assert.ok(config.identifier('login-ip', ['a']) !== config.identifier('login-pair', ['a']));
  const db = await openTestDb();
  try {
    const limits = new LoginLimits(db, config); await limits.initialize();
    await (await begin(limits)).finish('incorrect');
    const before = await db.all('SELECT * FROM auth_abuse_keys ORDER BY scope,slot');
    const rotated = new LoginLimits(db, loadAbuseConfig({ AUTH_RATE_LIMIT_KEY: '18'.repeat(32) }));
    await assert.rejects(rotated.initialize(), AbuseUnavailable);
    await assert.rejects(rotated.begin('synthetic@example.test','192.0.2.1'), AbuseUnavailable);
    assert.ok(JSON.stringify(await db.all('SELECT * FROM auth_abuse_keys ORDER BY scope,slot')) === JSON.stringify(before), 'A rejected key change modified retained state');
    const serialized = JSON.stringify(await db.all('SELECT * FROM auth_abuse_keys'));
    assert.ok(!serialized.includes('synthetic@example.test') && !serialized.includes('192.0.2.1'));
  } finally { await db.close(); }
});

test(`durable login (${testDialect}): two independent connections admit exactly five pair attempts and thirty aggregate attempts`, async () => {
  const pair = await durableTestPair(), a = new LoginLimits(pair.db, syntheticAbuseConfig()), b = new LoginLimits(pair.peer, syntheticAbuseConfig());
  try {
    const pairResults = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).begin('same@example.test','192.0.2.1')));
    assert.equal(pairResults.filter(result => 'finish' in result).length, 5);
    assert.equal(pairResults.filter(result => 'retryAfter' in result).length, 15);
    for (const result of pairResults) if ('finish' in result) await result.finish('cancelled');
    const ipResults = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).begin(`other-${i}@example.test`,'192.0.2.1')));
    assert.equal(ipResults.filter(result => 'finish' in result).length, 30);
    for (const result of ipResults) if ('finish' in result) await result.finish('incorrect');
    assert.ok('retryAfter' in await a.begin('fresh@example.test','192.0.2.1'));
    await (await begin(b, 'same@example.test','192.0.2.2')).finish('success');
    assert.equal((await counts(pair.db)).reservations, 0);
  } finally { await pair.close(); }
});

test(`durable login (${testDialect}): success and duplicate completion retain other reservations and unrelated histories`, async () => {
  const db = await openTestDb(), limits = new LoginLimits(db, syntheticAbuseConfig());
  try {
    for (let i = 0; i < 3; i++) await (await begin(limits)).finish('incorrect');
    const success = await begin(limits), other = await begin(limits);
    assert.equal((await success.finish('success')).accepted, true);
    assert.equal((await success.finish('incorrect')).accepted, false);
    assert.equal((await counts(db)).reservations, 1);
    assert.equal((await other.finish('incorrect')).accepted, true);
    const pair = await db.get("SELECT failures,pending FROM auth_abuse_keys WHERE scope='login-pair'");
    const ip = await db.get("SELECT failures,pending FROM auth_abuse_keys WHERE scope='login-ip'");
    assert.equal(JSON.parse(String(pair!.failures)).length, 1); assert.equal(pair!.pending, 0);
    assert.equal(JSON.parse(String(ip!.failures)).length, 4);
    let callbacks = 0;
    assert.equal((await limits.complete(success.id, 'success', async () => { callbacks++; return { authenticated:true }; })).accepted, false);
    assert.equal(callbacks, 0);
    const denied=await begin(limits,'denied@example.test','192.0.2.2');
    const invalid=await denied.commit(async()=>({authenticated:false,value:'must-not-be-published'}));
    assert.equal(invalid.value,undefined);
  } finally { await db.close(); }
});

test(`durable login (${testDialect}): expired work is charged once; late completion cannot clear lockout or a reused slot`, async () => {
  let now = 1_000_000;
  const db = await openTestDb(), limits = new LoginLimits(clockedDatabase(db, () => now), syntheticAbuseConfig());
  try {
    const tickets = await Promise.all(Array.from({ length: 5 }, () => begin(limits)));
    now += LOGIN_LEASE_MS;
    assert.deepEqual(await limits.begin('synthetic@example.test','192.0.2.1'), { retryAfter: 900 });
    for (const ticket of tickets) assert.equal((await ticket.finish('success')).accepted, false);
    assert.equal((await counts(db)).reservations, 0);
    assert.deepEqual(await limits.begin('synthetic@example.test','192.0.2.1'), { retryAfter: 900 });
    now += LOGIN_WINDOW_MS;
    const fresh = await begin(limits);
    assert.equal((await limits.complete(tickets[0].id, 'success')).accepted, false);
    assert.equal((await counts(db)).reservations, 1);
    await fresh.finish('success');
    assert.deepEqual(await counts(db), { keys:0,reservations:0 });
  } finally { await db.close(); }
});

test(`durable login (${testDialect}): SQLite disk/independent process restart preserves counters and HMAC identifiers`, async () => {
  const pair = await durableTestPair(); let first: Awaited<ReturnType<typeof worker>> | undefined, second: typeof first;
  try {
    first = await worker(pair.db, pair.path); second = await worker(pair.db, pair.path);
    assert.ok(await first.send('identifier') === await second.send('identifier'));
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? first! : second!).send('attempt')));
    assert.equal(results.filter(result => !result.limited).length, 5); assert.equal(results.filter(result => result.limited).length, 3);
    await first.stop(); first = await worker(pair.db, pair.path);
    assert.equal((await first.send('attempt')).limited, true);
    const restarted = new LoginLimits(pair.peer, syntheticAbuseConfig());
    assert.ok('retryAfter' in await restarted.begin('synthetic@example.test','192.0.2.1'));
  } finally { await first?.stop(); await second?.stop(); await pair.close(); }
});

for (const phase of ['before','during','after']) test(`durable login (${testDialect}): process termination ${phase} verification leaves conservatively recoverable work`, async () => {
  const pair = await durableTestPair(); let child: Awaited<ReturnType<typeof worker>> | undefined;
  try {
    child = await worker(pair.db, pair.path);
    const result = await child.send('crash', { phase }); assert.equal(result.reserved, true);
    if (phase === 'during') assert.equal(result.activeHash, true);
    await child.stop(); child = undefined;
    assert.equal((await counts(pair.db)).reservations, 1);
    const control = new LoginLimits(pair.peer, syntheticAbuseConfig());
    await control.store.transaction(async (tx, now) => {
      await tx.run('UPDATE auth_abuse_reservations SET admitted_at = ?, lease_expires_at = ?', [now - LOGIN_LEASE_MS - 1000, now - 1000]);
    });
    child = await worker(pair.db, pair.path);
    assert.equal((await child.send('attempt', { outcome:'cancelled' })).limited, false);
    assert.equal((await counts(pair.db)).reservations, 0);
    for (const row of await pair.db.all('SELECT failures FROM auth_abuse_keys')) assert.equal(JSON.parse(String(row.failures)).length, 1);
  } finally { await child?.stop(); await pair.close(); }
});

test(`durable login (${testDialect}): populated pre-013 migration is additive, atomic, repeatable and preserves foreign keys`, async () => {
  const db = await openTestDb(12);
  try {
    const user = randomUUID(), klass = randomUUID(), slot = randomUUID();
    await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[user,'migration-013@example.test','synthetic-unused']);
    await db.run('INSERT INTO classes(id,user_id,name,color) VALUES(?,?,?,?)',[klass,user,'Synthetic','#123456']);
    await db.run('INSERT INTO slots(id,class_id,kind,weekday,start_time,end_time) VALUES(?,?,?,?,?,?)',[slot,klass,'Lecture',1,'08:00','10:00']);
    await db.run('INSERT INTO attendance(slot_id,date,status) VALUES(?,?,?)',[slot,'2026-11-02','present']);
    await db.run('INSERT INTO tasks(id,class_id,type,name,priority,status,due) VALUES(?,?,?,?,?,?,?)',[randomUUID(),klass,'Homework','Synthetic','Medium','Not started','2026-11-02']);
    const snapshot = async () => Object.fromEntries(await Promise.all(['users','classes','slots','attendance','tasks'].map(async table => [table, await db.all(`SELECT * FROM ${table} ORDER BY 1`)])));
    const before = await snapshot(), ledger = await db.all('SELECT * FROM schema_migrations ORDER BY id');
    const interrupted = decorate(db, tx => ({ ...tx, run: async (sql,args=[]) => { if(sql.startsWith('INSERT INTO schema_migrations') && String(args[0]).startsWith('013_')) throw new Error('Synthetic 013 interruption'); return tx.run(sql,args); } }));
    await assert.rejects(migrate(interrupted,testDialect), /Synthetic 013/);
    assert.deepEqual(await db.all('SELECT * FROM schema_migrations ORDER BY id'), ledger);
    assert.equal(await db.get(testDialect === 'postgres' ? "SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() AND tablename='auth_abuse_keys'" : "SELECT name FROM sqlite_master WHERE name='auth_abuse_keys'"), undefined);
    await migrate(db,testDialect); await migrate(db,testDialect);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await db.all("SELECT id FROM schema_migrations WHERE id LIKE '013_%'")).length, 1);
    await assert.rejects(db.run('INSERT INTO classes(id,user_id,name,color) VALUES(?,?,?,?)',[randomUUID(),'missing-user','Synthetic','#123456']));
    await assert.rejects(db.run('UPDATE classes SET name=? WHERE id=?',['x'.repeat(61),klass]));
    if(testDialect === 'sqlite') { assert.equal((await db.get('PRAGMA foreign_keys'))!.foreign_keys,1); assert.deepEqual(await db.all('PRAGMA foreign_key_check'),[]); }
  } finally { await db.close(); }
});

test(`durable login (${testDialect}): reservation slots and history payloads have database-enforced hard bounds`, async () => {
  const db = await openTestDb(), limits = new LoginLimits(db,syntheticAbuseConfig());
  try {
    const ticket = await begin(limits), original = await db.get('SELECT * FROM auth_abuse_reservations WHERE id=?',[ticket.id]);
    await assert.rejects(db.run('INSERT INTO auth_abuse_reservations(slot,id,pair_slot,ip_slot,admitted_at,lease_expires_at) VALUES(?,?,?,?,?,?)',[8192,randomUUID(),original!.pair_slot as number,original!.ip_slot as number,1,2]));
    await assert.rejects(db.run('UPDATE auth_abuse_keys SET slot=4096 WHERE scope=?',['login-pair']));
    if(testDialect==='sqlite'){
      // PostgreSQL's integer assignment casts cannot create fractional slots;
      // SQLite's composite INTEGER key needs an explicit integer constraint.
      await assert.rejects(db.run('UPDATE auth_abuse_keys SET slot=0.5 WHERE scope=?',['login-pair']));
      await assert.rejects(db.run('UPDATE auth_abuse_keys SET pending=0.5 WHERE scope=?',['login-pair']));
      await assert.rejects(db.run('UPDATE auth_abuse_control SET pair_cursor=0.5 WHERE id=1'));
    }
    await assert.rejects(db.run('UPDATE auth_abuse_keys SET failures=?',['x'.repeat(513)]));
    await assert.rejects(db.run('INSERT INTO auth_abuse_reservations(slot,id,pair_slot,ip_slot,admitted_at,lease_expires_at) VALUES(?,?,?,?,?,?)',[1,ticket.id,original!.pair_slot as number,original!.ip_slot as number,1,2]));
    await ticket.finish('cancelled');
  } finally { await db.close(); }
});

test(`durable login (${testDialect}): bounded concurrent cleanup retains active reservations and lockouts`, async () => {
  let now=1_000_000;
  const pair=await durableTestPair(),a=new LoginLimits(clockedDatabase(pair.db,()=>now),syntheticAbuseConfig()),b=new LoginLimits(clockedDatabase(pair.peer,()=>now),syntheticAbuseConfig());
  try {
    for(let i=0;i<40;i++)await begin(a,`expired-${i}@example.test`,`198.51.100.${i+1}`);
    now+=LOGIN_LEASE_MS;
    const active=await begin(a,'active@example.test','203.0.113.1');
    const before=(await counts(pair.db)).reservations;
    const requests=await Promise.all([begin(a,'fresh-a@example.test','203.0.113.2'),begin(b,'fresh-b@example.test','203.0.113.3')]);
    assert.ok((await counts(pair.db)).reservations>=before-16+2);
    assert.ok(await pair.db.get('SELECT id FROM auth_abuse_reservations WHERE id=?',[active.id]));
    for(const request of requests)await request.finish('cancelled');
    await active.finish('incorrect');
    const activeKey=await pair.db.get('SELECT failures FROM auth_abuse_keys WHERE key_hash=?',[a.store.config.identifier('login-pair',['active@example.test','203.0.113.1'])]);
    assert.equal(JSON.parse(String(activeKey!.failures)).length,1);
  }finally{await pair.close();}
});

test(`durable login (${testDialect}): 8192 live reservations impose capacity backpressure without eviction or reused-ID completion`,async()=>{
  const db=await openTestDb(),limits=new LoginLimits(clockedDatabase(db,()=>1_000_000),syntheticAbuseConfig());
  const config=syntheticAbuseConfig();let firstId='';
  const insert=async(table:string,columns:string,rows:(string|number)[][])=>{
    for(let offset=0;offset<rows.length;offset+=128){const batch=rows.slice(offset,offset+128);await db.run(`INSERT INTO ${table} (${columns}) VALUES ${batch.map(row=>'('+row.map(()=>'?').join(',')+')').join(',')}`,batch.flat());}
  };
  try{
    await limits.initialize();
    const keys:(string|number)[][]=[];
    for(const [scope,total,pending]of [['login-pair',2048,4],['login-ip',1024,8]]as const)for(let slot=0;slot<total;slot++)keys.push([scope,slot,config.identifier('capacity-fixture',[scope,String(slot)]),'[]',pending,1_960_000]);
    await insert('auth_abuse_keys','scope,slot,key_hash,failures,pending,expires_at',keys);
    const reservations:(string|number)[][]=[];
    for(let slot=0;slot<8192;slot++){const id=randomUUID();if(slot===0)firstId=id;reservations.push([slot,id,Math.floor(slot/4),Math.floor(slot/8),1_000_000,1_060_000]);}
    await insert('auth_abuse_reservations','slot,id,pair_slot,ip_slot,admitted_at,lease_expires_at',reservations);
    assert.deepEqual(await counts(db),{keys:3072,reservations:8192});
    assert.deepEqual(await limits.begin('fresh@example.test','203.0.113.1'),{retryAfter:60});
    assert.deepEqual(await counts(db),{keys:3072,reservations:8192});
    assert.equal((await limits.complete(firstId,'infrastructure')).accepted,true);
    const fresh=await begin(limits,'fresh@example.test','203.0.113.1');
    assert.equal((await limits.complete(firstId,'success')).accepted,false);
    assert.ok(await db.get('SELECT id FROM auth_abuse_reservations WHERE id=?',[fresh.id]));
    assert.equal((await counts(db)).reservations,8192);
    await fresh.finish('cancelled');
  }finally{await db.close();}
});

test(`durable login (${testDialect}): real HTTP processes share failures and an application restart retains enforcement`,async()=>{
  const pair=await durableTestPair();let a:Awaited<ReturnType<typeof worker>>|undefined,b:typeof a;
  try{
    a=await worker(pair.db,pair.path);b=await worker(pair.db,pair.path);
    let portA=(await a.send('serve')).port;const portB=(await b.send('serve')).port;
    const send=(port:number)=>fetch(`http://127.0.0.1:${port}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'synthetic@example.test',password:'synthetic-password-123'})});
    for(let i=0;i<5;i++)assert.equal((await send(i%2?portA:portB)).status,i===4?429:401);
    await a.stop();a=await worker(pair.db,pair.path);portA=(await a.send('serve')).port;
    assert.equal((await send(portA)).status,429);assert.equal((await send(portB)).status,429);
  }finally{await a?.stop();await b?.stop();await pair.close();}
});

test(`durable login (${testDialect}): a lease expiring inside finalization rolls back its authentication writes`,async()=>{
  let now=1_000_000;const db=await openTestDb(),limits=new LoginLimits(clockedDatabase(db,()=>now),syntheticAbuseConfig());
  try{
    const ticket=await begin(limits);
    await assert.rejects(ticket.commit(async tx=>{await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',['synthetic-expired','expired@example.test','synthetic-unused']);now+=LOGIN_LEASE_MS;return{authenticated:true};}),AbuseUnavailable);
    assert.equal(await db.get('SELECT id FROM users WHERE id=?',['synthetic-expired']),undefined);
    assert.equal((await ticket.finish('infrastructure')).accepted,false);
    for(const row of await db.all('SELECT failures FROM auth_abuse_keys'))assert.equal(JSON.parse(String(row.failures)).length,1);
  }finally{await db.close();}
});

for(const stage of ['guard','reservation','completion'])test(`durable login (${testDialect}): ${stage} storage failure rolls back state and recovers`,async()=>{
  const db=await openTestDb(),good=new LoginLimits(db,syntheticAbuseConfig());let failing=true;
  const broken=decorate(db,tx=>({...tx,run:async(sql,args=[])=>{
    if(failing&&((stage==='guard'&&sql.startsWith('UPDATE auth_abuse_control SET id'))||(stage==='reservation'&&sql.startsWith('INSERT INTO auth_abuse_reservations'))||(stage==='completion'&&sql.startsWith('DELETE FROM auth_abuse_reservations'))))throw new Error('Synthetic private storage failure');
    return tx.run(sql,args);
  }}));
  const limits=new LoginLimits(broken,syntheticAbuseConfig());
  try{
    if(stage==='completion'){
      const ticket=await begin(limits);
      await assert.rejects(ticket.commit(async tx=>{await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',['synthetic-rollback','rollback@example.test','synthetic-unused']);return{authenticated:true};}),AbuseUnavailable);
      assert.equal(await db.get('SELECT id FROM users WHERE id=?',['synthetic-rollback']),undefined);
      assert.equal((await counts(db)).reservations,1);
      failing=false;await ticket.finish('infrastructure');
    }else{await assert.rejects(limits.begin('synthetic@example.test','192.0.2.1'),AbuseUnavailable);assert.deepEqual(await counts(db),{keys:0,reservations:0});}
    failing=false;await(await begin(good)).finish('success');
    assert.deepEqual(await counts(db),{keys:0,reservations:0});
  }finally{await db.close();}
});

test(`durable login (${testDialect}): two real HTTP applications share pending pair admission before hashing`,async()=>{
  const pair=await durableTestPair(),entered=barrier(),release=barrier();let calls=0;
  class Paused extends PasswordService{override async verifyLogin(){if(++calls===5)entered.resolve();await release.promise;return false;}}
  const servers=[pair.db,pair.peer].map(db=>createApp(db,{passwords:new Paused(),mailer:{enabled:false,async send(){}}}).listen(0,'127.0.0.1'));
  await Promise.all(servers.map(server=>new Promise<void>(done=>server.once('listening',done))));
  const urls=servers.map(server=>`http://127.0.0.1:${(server.address()as AddressInfo).port}`);
  const send=(index:number)=>fetch(urls[index%2]+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'missing@example.test',password:'synthetic-password-123'})});
  const requests=Array.from({length:5},(_,i)=>send(i));
  try{
    await Promise.race([entered.promise,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('HTTP admission barrier timed out')),10_000);timer.unref();})]);
    const denied=await send(1);assert.equal(denied.status,429);assert.equal(denied.headers.get('Retry-After'),'1');assert.equal(calls,5);
    release.resolve();const results=await Promise.all(requests);assert.equal(results.filter(r=>r.status===429).length,1);assert.equal(results.filter(r=>r.status===401).length,4);
    assert.equal((await send(0)).status,429);assert.equal(calls,5);
  }finally{release.resolve();await Promise.allSettled(requests);await Promise.all(servers.map(server=>new Promise<void>(done=>server.close(()=>done()))));await pair.close();}
});

test(`durable login (${testDialect}): unavailable admission prevents hashing; store recovery and existing sessions work`,async()=>{
  class Counting extends PasswordService{calls=0;override async verifyLogin(password:string,stored?:string){this.calls++;return super.verifyLogin(password,stored);}}
  const service=new Counting(),h=await securityHarness(false,false,service),transaction=h.db.transaction.bind(h.db);let down=true;
  try{
    const account=await h.register();
    h.db.transaction=(op,options)=>transaction(tx=>op({...tx,run:async(sql,values=[])=>{if(down&&sql.startsWith('UPDATE auth_abuse_control'))throw new Error('Synthetic unavailable admission store');return tx.run(sql,values);}}),options);
    const failed=await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'});assert.equal(failed.status,503);assert.equal(failed.headers.get('Retry-After'),'1');assert.deepEqual(await failed.json(),{error:AUTH_BUSY_MESSAGE});assert.equal(failed.headers.getSetCookie().length,0);assert.equal(service.calls,0);
    assert.equal((await h.send('GET','/api/health')).status,200);assert.equal((await h.send('GET','/api/auth/me',undefined,account.cookie)).status,200);
    down=false;assert.equal((await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'})).status,200);
  }finally{h.db.transaction=transaction;await h.close();}
});

test(`durable login (${testDialect}): failed limiter finalization rolls back upgrade/session and preserves failed history`,async()=>{
  const h=await securityHarness(false,false),transaction=h.db.transaction.bind(h.db);let fail=true;
  try{
    const account=await h.register(),original=legacyHash('synthetic-password-123');
    await h.db.run('UPDATE users SET password_hash=? WHERE id=?',[original,account.user.id]);
    const limits=new LoginLimits(h.db,syntheticAbuseConfig());
    for(let i=0;i<2;i++)await(await begin(limits,account.email)).finish('incorrect');
    h.db.transaction=(op,options)=>transaction(tx=>op({...tx,run:async(sql,args=[])=>{
      if(fail&&sql.startsWith('DELETE FROM auth_abuse_reservations')){fail=false;throw new Error('Synthetic finalization write failure');}
      return tx.run(sql,args);
    }}),options);
    const response=await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'});
    assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);assert.deepEqual(await response.json(),{error:AUTH_BUSY_MESSAGE});
    assert.ok((await h.db.get('SELECT password_hash FROM users WHERE id=?',[account.user.id]))!.password_hash===original);
    assert.equal(Number((await h.db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?',[account.user.id]))!.n),1);
    for(const row of await h.db.all('SELECT failures FROM auth_abuse_keys'))assert.equal(JSON.parse(String(row.failures)).length,2);
    assert.equal((await counts(h.db)).reservations,0);
    assert.equal((await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'})).status,200);
    const aggregate=await h.db.get("SELECT failures FROM auth_abuse_keys WHERE scope='login-ip'");assert.equal(JSON.parse(String(aggregate!.failures)).length,2);
  }finally{h.db.transaction=transaction;await h.close();}
});

test(`durable login (${testDialect}): an actually disconnected client releases verified work without creating a session`,async()=>{
  const db=await openTestDb(),entered=barrier(),release=barrier(),closed=barrier(),finished=barrier();let pause=true;let outcome='';
  class Paused extends PasswordService{override async verifyLogin(){if(pause){entered.resolve();await release.promise;}return true;}}
  const limits=new LoginLimits(db,syntheticAbuseConfig());
  const app=createApp(db,{passwords:new Paused(),mailer:{enabled:false,async send(){}},loginLimits:{async begin(email,ip){
    const ticket=await limits.begin(email,ip);if('retryAfter'in ticket)return ticket;
    return{...ticket,async finish(value){outcome=value;try{return await ticket.finish(value);}finally{finished.resolve();}}};
  }}});
  const server=createServer((req,res)=>{if(req.url==='/api/auth/login')res.once('close',closed.resolve);app(req,res);}).listen(0,'127.0.0.1');
  await new Promise<void>(done=>server.once('listening',done));const base=`http://127.0.0.1:${(server.address()as AddressInfo).port}`;
  const credentials={email:'disconnected@example.test',password:'synthetic-password-123'};const controller=new AbortController();let pending:Promise<unknown>|undefined;
  try{
    assert.equal((await fetch(base+'/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials)})).status,201);
    pending=fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials),signal:controller.signal}).catch(()=>undefined);
    await entered.promise;controller.abort();await closed.promise;release.resolve();await finished.promise;await pending;
    assert.equal(outcome,'cancelled');assert.equal((await counts(db)).reservations,0);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM sessions'))!.n),1);
    pause=false;assert.equal((await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials)})).status,200);
  }finally{controller.abort();release.resolve();await pending;await new Promise<void>(done=>server.close(()=>done()));await db.close();}
});

test(`durable login (${testDialect}): real session-table unavailability returns 503, rolls back upgrades and recovers`,async()=>{
  const h=await securityHarness(false,false);let renamed=false;
  try{
    const account=await h.register(),original=legacyHash('synthetic-password-123');
    await h.db.run('UPDATE users SET password_hash=? WHERE id=?',[original,account.user.id]);
    await h.db.exec('ALTER TABLE sessions RENAME TO sessions_fixture_missing');renamed=true;
    const response=await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'});
    assert.equal(response.status,503);assert.equal(response.headers.get('Retry-After'),'1');assert.equal(response.headers.getSetCookie().length,0);assert.deepEqual(await response.json(),{error:AUTH_BUSY_MESSAGE});
    assert.ok((await h.db.get('SELECT password_hash FROM users WHERE id=?',[account.user.id]))!.password_hash===original);
    assert.equal((await counts(h.db)).reservations,0);
    await h.db.exec('ALTER TABLE sessions_fixture_missing RENAME TO sessions');renamed=false;
    assert.equal((await h.send('GET','/api/auth/me',undefined,account.cookie)).status,200);
    assert.equal((await h.send('POST','/api/auth/login',{email:account.email,password:'synthetic-password-123'})).status,200);
  }finally{if(renamed)await h.db.exec('ALTER TABLE sessions_fixture_missing RENAME TO sessions');await h.close();}
});

test(`durable login (${testDialect}): lock contention is bounded and recovers without silent memory fallback`,async()=>{
  const pair=await durableTestPair(),locked=barrier(),release=barrier(),attempted=barrier();
  const holder=pair.db.transaction(async tx=>{await tx.run('UPDATE auth_abuse_control SET id=id WHERE id=1');locked.resolve();await release.promise;});await locked.promise;
  const limits=new LoginLimits({...decorate(pair.peer,tx=>tx),transaction:(op,options)=>{attempted.resolve();return pair.peer.transaction(op,options);}},syntheticAbuseConfig());
  const started=performance.now(),request=limits.begin('synthetic@example.test','192.0.2.1');await attempted.promise;
  try{await assert.rejects(request,AbuseUnavailable);assert.ok(performance.now()-started<7000);}
  finally{release.resolve();await holder;}
  try{await(await begin(limits)).finish('success');}finally{await pair.close();}
});

test('durable login: invalid production HMAC configuration fails before opening a database',()=>{
  for(const key of [undefined,'invalid']){
    const env:NodeJS.ProcessEnv={...process.env,NODE_ENV:'production',INGRESS_MODE:'direct',TRUSTED_PROXY_CIDRS:'',DATABASE_URL:'synthetic-must-not-be-opened',DB_PATH:':memory:',MAIL_API_KEY:''};
    if(key===undefined)delete env.AUTH_RATE_LIMIT_KEY;else env.AUTH_RATE_LIMIT_KEY=key;
    const child=spawnSync(process.execPath,['--import','tsx','src/server.ts'],{env,encoding:'utf8',timeout:10_000});
    assert.notEqual(child.status,0);assert.ok(child.stderr.includes('AUTH_RATE_LIMIT_KEY must be explicitly'));
  }
});

if(testDialect==='sqlite')test('durable login (sqlite): a timed-out queued waiter cannot overtake an earlier transaction',async()=>{
  const db=await openTestDb(),entered=barrier(),release=barrier();let overtook=false;
  const held=db.transaction(async()=>{entered.resolve();await release.promise;});await entered.promise;
  const failed=new LoginLimits(db,syntheticAbuseConfig()).begin('synthetic@example.test','192.0.2.1');
  const last=db.transaction(async()=>{overtook=true;});
  try{await assert.rejects(failed,AbuseUnavailable);assert.equal(overtook,false);}
  finally{release.resolve();await held;await last;await db.close();}
});

if(testDialect==='postgres')test('durable login (postgres): terminating a checked-out backend rolls back completion and the pool recovers',async()=>{
  const pair=await durableTestPair(),entered=barrier(),release=barrier(),limits=new LoginLimits(pair.db,syntheticAbuseConfig());let pid=0;
  const ticket=await begin(limits);
  const pending=ticket.commit(async tx=>{
    pid=Number((await tx.get('SELECT pg_backend_pid() AS pid'))!.pid);
    await tx.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',['synthetic-killed','killed@example.test','synthetic-unused']);
    entered.resolve();await release.promise;return{authenticated:true};
  });
  // Attach rejection handling before triggering an asynchronous connection error.
  const rejected=assert.rejects(pending,AbuseUnavailable);await entered.promise;
  try{
    assert.equal((await pair.peer.get('SELECT pg_terminate_backend(?) AS killed',[pid]))!.killed,true);
    await rejected;release.resolve();
    assert.equal(await pair.peer.get('SELECT id FROM users WHERE id=?',['synthetic-killed']),undefined);
    assert.equal((await counts(pair.peer)).reservations,1);
    await ticket.finish('infrastructure');
    await(await begin(limits)).finish('success');
    assert.deepEqual(await counts(pair.peer),{keys:0,reservations:0});
  }finally{release.resolve();await Promise.allSettled([pending,rejected]);await pair.close();}
});

if(testDialect==='postgres')test('durable login (postgres): a stalled statement has a bounded deadline and a usable pool afterward',async()=>{
  const db=await openTestDb(),start=performance.now();
  try{
    await assert.rejects(db.transaction(tx=>tx.get('SELECT pg_sleep(10)'),{timeoutMs:100}));
    assert.ok(performance.now()-start<3000);
    assert.equal(Number((await db.get('SELECT 1 AS alive'))!.alive),1);
  }finally{await db.close();}
});
