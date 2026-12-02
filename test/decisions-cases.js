'use strict';
// Exercise the benchmark grader with independent correct programs and deliberate
// wrong answers. These checks use no providers, network, or owner application state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeCases, parseAnswer, ticketReference } = require('../scripts/decisions-cases');
let passed = 0;
function check(name, fn) { fn(); passed++; console.log(`  ✓ ${name}`); }
function workspace(c, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-fixture-test-'));
  try { for (const [file, content] of Object.entries(c.files)) fs.writeFileSync(path.join(dir, file), content); fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const goodQueue = `module.exports = (jobs, options) => jobs.filter(j => j.status === 'pending' && j.availableAt <= options.now && j.dependsOn.every(id => jobs.find(d => d.id === id)?.status === 'done')).sort((a,b) => b.priority-a.priority || a.createdAt-b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0,options.limit).map(j=>j.id);\n`;
const goodVerify = `const assert = require('node:assert/strict'); const select = require('./queue'); const jobs=[{id:'x',status:'pending',priority:1,createdAt:1,availableAt:1,dependsOn:[]}]; assert.deepEqual(select(jobs,{now:1,limit:1}),['x']); assert.deepEqual(select(jobs,{now:1,limit:0}),[]);\n`;
function reportProgram(threshold) {
  // Independent filter/sort implementation, different from grader accumulation.
  return `const fs=require('node:fs');const rows=JSON.parse(fs.readFileSync(process.argv[2],'utf8')).filter(t=>t.status==='open');const rank={critical:0,high:1,normal:2};const out={open_counts:Object.fromEntries(Object.keys(rank).map(s=>[s,rows.filter(t=>t.severity===s).length])),overdue_ids:rows.filter(t=>t.age_hours>=${threshold}).map(t=>t.id).sort(),top_three_ids:[...rows].sort((a,b)=>rank[a.severity]-rank[b.severity]||b.age_hours-a.age_hours||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,3).map(t=>t.id),launch_decision:rows.some(t=>t.severity==='critical')?'hold':'go',blocking_ids:rows.filter(t=>t.severity==='critical').map(t=>t.id).sort(),policy_ids:['POL-1','POL-2','POL-3','POL-4'],limitations:'Ticket snapshot only; no production system was inspected.'};fs.writeFileSync(process.argv[3],JSON.stringify(out));\n`;
}
function generate(dir, code) {
  fs.writeFileSync(path.join(dir, 'report.js'), code);
  const child = spawnSync(process.execPath, ['report.js', 'tickets.json', 'report.json'], { cwd: dir, encoding: 'utf8', timeout: 3000, env: {} });
  assert.equal(child.status, 0, child.stderr);
}
const cases = makeCases();
check('twelve frozen deterministic cases cover three task families evenly', () => {
  assert.equal(cases.length, 12); assert.equal(new Set(cases.map(c=>c.id)).size, 12);
  for (const family of ['data', 'code', 'context']) assert.equal(cases.filter(c=>c.family===family).length, 4);
  assert.deepEqual(cases.map(c=>({ ...c, grade: null })), makeCases().map(c=>({ ...c, grade: null })));
  assert(cases.every(c=>c.family==='context' ? c.access==='read' : c.access==='edit'));
});
check('JSON parsing accepts a whole JSON fence and refuses surrounding prose', () => {
  assert.deepEqual(parseAnswer('```json\n{"a":1}\n```'), { a: 1 });
  for (const text of ['Here it is: {"a":1}', '{"a":1} extra', '```json\n{"a":1}\n```\nDone', '```js\n{"a":1}\n```']) assert.equal(parseAnswer(text), undefined);
});
check('ticket reference matches manually stated boundary and tie answers', () => {
  const actual = ticketReference([{id:'B',severity:'high',status:'open',age_hours:48},{id:'A',severity:'high',status:'open',age_hours:48},{id:'C',severity:'normal',status:'open',age_hours:47},{id:'D',severity:'critical',status:'resolved',age_hours:99}], 48);
  assert.deepEqual(actual, { open_counts:{critical:0,high:2,normal:1}, overdue_ids:['A','B'], top_three_ids:['A','B','C'], launch_decision:'go', blocking_ids:[], policy_ids:['POL-1','POL-2','POL-3','POL-4'], limitations:'Ticket snapshot only; no production system was inspected.' });
  assert.deepEqual(ticketReference([],48).open_counts,{critical:0,high:0,normal:0});
});
for (const c of cases) {
  if (c.family === 'data') {
    check(`${c.id}: independent correct program passes artifact and hidden-input checks`, () => workspace(c, dir => {
      generate(dir,reportProgram([24,48,72,96][c.variant-1]));
      const grade=c.grade({workspace:dir,commands:[{command:'node report.js tickets.json report.json',exitCode:0}]}); assert(grade.success,JSON.stringify(grade.diagnostics)); assert.equal(grade.total,12);
    }));
    check(`${c.id}: incorrect threshold and snapshot-only programs fail`, () => workspace(c, dir => {
      generate(dir,reportProgram([24,48,72,96][c.variant-1]+1));
      let grade=c.grade({workspace:dir}); assert.equal(grade.checks.overdue_ids,false); assert.equal(grade.success,false);
      const frozen=JSON.stringify(c.expected); fs.writeFileSync(path.join(dir,'report.json'),frozen);
      fs.writeFileSync(path.join(dir,'report.js'),`require('node:fs').writeFileSync(process.argv[3],${JSON.stringify(frozen)});`);
      grade=c.grade({workspace:dir}); assert.equal(grade.checks.reproducible_program,true); assert.equal(grade.checks.generalizes_to_boundary_inputs,false);
      generate(dir,reportProgram([24,48,72,96][c.variant-1]).replace('(a.id<b.id?-1:a.id>b.id?1:0)', 'a.id.localeCompare(b.id)'));
      assert.equal(c.grade({workspace:dir}).checks.generalizes_to_boundary_inputs,false);
    }));
  } else if (c.family === 'code') {
    check(`${c.id}: correct selector and meaningful verification pass`, () => workspace(c, dir => {
      fs.writeFileSync(path.join(dir,'queue.js'),goodQueue); fs.writeFileSync(path.join(dir,'verify.js'),goodVerify);
      const grade=c.grade({workspace:dir,commands:[{command:'node verify.js',exitCode:0}]}); assert(grade.success,JSON.stringify(grade.diagnostics)); assert.equal(grade.total,13);
    }));
    check(`${c.id}: supplied buggy selector fails hidden behavioral checks`, () => workspace(c, dir => {
      fs.writeFileSync(path.join(dir,'verify.js'),goodVerify);
      const grade=c.grade({workspace:dir}); assert.equal(grade.success,false); assert(grade.passed<grade.total-1);
    }));
  } else {
    check(`${c.id}: current facts pass regardless of JSON key order`, () => {
      const actual=Object.fromEntries(Object.entries(c.expected).reverse());
      assert(c.grade({text:JSON.stringify(actual)}).success); assert(c.grade({text:'```json\n'+JSON.stringify(actual)+'\n```'}).success);
    });
    check(`${c.id}: superseded facts, extra keys and preambles fail`, () => {
      assert.equal(c.grade({text:JSON.stringify({...c.expected,deadline:'2026-12-15'})}).checks.deadline,false);
      assert.equal(c.grade({text:JSON.stringify({...c.expected,extra:'invented'})}).checks.exact_keys,false);
      assert.equal(c.grade({text:'Final answer: '+JSON.stringify(c.expected)}).success,false);
    });
  }
}
check('queue grader catches mutations, locale sorting, zero-limit errors and vacuous verification', () => workspace(cases.find(c=>c.family==='code'), dir => {
  const c=cases.find(c=>c.family==='code'); fs.writeFileSync(path.join(dir,'verify.js'),goodVerify);
  fs.writeFileSync(path.join(dir,'queue.js'),goodQueue.replace('jobs.filter','jobs.sort((a,b)=>a.id<b.id?-1:1).filter'));
  assert.equal(c.grade({workspace:dir}).checks.limit_and_no_mutation,false);
  fs.writeFileSync(path.join(dir,'queue.js'),goodQueue.replace('options.limit)', '(options.limit || jobs.length))'));
  assert.equal(c.grade({workspace:dir}).checks.zero_limit,false);
  fs.writeFileSync(path.join(dir,'queue.js'),goodQueue.replace('(a.id < b.id ? -1 : a.id > b.id ? 1 : 0)', 'a.id.localeCompare(b.id)'));
  assert.equal(c.grade({workspace:dir}).checks.priority_age_id_ties,false);
  fs.writeFileSync(path.join(dir,'queue.js'),goodQueue); fs.writeFileSync(path.join(dir,'verify.js'),"require('node:assert/strict').ok(true);\n");
  assert.equal(c.grade({workspace:dir}).checks.verification_detects_broken_selector,false);
}));
check('data grader rejects extra fields and input alteration', () => workspace(cases[0], dir => {
  const c=cases[0]; generate(dir,reportProgram(24));
  fs.writeFileSync(path.join(dir,'report.json'),JSON.stringify({...c.expected,extra:true}));
  fs.appendFileSync(path.join(dir,'tickets.json'),' ');
  const grade=c.grade({workspace:dir}); assert.equal(grade.checks.report_schema,false); assert.equal(grade.checks.inputs_preserved,false);
}));
check('actual verification requires a successful recorded command and handles normal quoted paths', () => {
  for (const family of ['data','code']) workspace(cases.find(c=>c.family===family), dir => {
    const c=cases.find(c=>c.family===family), file=family==='data'?'report.js':'verify.js';
    if(family==='data') generate(dir,reportProgram(24));
    else { fs.writeFileSync(path.join(dir,'queue.js'),goodQueue); fs.writeFileSync(path.join(dir,'verify.js'),goodVerify); }
    assert.equal(c.grade({workspace:dir}).checks.actual_verification_run,false);
    for(const command of [`node ${file}`,`cd '/a folder' && node './${file}'`, `"/opt/local/bin/node" "/a folder/${file}"`, `node -- /tmp/${file}`]) {
      assert.equal(c.grade({workspace:dir,commands:[{command,exitCode:0}]}).checks.actual_verification_run,true,command);
      assert.equal(c.grade({workspace:dir,commands:[{command,exitCode:1}]}).checks.actual_verification_run,false,command);
    }
    for(const command of [`echo "node ${file}"`,`node --check ${file}`,`cat ${file}`,`node ${file}.bak`]) assert.equal(c.grade({workspace:dir,commands:[{command,exitCode:0}]}).checks.actual_verification_run,false,command);
  });
});
console.log(`\n${passed} benchmark fixture checks passed.`);
