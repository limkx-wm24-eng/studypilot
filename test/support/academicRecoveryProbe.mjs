// Private fixture helper; loaded only by rollbackProbe in owned Docker resources.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// Execute each image's own immutable calculation source with Node 22's native
// type stripping. Resolve its existing extensionless TS imports without edits,
// copying modules, installing packages or substituting the candidate engine.
registerHooks({resolve(specifier,context,next){
  return next(specifier.startsWith('.')&&!extname(specifier)?specifier+'.ts':specifier,context);
}});
const {calculateGpa,calculateCgpa,neededAverage}=await import('/academic-source/web/src/gradeCalc.ts');
const {summarizeAcademic}=await import('/academic-source/web/src/academicPresentation.ts');
const plain=value=>JSON.parse(JSON.stringify(value,(_,v)=>typeof v==='bigint'?v.toString():v));

export async function academicProbe(command,db){
  if(command.op==='academic-profile')return process.env.DATABASE_URL?
    db.get("SELECT current_setting('extra_float_digits') AS profile,11.999999999999998::float8 AS near_twelve"):{profile:'sqlite'};
  if(command.op==='academic-seed'){
    const {hashPassword}=await import('/app/dist/passwords.js');
    for(const who of ['alice','bob'])await db.run('INSERT INTO users(id,email,password_hash) VALUES(?,?,?)',[`academic-${who}`,`academic-${who}@example.test`,await hashPassword('synthetic-recovery-123')]);
    const rows=[['a','alice','Boundary',.1,'A'],['b','alice','Boundary',.3,'F'],['c','alice','Rounding',.666675,'A'],['d','alice','Rounding',.333325,'C'],['e','alice','Reduced',.3333333333333333,'B'],['f','alice','Pending',1.25,null],['g','bob','Owner',10,'A'],['h','bob','Pending',.25,null]];
    for(const [id,user,semester,credits,grade]of rows)await db.run('INSERT INTO courses VALUES(?,?,?,?,?,?)',[randomUUID(),`academic-${user}`,semester,`Synthetic ${id}`,credits,grade]);
    if(process.env.DATABASE_URL){
      const {observeLegacyCredits,LEGACY_CREDIT_CHECKPOINT}=await import('/app/dist/creditStorage.js');
      const observation=await db.transaction(async tx=>{await tx.exec('LOCK TABLE courses IN SHARE MODE');return observeLegacyCredits(tx);});
      await writeFile(process.env.COURSE_CREDIT_LEGACY_OBSERVATION_FILE,JSON.stringify({...observation,legacyCheckpoint:LEGACY_CREDIT_CHECKPOINT,verificationReference:'synthetic-grade-compatible-recovery-profile-1'}));
    }
  }
  const rows=(await db.all('SELECT * FROM courses ORDER BY id')).map(r=>({id:r.id,userId:r.user_id,semesterLabel:r.semester_label,courseName:r.course_name,creditHours:Number(r.credit_hours),grade:r.grade}));
  const academics=Object.fromEntries(['academic-alice','academic-bob'].map(user=>{
    const owned=rows.filter(r=>r.userId===user),cgpa=calculateCgpa(owned);
    return [user,{cgpa,summary:summarizeAcademic(owned),semesters:Object.fromEntries([...new Set(owned.map(r=>r.semesterLabel))].map(s=>[s,calculateGpa(owned.filter(r=>r.semesterLabel===s))])),
      targets:[neededAverage(cgpa,1,0),neededAverage(cgpa,3,1),neededAverage(cgpa,4,0.1),neededAverage(cgpa,2.123456789,3)]}];
  }));
  const boundary=calculateGpa(rows.filter(r=>r.semesterLabel==='Boundary'));
  assert.equal(neededAverage(boundary,1,0).status,'met-no-future');
  assert.equal(calculateGpa(rows.filter(r=>r.semesterLabel==='Rounding')).gpa,3.3334);
  assert.deepEqual(neededAverage(calculateGpa(rows.filter(r=>r.semesterLabel==='Owner')),3,1),{target:3,lowest:3.6364,highest:4,status:'already-secured',needed:0});
  const type=process.env.DATABASE_URL?(await db.get("SELECT data_type AS type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='courses' AND column_name='credit_hours'")).type:(await db.all('PRAGMA table_info(courses)')).find(r=>r.name==='credit_hours').type;
  return plain({rows,academics,type,ledger:await db.all('SELECT * FROM schema_migrations ORDER BY id')});
}
