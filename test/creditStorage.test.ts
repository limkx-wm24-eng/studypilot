import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { readFile, writeFile } from 'node:fs/promises';
import { migrate, openDb, type Database } from '../src/db.js';
import { CREDIT_MIGRATION, observeLegacyCredits } from '../src/creditStorage.js';
import { openTestDb, openTestPeer, testDialect } from './support/database.ts';
import { syntheticCreditObservation } from './support/creditObservation.ts';
import { calculateGpa, calculateCgpa, neededAverage } from '../web/src/gradeCalc.ts';
import { summarizeAcademic } from '../web/src/academicPresentation.ts';
import { captureLegacyObservation } from '../scripts/observe-legacy-credits.ts';
import { requireTestDatabaseUrl } from './support/postgresSafety.ts';

const source = await readFile(new URL('../migrations/015_course_credit_precision.postgres.sql', import.meta.url), 'utf8');
const wrap = (db: Database, decorate: (tx: Database) => Database): Database => ({
  all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), exec: db.exec.bind(db),
  transaction: operation => db.transaction(tx => operation(decorate(tx))), close: async () => {},
});
async function state(db: Database) {
  return {
    rows: await db.all("SELECT *, encode(float4send(credit_hours),'hex') AS bits FROM courses ORDER BY id"),
    type: await db.get("SELECT format_type(atttypid,atttypmod) AS type,attnotnull FROM pg_attribute WHERE attrelid='courses'::regclass AND attname='credit_hours'"),
    ledger: await db.all('SELECT * FROM schema_migrations ORDER BY id'),
    constraints: await db.all("SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='courses'::regclass ORDER BY conname"),
  };
}
async function seed(db: Database) {
  for (const id of ['alice', 'bob']) await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)', [id, `${id}@example.test`, 'synthetic-unused']);
  const rows = [
    ['a','alice','Boundary',0.1,'A'], ['b','alice','Boundary',0.3,'F'],
    ['c','alice','Rounding',0.666675,'A'], ['d','alice','Rounding',0.333325,'C'],
    ['e','alice','Reduced',0.3333333333333333,'B'], ['f','alice','Reduced',1.2345678901234567,null],
    ['g','bob','Owner',10,'A'], ['h','bob','Pending',0.25,null], ['i','bob','Failed',1,'F'],
  ];
  for (const [id,user,semester,credit,grade] of rows) await db.run('INSERT INTO courses VALUES(?,?,?,?,?,?)', [id,user,semester,`Synthetic ${id}`,credit,grade]);
}
const apiRows = async (db: Database) => (await db.all('SELECT * FROM courses ORDER BY id')).map(r => ({
  id:r.id,userId:r.user_id,courseName:r.course_name,semesterLabel:String(r.semester_label),creditHours:Number(r.credit_hours),grade:r.grade,
}));
function academics(rows: any[]) {
  return Object.fromEntries(['alice','bob'].map(user => {
    const owned = rows.filter(r => r.userId === user);
    const cgpa = calculateCgpa(owned);
    return [user, { cgpa, summary:summarizeAcademic(owned), semesters:Object.fromEntries([...new Set(owned.map(r=>r.semesterLabel))].map(s=>[s,calculateGpa(owned.filter(r=>r.semesterLabel===s))])),
      targets:[neededAverage(cgpa,0,0),neededAverage(cgpa,1,0),neededAverage(cgpa,3,1),neededAverage(cgpa,4,0.1),neededAverage(cgpa,2.123456789,3)] }];
  }));
}

test(`P5-11 (${testDialect}) fresh initialization and repeat startup retain the correct dialect ledger`, async () => {
  const db = await openTestDb();
  try {
    const ledger = await db.all('SELECT * FROM schema_migrations ORDER BY id');
    assert.equal(ledger.some(r=>r.id===CREDIT_MIGRATION),testDialect==='postgres');
    if(testDialect==='postgres') {
      assert.equal((await db.get("SELECT data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='courses' AND column_name='credit_hours'"))?.data_type,'double precision');
      assert.deepEqual(await db.get("SELECT convalidated FROM pg_constraint WHERE conrelid='courses'::regclass AND conname='courses_credit_hours_range'"),{convalidated:true});
      assert.equal((await db.get("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname LIKE 'studypilot_credit_%'"))?.n,0);
    } else assert.equal((await db.all('PRAGMA table_info(courses)')).find(r=>r.name==='credit_hours')?.type,'REAL');
    await migrate(db,testDialect);assert.deepEqual(await db.all('SELECT * FROM schema_migrations ORDER BY id'),ledger);
  } finally {await db.close();}
});

