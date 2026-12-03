import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {createApp} from '../src/app.js';
import {AuthPolicies,loadPolicyConfig,cleanupAuthTokens,type PolicyConfig} from '../src/authPolicies.js';
import {PasswordService,AUTH_BUSY_MESSAGE} from '../src/passwords.js';
import {loadIngressConfig} from '../src/ingress.js';
import type {Database} from '../src/db.js';
import type {Email} from '../src/mailer.js';
import {durableTestPair,clockedDatabase,syntheticAbuseConfig} from './support/durableLogin.js';
import {startSyntheticIngress,syntheticIngressConfig} from './support/syntheticIngress.js';
import {testDialect} from './support/database.js';
import {legacyHash} from './support/legacyPassword.js';

const defaults=loadPolicyConfig({NODE_ENV:'test'});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return{resolve,promise};};
const deadline=<T>(promise:Promise<T>)=>new Promise<T>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Synthetic synchronization deadline')),10000);promise.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});});
class SyntheticPasswords extends PasswordService{
  calls=0;
  override async hash(){this.calls++;return 'synthetic-unused-record';}
  override async hashForReset(){this.calls++;return 'synthetic-reset-record';}
  override async verify(){this.calls++;return true;}
  override async verifyLogin(){this.calls++;return true;}
}
async function serve(db:Database,config:PolicyConfig=defaults,enabled=true,passwords=new SyntheticPasswords(),clock?:()=>number){
  const messages:Email[]=[],policyDb=clock?clockedDatabase(db,clock):db,policies=new AuthPolicies(policyDb,config,syntheticAbuseConfig());
  const app=createApp(db,{ingress:syntheticIngressConfig(),authPolicies:policies,passwords,mailer:{enabled,async send(message){messages.push(message);}}});
  const proxy=await startSyntheticIngress(app);
  const send=(method:string,path:string,body?:unknown,cookie?:string,ip='192.0.2.1')=>fetch(proxy.base+path,{method,headers:{'Content-Type':'application/json','X-StudyPilot-Test-Client':ip,...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return{app,send,policies,messages,passwords,close:()=>proxy.close()};
}
async function seed(db:Database){const id=randomUUID(),email=`synthetic-${id}@example.test`,token=randomUUID();await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[id,email,'synthetic-unused-record']);await db.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)',[createHash('sha256').update(token).digest('hex'),id,Date.now()+86400000]);return{id,email,cookie:`sp_session=${token}`};}
async function token(db:Database,userId:string,purpose:string,expired=false){const value=randomUUID();await db.run('INSERT INTO auth_tokens(id,user_id,purpose,token_hash,new_email,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',[value,userId,purpose,createHash('sha256').update(value).digest('hex'),purpose==='change_email'?`changed-${randomUUID()}@example.test`:null,Date.now()+(expired?-86400001:86400000),Date.now()]);return value;}

for(const route of ['reset','verify-email','confirm-email-change'])test(`P2-B2 (${testDialect}) HTTP: ${route} shares ten-attempt admission and keeps other token dimensions independent`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db),b=await serve(pair.peer);
  try{
    const results=await Promise.all(Array.from({length:14},(_,i)=>(i%2?a:b).send('POST',`/api/auth/${route}`,{})));
    assert.equal(results.filter(r=>r.status===400).length,10);assert.equal(results.filter(r=>r.status===429).length,4);
    const limited=results.find(r=>r.status===429)!;assert.ok(Number(limited.headers.get('Retry-After'))>0);assert.deepEqual(await limited.json(),{error:'Too many token attempts. Try again later.'});
    const other=route==='reset'?'verify-email':'reset';assert.equal((await b.send('POST',`/api/auth/${other}`,{})).status,400);
    assert.equal(a.passwords.calls+b.passwords.calls,0);assert.equal((await pair.db.all('SELECT * FROM auth_tokens')).length,0);
  }finally{await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: forgot responses are generic, concurrent issuance is capped, and restart retains requests`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db),b=await serve(pair.peer);process.env.APP_URL='https://synthetic.example.test';let restarted:Awaited<ReturnType<typeof serve>>|undefined;
  try{
    const user=await seed(pair.db),expected={message:'If an account exists for that email, we sent a reset link.'};
    const responses=await Promise.all(Array.from({length:8},(_,i)=>(i%2?a:b).send('POST','/api/auth/forgot',{email:user.email})));
    for(const response of responses){assert.equal(response.status,200);assert.deepEqual(await response.json(),expected);}
    assert.equal(a.messages.length+b.messages.length,4);assert.equal((await pair.db.all("SELECT * FROM auth_tokens WHERE purpose='password_reset' AND used_at IS NULL")).length,1);
    restarted=await serve(pair.peer);assert.equal((await restarted.send('POST','/api/auth/forgot',{email:user.email})).status,200);assert.equal(restarted.messages.length,0);
    const unknown=await restarted.send('POST','/api/auth/forgot',{email:'unknown@example.test'},undefined,'192.0.2.2');assert.equal(unknown.status,200);assert.deepEqual(await unknown.json(),expected);assert.equal(restarted.messages.length,0);
    const row=await pair.db.get("SELECT expires_at,created_at FROM auth_tokens WHERE purpose='password_reset'");assert.equal(Number(row!.expires_at)-Number(row!.created_at),1800000);
  }finally{if(restarted)await restarted.close();await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: disabled mail issues no tokens and disabled resend never queries users or sessions`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db,defaults,false);
  try{
    const user=await seed(pair.db);
    const known=await a.send('POST','/api/auth/forgot',{email:user.email},undefined,'192.0.2.1'),unknown=await a.send('POST','/api/auth/forgot',{email:'unknown@example.test'},undefined,'192.0.2.2');assert.equal(known.status,200);assert.deepEqual(await known.json(),await unknown.json());
    const guarded:Database={dialect:pair.peer.dialect,all:pair.peer.all.bind(pair.peer),get:async(sql,args)=>{assert.ok(!/\b(users|sessions)\b/i.test(sql));return pair.peer.get(sql,args);},run:pair.peer.run.bind(pair.peer),exec:pair.peer.exec.bind(pair.peer),close:async()=>{},transaction:(op,options)=>pair.peer.transaction(tx=>op({...tx,get:async(sql,args)=>{assert.ok(!/\b(users|sessions)\b/i.test(sql));return tx.get(sql,args);}}),options)};
    const b=await serve(guarded,defaults,false);try{const first=await b.send('POST','/api/auth/resend-verification',{email:user.email},user.cookie,'2001:db8::1');assert.equal(first.status,202);assert.equal((await a.send('POST','/api/auth/resend-verification',{email:'unknown@example.test'},undefined,'2001:0DB8:0:0:0:0:0:1')).status,429);}finally{await b.close();}
    assert.equal(a.messages.length,0);assert.equal((await pair.db.all('SELECT * FROM auth_tokens')).length,0);
  }finally{await a.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: enabled resend has one shared delivery reservation per minute and five per day`,async()=>{
  const pair=await durableTestPair();let now=Date.now();const a=await serve(pair.db,defaults,true,undefined,()=>now),b=await serve(pair.peer,defaults,true,undefined,()=>now);process.env.APP_URL='https://synthetic.example.test';
  try{const user=await seed(pair.db);const results=await Promise.all([a.send('POST','/api/auth/resend-verification',{},user.cookie),b.send('POST','/api/auth/resend-verification',{},user.cookie)]);assert.deepEqual(results.map(r=>r.status).sort(),[202,429]);assert.equal(a.messages.length+b.messages.length,1);
    for(let i=0;i<4;i++){now+=61000;assert.equal((await b.send('POST','/api/auth/resend-verification',{},user.cookie)).status,202);}now+=61000;
    const limit=await a.send('POST','/api/auth/resend-verification',{},user.cookie);assert.equal(limit.status,429);assert.ok(Number(limit.headers.get('Retry-After'))>60);assert.equal(a.messages.length+b.messages.length,5);assert.equal((await pair.db.all("SELECT * FROM auth_tokens WHERE purpose='verify' AND used_at IS NULL")).length,1);
  }finally{await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: pending and successful registrations share configured IP/global budgets without partial accounts`,async()=>{
  const pair=await durableTestPair(),config={...defaults,registrationPerIpHour:2,registrationPerHour:2},entered=deferred(),release=deferred();
  class Gated extends SyntheticPasswords{override async hash(){this.calls++;if(this.calls===2)entered.resolve();await release.promise;return'synthetic-only';}}
  const service=new Gated(),a=await serve(pair.db,config,false,service),b=await serve(pair.peer,config,false,service);const pending:Promise<Response>[]=[];
  try{for(let i=0;i<2;i++)pending.push((i?a:b).send('POST','/api/auth/register',{email:`new-${i}@example.test`,password:'synthetic-password-123'}));await deadline(entered.promise);
    const limited=await a.send('POST','/api/auth/register',{email:'extra@example.test',password:'synthetic-password-123'});assert.equal(limited.status,429);assert.equal(service.calls,2);assert.equal((await pair.db.all('SELECT * FROM users')).length,0);
    release.resolve();for(const response of await Promise.all(pending))assert.equal(response.status,201);
    assert.equal((await b.send('POST','/api/auth/register',{email:'other@example.test',password:'synthetic-password-123'},undefined,'192.0.2.2')).status,429);
    assert.equal((await pair.db.all('SELECT * FROM users')).length,2);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,2);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);
  }finally{release.resolve();await Promise.allSettled(pending);await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: rotating identities still share aggregate expensive-work admission`,async()=>{
  const pair=await durableTestPair(),config={...defaults,workPerMinute:2,workPerClientMinute:2},a=await serve(pair.db,config,false),b=await serve(pair.peer,config,false);
  try{for(let i=0;i<2;i++)assert.equal((await(i?a:b).send('POST','/api/auth/login',{email:`unknown-${i}@example.test`,password:'synthetic-password-123'},undefined,`2001:db8::${i+1}`)).status,401);
    const limited=await b.send('POST','/api/auth/login',{email:'another@example.test',password:'synthetic-password-123'},undefined,'198.51.100.1');assert.equal(limited.status,429);assert.ok(Number(limited.headers.get('Retry-After'))>0);assert.equal(a.passwords.calls+b.passwords.calls,2);
    assert.equal((await pair.db.all('SELECT * FROM sessions')).length,0);assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='work-global'"))!.history)).length,2);
  }finally{await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: late reset cannot consume a token, mutate a password or revoke sessions`,async()=>{
  const pair=await durableTestPair();let now=Date.now();class Late extends SyntheticPasswords{override async hashForReset(){this.calls++;now+=60000;return'synthetic-late';}}
  const a=await serve(pair.db,defaults,false,new Late(),()=>now);
  try{const user=await seed(pair.db),value=await token(pair.db,user.id,'password_reset');const response=await a.send('POST','/api/auth/reset',{token:value,newPassword:'synthetic-password-123'});assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);assert.equal((await pair.db.get('SELECT password_hash FROM users WHERE id=?',[user.id]))!.password_hash,'synthetic-unused-record');assert.equal((await pair.db.get('SELECT used_at FROM auth_tokens WHERE id=?',[value]))!.used_at,null);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,1);}
  finally{await a.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: token cleanup and live issuance/consumption preserve single-use and account isolation`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db),b=await serve(pair.peer);process.env.APP_URL='https://synthetic.example.test';
  try{const user=await seed(pair.db),other=await seed(pair.db),valid=await token(pair.db,user.id,'verify'),expired=await token(pair.db,other.id,'verify',true);const results=await Promise.all([cleanupAuthTokens(pair.peer),a.send('POST','/api/auth/verify-email',{token:valid}),b.send('POST','/api/auth/forgot',{email:user.email})]);assert.equal(results[1].status,200);assert.equal(results[2].status,200);
    assert.equal((await a.send('POST','/api/auth/verify-email',{token:valid})).status,400);assert.equal((await b.send('POST','/api/auth/verify-email',{token:expired})).status,400);assert.equal((await pair.db.get('SELECT email_verified_at FROM users WHERE id=?',[other.id]))!.email_verified_at,null);assert.ok((await pair.db.get('SELECT email_verified_at FROM users WHERE id=?',[user.id]))!.email_verified_at);
    const reset=await token(pair.db,user.id,'password_reset');assert.equal((await a.send('POST','/api/auth/verify-email',{token:reset})).status,400);assert.equal((await pair.db.get('SELECT used_at FROM auth_tokens WHERE id=?',[reset]))!.used_at,null);
  }finally{await a.close();await b.close();await pair.close();}
});

for(const path of ['/api/auth/register','/api/auth/reset','/api/auth/email'])test(`P2-B2 (${testDialect}) HTTP: cancellation during ${path} keeps work charged without mutation`,async()=>{
  const pair=await durableTestPair(),entered=deferred(),release=deferred(),closed=deferred(),finished=deferred();
  class Paused extends SyntheticPasswords{
    async pause(){this.calls++;entered.resolve();await release.promise;}
    override async hash(){await this.pause();return'synthetic-never-written';}
    override async hashForReset(){await this.pause();return'synthetic-never-written';}
    override async verify(){await this.pause();return true;}
  }
  const policies=new AuthPolicies(pair.db,defaults,syntheticAbuseConfig()),original=policies.expensive.bind(policies);
  policies.expensive=async(ip,cost)=>{const ticket=await original(ip,cost);return{...ticket,async finish(outcome,operation,database){try{return await ticket.finish(outcome,operation,database);}finally{if(path==='/api/auth/reset')finished.resolve();}}};};
  const legacy=policies.legacy.bind(policies);policies.legacy=async(...args)=>{const ticket=await legacy(...args);return{...ticket,async finish(...args){try{return await ticket.finish(...args);}finally{finished.resolve();}}};};
  const app=createApp(pair.db,{ingress:loadIngressConfig({INGRESS_MODE:'direct'}),authPolicies:policies,passwords:new Paused(),mailer:{enabled:path==='/api/auth/email',async send(){}}});
  const server=createServer((req,res)=>{if(req.url===path)res.once('close',closed.resolve);app(req,res);}).listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));const base=`http://127.0.0.1:${(server.address()as AddressInfo).port}`,controller=new AbortController();let pending:Promise<unknown>|undefined;
  try{const user=await seed(pair.db),value=await token(pair.db,user.id,'password_reset');const before=await pair.db.all('SELECT id,email,password_hash FROM users ORDER BY id');const body=path.endsWith('register')?{email:'cancelled@example.test',password:'synthetic-password-123'}:path.endsWith('reset')?{token:value,newPassword:'synthetic-password-123'}:{newEmail:'changed@example.test',password:'synthetic-password-123'};
    pending=fetch(base+path,{method:path.endsWith('email')?'PATCH':'POST',headers:{'Content-Type':'application/json',Cookie:user.cookie},body:JSON.stringify(body),signal:controller.signal}).catch(()=>undefined);await deadline(entered.promise);controller.abort();await deadline(closed.promise);release.resolve();await deadline(finished.promise);await pending;
    // The last route ticket (or reset's sole work ticket) signals completion;
    // socket closure alone does not prove asynchronous finalizers have ended.
    await new Promise<void>(done=>server.close(()=>done()));
    assert.deepEqual(await pair.db.all('SELECT id,email,password_hash FROM users ORDER BY id'),before);assert.equal((await pair.db.get('SELECT used_at FROM auth_tokens WHERE id=?',[value]))!.used_at,null);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,1);
    assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='work-global'"))!.history)).length,1);
    assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);
  }finally{controller.abort();release.resolve();await pending;if(server.listening)await new Promise<void>(done=>server.close(()=>done()));await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: real policy-store outage prevents hashing and recovers with intact state`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db,defaults,false);let renamed=false;
  try{await a.policies.initialize();await pair.db.exec('ALTER TABLE auth_policy_control RENAME TO auth_policy_unavailable');renamed=true;
    const response=await a.send('POST','/api/auth/register',{email:'outage@example.test',password:'synthetic-password-123'});assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:AUTH_BUSY_MESSAGE});assert.equal(a.passwords.calls,0);assert.equal((await pair.db.all('SELECT * FROM users')).length,0);
    await pair.db.exec('ALTER TABLE auth_policy_unavailable RENAME TO auth_policy_control');renamed=false;assert.equal((await a.send('POST','/api/auth/register',{email:'outage@example.test',password:'synthetic-password-123'})).status,201);
  }finally{if(renamed)await pair.db.exec('ALTER TABLE auth_policy_unavailable RENAME TO auth_policy_control');await a.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: known-only issuance failure retains generic forgot responses and sends nothing`,async()=>{
  const pair=await durableTestPair();let fault=false;
  const wrapped:Database={dialect:pair.db.dialect,all:pair.db.all.bind(pair.db),get:pair.db.get.bind(pair.db),run:pair.db.run.bind(pair.db),exec:pair.db.exec.bind(pair.db),close:async()=>{},transaction:(op,options)=>pair.db.transaction(tx=>op({...tx,run:async(sql,args=[])=>{if(fault&&sql.startsWith('INSERT INTO auth_tokens'))throw new Error('Synthetic token issuance outage');return tx.run(sql,args);}}),options)};
  const a=await serve(wrapped);process.env.APP_URL='https://synthetic.example.test';
  try{const user=await seed(pair.db);fault=true;const known=await a.send('POST','/api/auth/forgot',{email:user.email}),unknown=await a.send('POST','/api/auth/forgot',{email:'unknown@example.test'},undefined,'192.0.2.2');assert.equal(known.status,200);assert.equal(unknown.status,200);assert.deepEqual(await known.json(),await unknown.json());assert.equal(a.messages.length,0);assert.equal((await pair.db.all('SELECT * FROM auth_tokens')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);fault=false;assert.equal((await a.send('POST','/api/auth/forgot',{email:user.email})).status,200);assert.equal(a.messages.length,1);}
  finally{await a.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: weaker-login upgrade reserves two work units before verification`,async()=>{
  const pair=await durableTestPair(),config={...defaults,workPerMinute:2},a=await serve(pair.db,config,false);
  try{const user=await seed(pair.db);await pair.db.run('UPDATE users SET password_hash=? WHERE id=?',[legacyHash('synthetic-password-123'),user.id]);const spent=await a.policies.expensive('198.51.100.1');await spent.finish('success');
    const response=await a.send('POST','/api/auth/login',{email:user.email,password:'synthetic-password-123'});assert.equal(response.status,429);assert.equal(a.passwords.calls,0);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,1);assert.equal((await pair.db.all('SELECT * FROM auth_abuse_reservations')).length,0);assert.equal(JSON.parse(String((await pair.db.get("SELECT history FROM auth_policy_keys WHERE policy='work-global'"))!.history)).length,1);
  }finally{await a.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: concurrent email confirmations preserve uniqueness, losing token and unrelated sessions`,async()=>{
  const pair=await durableTestPair(),a=await serve(pair.db),b=await serve(pair.peer);
  try{const first=await seed(pair.db),second=await seed(pair.db),ta=await token(pair.db,first.id,'change_email'),tb=await token(pair.db,second.id,'change_email');await pair.db.run('UPDATE auth_tokens SET new_email=? WHERE id IN (?,?)',['shared-target@example.test',ta,tb]);
    const results=await Promise.all([a.send('POST','/api/auth/confirm-email-change',{token:ta},first.cookie),b.send('POST','/api/auth/confirm-email-change',{token:tb},second.cookie)]);assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
    assert.equal((await pair.db.all("SELECT * FROM users WHERE email='shared-target@example.test'")).length,1);assert.equal((await pair.db.all('SELECT * FROM auth_tokens WHERE used_at IS NOT NULL')).length,1);assert.equal(a.messages.length+b.messages.length,1);
    assert.equal((await a.send('GET','/api/auth/me',undefined,first.cookie)).status,200);assert.equal((await b.send('GET','/api/auth/me',undefined,second.cookie)).status,200);
  }finally{await a.close();await b.close();await pair.close();}
});

test(`P2-B2 (${testDialect}) HTTP: disconnect before expensive admission releases route reservations without work`,async()=>{
  const pair=await durableTestPair(),entered=deferred(),release=deferred(),closed=deferred(),finished=deferred();
  const wrapped:Database={dialect:pair.db.dialect,all:pair.db.all.bind(pair.db),get:pair.db.get.bind(pair.db),run:pair.db.run.bind(pair.db),exec:pair.db.exec.bind(pair.db),close:async()=>{},transaction:(op,options)=>pair.db.transaction(tx=>op({...tx,get:async(sql,args)=>{if(sql.startsWith('SELECT id FROM users WHERE LOWER(email)')){entered.resolve();await release.promise;}return tx.get(sql,args);}}),options)};
  const policies=new AuthPolicies(wrapped,defaults,syntheticAbuseConfig()),original=policies.legacy.bind(policies);policies.legacy=async(...args)=>{const ticket=await original(...args);return{...ticket,async finish(...args){try{return await ticket.finish(...args);}finally{finished.resolve();}}};};
  const service=new SyntheticPasswords(),app=createApp(wrapped,{ingress:loadIngressConfig({INGRESS_MODE:'direct'}),authPolicies:policies,passwords:service,mailer:{enabled:false,async send(){}}});
  const server=createServer((req,res)=>{res.once('close',closed.resolve);app(req,res);}).listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));const controller=new AbortController();let pending:Promise<unknown>|undefined;
  try{pending=fetch(`http://127.0.0.1:${(server.address()as AddressInfo).port}/api/auth/register`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'cancelled-before@example.test',password:'synthetic-password-123'}),signal:controller.signal}).catch(()=>undefined);await deadline(entered.promise);controller.abort();await deadline(closed.promise);release.resolve();await deadline(finished.promise);await pending;await new Promise<void>(done=>server.close(()=>done()));
    assert.equal(service.calls,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_keys')).length,0);assert.equal((await pair.db.all('SELECT * FROM auth_policy_reservations')).length,0);assert.equal((await pair.db.all('SELECT * FROM users')).length,0);assert.equal((await pair.db.all('SELECT * FROM sessions')).length,0);
  }finally{controller.abort();release.resolve();await pending;if(server.listening)await new Promise<void>(done=>server.close(()=>done()));await pair.close();}
});
