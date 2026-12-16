const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '../app', name), 'utf8');
const db = JSON.parse(read('doctrine_sources.json'));
const ctx = vm.createContext({window:{addEventListener(){}}, document:{getElementById:()=>({checked:true})},db,assert,console});
for(const file of ['bible.js','app.js','references.js'])vm.runInContext(read(file),ctx,{filename:file});
vm.runInContext(`
assert.equal(SermonBible.bookCount,66);
const r=SermonBible.parseReference('고전 1:1-9');
assert.equal(r.endVerse,9);
assert.equal(SermonBible.parseReference('엡 5:21-6:4').endChapter,6);
assert.throws(()=>SermonBible.parseReference('고전 1:9-1'));
const profile=analyzeSpeakerProfile('참석자 1\\n짧은 대답입니다.\\n참석자 2\\n'+'설교를 이어갑니다. '.repeat(12));
assert.match(profile.primarySpeaker,/2/);
assert.equal(db.documents.length,22);
assert.equal(db.chunks.length,1347);
for(const c of db.chunks){
  c.document=db.documents.find(d=>d.id===c.document_id);
  assert(c.document && c.page>0 && c.page<=c.document.pages && c.text.length);
}
DOCTRINE_DB=db;
ACTIVE_DOCTRINE=selectDoctrine('구원 믿음 은혜 칭의',4,2200);
assert(ACTIVE_DOCTRINE.length);
const src=ACTIVE_DOCTRINE[0];
const ev=[{id:'E001',criterion:'gospel',role:'PREACHER_ASSERTION'}];
const raw={criteria:{gospel:{issue_type:'explicit_error',evidence_ids:['E001']}},doctrine_references:[
  {source_id:src.id,quote:'실제 자료에 존재하지 않는 테스트용 교리 진술입니다.',evidence_ids:['E001'],relation:'contradiction'}
]};
assert.equal(validateDoctrineReferences(raw,ev).length,0);
assert.equal(raw.criteria.gospel.status,'INSUFFICIENT_EVIDENCE');
Object.assign(raw.doctrine_references[0],{quote:src.text.slice(0,70),relation:'needs_review'});
assert.equal(validateDoctrineReferences(raw,ev).length,1);
ev[0].role='OTHER_PARTICIPANT';
assert.equal(validateDoctrineReferences(raw,ev).length,0);
console.log('PASS: Bible, speaker, corpus, citation and participant guards');
`,ctx);