if(testDialect==='postgres') {
  test('P5-11 reused-profile verification remains inside the existing transaction deadline',async t=>{
    const db=await openTestDb();
    try{
      const original=Client.prototype.query;
      let callbackRan=false;
      t.mock.method(Client.prototype,'query',function(this:Client,...args:any[]){
        if(args[0]?.text==='SHOW extra_float_digits')return new Promise((resolve,reject)=>setTimeout(()=>{
          Promise.resolve((original as any).apply(this,args)).then(resolve,reject);
        },200));
        return (original as any).apply(this,args);
      });
      await assert.rejects(db.transaction(async()=>{callbackRan=true;},{timeoutMs:50}),/Database transaction deadline expired/);
      assert.equal(callbackRan,false);t.mock.restoreAll();
      await new Promise(r=>setTimeout(r,250));
      assert.equal((await db.get('SHOW extra_float_digits'))?.extra_float_digits,'1');
    }finally{t.mock.restoreAll();await db.close();}
  });
  test('P5-11 candidate sets and verifies profile 1 before queries even with legacy connection options 0',async()=>{
    const owner=await openTestDb();let db:Database|undefined;
    try{
      const schema=String((await owner.get('SELECT current_schema() AS name'))!.name);
      const url=new URL(requireTestDatabaseUrl(process.env.TEST_DATABASE_URL));
      url.searchParams.set('options',`-c search_path=${schema} -c extra_float_digits=0`);
      for(let i=0;i<2;i++){
        db=await openDb(':memory:',{databaseUrl:url.toString()});
        assert.equal((await db.get('SHOW extra_float_digits'))?.extra_float_digits,'1');
        assert.equal((await db.get('SELECT 11.999999999999998::float8 AS value'))?.value,11.999999999999998);
        await db.close();db=undefined;
      }
    }finally{await db?.close();await owner.close();}
  });
  test('P5-11 actual 015 preserves legacy API records, exact academic fractions and all relationships',async()=>{
    const db=await openTestDb(14);let peer:Database|undefined;
    try {
      await seed(db);const before=await apiRows(db),academic=academics(before);
      assert.equal(before.find(r=>r.id==='e')!.creditHours,0.33333334); // Original P5-C REAL expectation.
      const a=calculateGpa(before.filter(r=>r.semesterLabel==='Boundary'));
      assert.deepEqual(a.status==='valid'?a.exact:null,{points:{n:2n,d:5n},credits:{n:2n,d:5n}});
      assert.equal(neededAverage(a,1,0).status,'met-no-future');
      assert.equal(calculateGpa(before.filter(r=>r.semesterLabel==='Rounding')).gpa,3.3334);
      assert.deepEqual(neededAverage(calculateGpa(before.filter(r=>r.semesterLabel==='Owner')),3,1),{target:3,lowest:3.6364,highest:4,status:'already-secured',needed:0});
      const keys=await db.all("SELECT conname,confrelid,confdeltype FROM pg_constraint WHERE conrelid='courses'::regclass AND contype='f'");
      const indexes=await db.all("SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='courses' ORDER BY indexname");
      const fileBefore=await db.get("SELECT pg_relation_filenode('courses') AS n");
      await syntheticCreditObservation(db);await migrate(db,'postgres');
      assert.deepEqual(await apiRows(db),before);assert.deepEqual(academics(await apiRows(db)),academic);
      assert.deepEqual(await db.all("SELECT conname,confrelid,confdeltype FROM pg_constraint WHERE conrelid='courses'::regclass AND contype='f'"),keys);
      assert.deepEqual(await db.all("SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='courses' ORDER BY indexname"),indexes);
      assert.notDeepEqual(await db.get("SELECT pg_relation_filenode('courses') AS n"),fileBefore);
      const ledger=await db.all('SELECT * FROM schema_migrations ORDER BY id');
      await migrate(db,'postgres');peer=await openTestPeer(db);
      assert.deepEqual(await apiRows(peer),before);assert.deepEqual(await peer.all('SELECT * FROM schema_migrations ORDER BY id'),ledger);
      await assert.rejects(db.run('INSERT INTO courses VALUES(?,?,?,?,?,?)',['orphan','missing','Synthetic','Orphan',1,'F']));
      await db.run('DELETE FROM users WHERE id=?',['bob']);assert.equal((await db.all("SELECT * FROM courses WHERE user_id='bob'")).length,0);
      assert.equal((await db.all("SELECT * FROM courses WHERE user_id='alice'")).length,6);
    } finally {await peer?.close();await db.close();}
  });

  for(const value of [0,-1,13,NaN,Infinity,-Infinity,null]) test(`P5-11 invalid historical ${value} stops atomically`,async()=>{
    const db=await openTestDb(14);
    try {
      await seed(db);if(value===null)await db.exec('ALTER TABLE courses ALTER COLUMN credit_hours DROP NOT NULL');
      await db.run('UPDATE courses SET credit_hours=? WHERE id=?',[value,'a']);const before=await state(db);
      await assert.rejects(migrate(db,'postgres'),/P5_CREDIT_LEGACY_INVALID/);assert.deepEqual(await state(db),before);
    }finally{await db.close();}
  });

  for(const failure of ['missing','profile','database','schema','fingerprint','changed-records','unattested']) test(`P5-11 ${failure} legacy observation stops without schema/history changes`,async()=>{
    const db=await openTestDb(14);
    try{
      await seed(db);const {path,observation}=await syntheticCreditObservation(db);
      if(failure==='missing')process.env.COURSE_CREDIT_LEGACY_OBSERVATION_FILE='';
      if(failure==='profile')await writeFile(path,JSON.stringify({...observation,extraFloatDigits:0}));
      if(failure==='database')await writeFile(path,JSON.stringify({...observation,database:'different_test'}));
      if(failure==='schema')await writeFile(path,JSON.stringify({...observation,schema:'different_test'}));
      if(failure==='fingerprint')await writeFile(path,JSON.stringify({...observation,creditsSha256:'0'.repeat(64)}));
      if(failure==='unattested')await writeFile(path,JSON.stringify({...observation,verificationReference:''}));
      if(failure==='changed-records')await db.run("UPDATE courses SET credit_hours=0.2 WHERE id='a'");
      const before=await state(db);await assert.rejects(migrate(db,'postgres'),/P5_CREDIT_HISTORY_(UNVERIFIED|MISMATCH)/);assert.deepEqual(await state(db),before);
    }finally{await db.close();}
  });

  test('P5-11 observation tool measures the unmodified legacy profile and refuses incompatible output',async()=>{
    const db=await openTestDb(14);
    try{
      await seed(db);const {path,observation}=await syntheticCreditObservation(db);
      const url=new URL(requireTestDatabaseUrl(process.env.TEST_DATABASE_URL));url.searchParams.set('options',`-c search_path=${observation.schema} -c extra_float_digits=0`);
      // Existing file is not overwritten even on capture failure.
      await assert.rejects(captureLegacyObservation(url.toString(),path,observation.verificationReference),/P5_CREDIT_PROFILE_INCOMPATIBLE/);
      assert.deepEqual(JSON.parse(await readFile(path,'utf8')),observation);
      url.searchParams.set('options',`-c search_path=${observation.schema} -c extra_float_digits=1`);
      const output=path+'.measured';
      try{await captureLegacyObservation(url.toString(),output,observation.verificationReference);assert.deepEqual(JSON.parse(await readFile(output,'utf8')),observation);}
      finally{const {rm}=await import('node:fs/promises');await rm(output,{force:true});}
      await db.transaction(async tx=>{await tx.exec('SET LOCAL extra_float_digits=0');await assert.rejects(observeLegacyCredits(tx),/P5_CREDIT_PROFILE_INCOMPATIBLE/);});
    }finally{await db.close();}
  });

  for(const phase of ['preservation','ddl','ledger'])test(`P5-11 ${phase} failure rolls back actual 015 and retries safely`,async()=>{
    const db=await openTestDb(14);
    try{
      await seed(db);await syntheticCreditObservation(db);const before=await state(db);
      const broken=wrap(db,tx=>({...tx,exec:async sql=>{
        if(sql!==source)return tx.exec(sql);
        const split=sql.indexOf('-- P5 preservation verification:');assert.ok(split>0);
        await tx.exec(sql.slice(0,split));
        if(phase==='ddl')throw new Error('Synthetic DDL failure after conversion');
        if(phase==='preservation')await tx.run("UPDATE courses SET credit_hours=2 WHERE id='a'");
        await tx.exec(sql.slice(split));
      },run:async(sql,values=[])=>{if(phase==='ledger'&&sql.startsWith('INSERT INTO schema_migrations')&&values[0]===CREDIT_MIGRATION)throw new Error('Synthetic ledger failure');return tx.run(sql,values);}}));
      await assert.rejects(migrate(broken,'postgres'),phase==='preservation'?/P5_CREDIT_PRESERVATION_FAILED/:/Synthetic/);
      assert.deepEqual(await state(db),before);await migrate(db,'postgres');
      assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM schema_migrations WHERE id=?',[CREDIT_MIGRATION]))?.n,1);
    }finally{await db.close();}
  });

  test('P5-11 independent pools apply populated 015 exactly once',async()=>{
    const db=await openTestDb(14),peer=await openTestPeer(db);
    try{
      await seed(db);await syntheticCreditObservation(db);const before=await apiRows(db);let executions=0;
      const watched=(d:Database)=>wrap(d,tx=>({...tx,exec:async sql=>{if(sql===source)executions++;await tx.exec(sql);}}));
      await Promise.all([migrate(watched(db),'postgres'),migrate(watched(peer),'postgres')]);
      assert.equal(executions,1);assert.deepEqual(await apiRows(db),before);
      assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM schema_migrations WHERE id=?',[CREDIT_MIGRATION]))?.n,1);
    }finally{await peer.close();await db.close();}
  });

  test('P5-11 an existing course writer bounds migration lock wait and cannot invalidate the captured baseline',async()=>{
    const db=await openTestDb(14),peer=await openTestPeer(db);let release!:()=>void,entered!:()=>void;
    const enteredPromise=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
    let holding:Promise<void>|undefined;
    try{
      await seed(db);await syntheticCreditObservation(db);const before=await state(db);
      holding=db.transaction(async tx=>{await tx.run("UPDATE courses SET course_name=course_name WHERE id='a'");entered();await gate;});
      await enteredPromise;const started=performance.now();
      await assert.rejects(migrate(peer,'postgres'),(e:any)=>e.code==='55P03');
      assert.ok(performance.now()-started>=14_000);assert.ok(performance.now()-started<22_000);
      release();await holding;assert.deepEqual(await state(db),before);await migrate(peer,'postgres');
    }finally{release?.();await holding;await peer.close();await db.close();}
  });

  test('P5-11 new, reused, simultaneous and replacement connections verify output precision',async()=>{
    const db=await openTestDb(),peer=await openTestPeer(db);
    try{
      const pids=new Set<number>();let arrivals=0,release!:()=>void;
      const gate=new Promise<void>(r=>release=r);
      await Promise.all(Array.from({length:4},()=>db.transaction(async tx=>{
        const r=await tx.get("SELECT pg_backend_pid() AS pid,current_setting('extra_float_digits') AS profile,1.2345678901234567::float8 AS credit");
        assert.equal(r?.profile,'1');assert.equal(r?.credit,1.2345678901234567);pids.add(Number(r!.pid));if(++arrivals===4)release();await gate;
      })));
      assert.equal(pids.size,4);
      for(let i=0;i<4;i++)assert.equal((await db.get('SHOW extra_float_digits'))?.extra_float_digits,'1');
      // A changed reused session is rejected and discarded before an app query.
      await db.exec('SET extra_float_digits=0');await assert.rejects(db.get('SELECT 1'),/P5_CREDIT_PROFILE_INCOMPATIBLE/);
      const old=Number((await peer.get('SELECT pg_backend_pid() AS pid'))!.pid);
      await db.get('SELECT pg_terminate_backend(?) AS terminated',[old]);
      await new Promise(r=>setTimeout(r,30));
      assert.equal((await peer.get('SHOW extra_float_digits'))?.extra_float_digits,'1');
      assert.notEqual(Number((await peer.get('SELECT pg_backend_pid() AS pid'))!.pid),old);
    }finally{await peer.close();await db.close();}
  });

  test('P5-11 PostgreSQL validated range and NOT NULL reject all invalid raw values',async()=>{
    const db=await openTestDb();
    try{
      await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',['alice','alice@example.test','synthetic']);
      for(const value of [0,-0,-1,12.000000000000002,13,NaN,Infinity,-Infinity,null])await assert.rejects(db.run('INSERT INTO courses VALUES(?,?,?,?,?,?)',['bad','alice','Synthetic','Synthetic',value,'F']),(e:any)=>e.code===(value===null?'23502':'23514'));
      assert.deepEqual(await db.all('SELECT * FROM courses'),[]);
    }finally{await db.close();}
  });

  test('P5-11 ordinary query connection loss is handled and replacement verifies precision',async()=>{
    const db=await openTestDb(),peer=await openTestPeer(db);
    try{
      const pid=(await db.get('SELECT pg_backend_pid() AS pid'))!.pid;
      const query=db.get('SELECT pg_sleep(10)');
      const rejected=assert.rejects(query);
      await new Promise(r=>setTimeout(r,100));
      await peer.get('SELECT pg_terminate_backend(?)',[pid]);await rejected;
      assert.equal((await db.get('SHOW extra_float_digits'))?.extra_float_digits,'1');
    }finally{await peer.close();await db.close();}
  });

  test('P5-11 observation batches preserve more than one cursor page',async()=>{
    const db=await openTestDb(14);
    try{
      await seed(db);
      await db.exec("INSERT INTO courses SELECT 'batch-' || n,'alice','Synthetic batch','Synthetic',0.1::real,'F' FROM generate_series(1,260) AS n");
      const {observation}=await syntheticCreditObservation(db);assert.equal(observation.courseCount,269);
      const before=await apiRows(db);await migrate(db,'postgres');assert.deepEqual(await apiRows(db),before);
    }finally{await db.close();}
  });
}
