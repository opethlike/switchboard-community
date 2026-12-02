'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { makeCases } = require('../scripts/decisions-cases');
const { normalizeCommand, replay } = require('../scripts/regrade-decisions-suite');
const sha = (content) => crypto.createHash('sha256').update(content).digest('hex');
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
let passed = 0;
function check(name, fn) { fn(); passed++; console.log(`  ✓ ${name}`); }
const c = makeCases().find((item) => item.id === 'code-1');
const program = `module.exports=(jobs,o)=>jobs.filter(j=>j.status==='pending'&&j.availableAt<=o.now&&j.dependsOn.every(id=>jobs.find(d=>d.id===id)?.status==='done')).sort((a,b)=>b.priority-a.priority||a.createdAt-b.createdAt||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,o.limit).map(j=>j.id);\n`;
const verify = `const assert=require('node:assert/strict'),select=require('./queue');const jobs=[{id:'a',status:'pending',priority:1,createdAt:1,availableAt:1,dependsOn:[]}];assert.deepEqual(select(jobs,{now:1,limit:1}),['a']);assert.deepEqual(select(jobs,{now:1,limit:0}),[]);\n`;
const artifacts = { ...c.files, 'queue.js': program, 'verify.js': verify };
function grade(commands) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-regrade-test-'));
  try { for (const [file, content] of Object.entries(artifacts)) fs.writeFileSync(path.join(dir, file), content); return c.grade({ workspace: dir, commands }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function summary(commands) {
  const g = grade(commands);
  return { manifestHash: 'test-manifest', requested: 1, off: { attempts: 1, successes: 0 }, on: { attempts: 0 }, families: {}, results: [{
    caseId: c.id, family: c.family, enabled: false, status: 'done', controlPassed: true, ms: 1000, totalTokens: 200,
    grade: g, success: g.success, output: 'Verified.', commands, artifacts: { ...artifacts },
  }] };
}
check('known shell wrappers are decoded, including compound quoted command strings', () => {
  for (const shell of ['/bin/sh','/bin/bash','/bin/zsh']) for (const flag of ['-c','-lc']) {
    for (const text of ['node verify.js', "cd '/a folder' && node './verify.js'", 'node "/a folder/verify.js"', "printf '%s' 'quoted'; node verify.js"]) assert.equal(normalizeCommand(`${shell} ${flag} ${quote(text)}`),text);
  }
  assert.equal(normalizeCommand('/bin/zsh -lc "cd \\\"/a folder\\\" && node ./verify.js"'), 'cd \\"/a folder\\" && node ./verify.js'.replaceAll('\\"','"'));
});
check('normalization never expands variables, substitutions or unfamiliar wrappers', () => {
  const payload = 'echo "$HOME" "$(touch /tmp/never-run-this)" `id`; node verify.js';
  assert.equal(normalizeCommand(`/bin/sh -lc ${quote(payload)}`),payload);
  for (const text of ['node verify.js', 'echo "node verify.js"', '/usr/local/bin/custom -lc "node verify.js"', '/bin/zsh -ic "node verify.js"', '/bin/zsh -lc "node verify.js" extra', '/bin/zsh -lc node', '/bin/zsh -lc "unterminated']) assert.equal(normalizeCommand(text),text);
});
check('replay corrects only execution evidence and preserves raw commands and original grades', () => {
  const commands=[{command:"/bin/zsh -lc 'node ./verify.js'",exitCode:0,output:'checks passed'}], input=summary(commands), before=JSON.stringify(input);
  assert.equal(input.results[0].grade.checks.actual_verification_run,false);
  const result=replay(input,{sourceRevision:'test-revision',sourceHashes:{frozen:'abc'}});
  assert.equal(result.validCorrection,true); assert.equal(result.changes.length,1); assert.equal(result.off.successes,1);
  assert.deepEqual(result.results[0].commands,commands); assert.deepEqual(result.results[0].originalGrade,input.results[0].grade);
  assert.equal(result.results[0].normalizedCommands[0].command,'node ./verify.js'); assert.equal(result.results[0].independent.success,true);
  assert.equal(JSON.stringify(input),before); assert.equal(result.originalSourceHashes.frozen,'abc');
});
check('echoed invocations, syntax checks and unsuccessful commands receive no execution credit', () => {
  for (const [inner,exitCode] of [['echo "node verify.js"',0],['node --check verify.js',0],['node verify.js',1]]) {
    const input=summary([{command:'/bin/zsh -lc '+quote(inner),exitCode,output:''}]);
    const result=replay(input,{});
    assert.equal(result.validCorrection,true); assert.equal(result.off.successes,0); assert.equal(result.results[0].grade.checks.actual_verification_run,false);
  }
});
check('unexpected independent-check changes reject aggregate correction and expose diagnostic causes', () => {
  const input=summary([{command:"/bin/zsh -lc 'node verify.js'",exitCode:0}]);
  input.results[0].artifacts['queue.js']='module.exports=()=>[];\n';
  const result=replay(input,{});
  assert.equal(result.validCorrection,false); assert.equal(result.off,null); assert.equal(result.families,null);
  assert(result.invariantViolations[0].changedChecks.some((check)=>check.name==='time_boundary'));
});
check('unsafe retained artifact paths are rejected', () => {
  const input=summary([]); input.results[0].artifacts['../outside.txt']='must not be written';
  assert.throws(()=>replay(input,{}),/Unsafe retained artifact/);
});
check('CLI validates frozen-source provenance, refuses overwrite and retains original evidence', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'switchboard-regrade-cli-'));
  try {
    const input=summary([{command:"/bin/zsh -lc 'node verify.js'",exitCode:0}]);
    const manifest={sourceRevision:'test-revision',sourceHashes:{'scripts/decisions-cases.js':sha(fs.readFileSync(path.join(__dirname,'../scripts/decisions-cases.js')))}};
    input.manifestHash=sha(JSON.stringify(manifest));
    const inputText=JSON.stringify(input), inputPath=path.join(dir,'summary.json'), out=path.join(dir,'corrected.json');
    fs.writeFileSync(inputPath,inputText); fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
    const run=()=>spawnSync(process.execPath,[path.join(__dirname,'../scripts/regrade-decisions-suite.js'),'--input',inputPath,'--out',out],{encoding:'utf8',timeout:10000,env:{}});
    const first=run(); assert.equal(first.status,0,first.stderr); assert.equal(JSON.parse(fs.readFileSync(out)).validCorrection,true);
    assert.equal(fs.readFileSync(inputPath,'utf8'),inputText);
    const second=run(); assert.equal(second.status,1); assert.match(second.stderr,/already exists/);
    fs.unlinkSync(out); manifest.sourceHashes['scripts/decisions-cases.js']='changed'; input.manifestHash=sha(JSON.stringify(manifest));
    fs.writeFileSync(inputPath,JSON.stringify(input));fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
    const mismatch=run(); assert.equal(mismatch.status,1); assert.match(mismatch.stderr,/frozen fixture source changed/); assert.equal(fs.existsSync(out),false);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
console.log(`\n${passed} measurement replay checks passed.`);
