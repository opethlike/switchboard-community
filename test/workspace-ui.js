'use strict';
// Pure presentation checks: no server, browser, provider, credentials or state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const W = require('../web/workspace');
let count = 0;
function test(name, check) { check(); count++; console.log('ok - ' + name); }
const run = (fields = {}) => ({ id: 'r1', threadId: 'p1', createdAt: 100, status: 'working', taskIds: ['t1'], ...fields });
const task = (fields = {}) => ({ id: 't1', runId: 'r1', threadId: 'p1', role: 'worker', status: 'queued', createdAt: 110, ...fields });
const project = (fields = {}) => ({ id: 'p1', title: 'First project', updatedAt: 100, ...fields });
const plain = (value) => JSON.parse(JSON.stringify(value));

test('browser and CommonJS exports have the same API', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/workspace.js'), 'utf8'), context);
  assert.deepEqual(Object.keys(context.Workspace), Object.keys(W));
  assert.deepEqual(plain(context.Workspace.projectStatus(null, [], [])), plain(W.projectStatus(null, [], [])));
  assert(Object.isFrozen(W));
});
test('empty project says no work is running', () => {
  const s = W.projectStatus(project(), [], []);
  assert.equal(s.label, 'Ready to start'); assert.equal(s.action, 'none'); assert.equal(s.activeCount, 0); assert.equal(s.runId, null);
});
test('global runs and tasks do not leak across projects', () => {
  const s = W.projectStatus(project(), [run({threadId:'other'})], [task({threadId:'other',status:'running'})]);
  assert.equal(s.label, 'Ready to start'); assert.equal(s.lastActivity, 100);
});
test('taskIds constrain each run and mismatched run ownership is rejected', () => {
  const s = W.runSummary(run(), [task({status:'running'}), task({id:'not-listed', status:'running'}), task({runId:'other', status:'running'})]);
  assert.equal(s.activeCount, 1); assert.equal(s.counts.total, 1);
});
test('legacy runId membership works without taskIds', () => {
  assert.equal(W.runSummary(run({taskIds:undefined}), [task()]).counts.total, 1);
});
test('planning, synthesis and work have distinct running labels', () => {
  for (const [status,label] of [['planning','Planning'],['synthesizing','Writing the summary'],['working','Working']]) {
    const s = W.runSummary(run({status}), [task({status:'running'})]);
    assert.equal(s.label, label); assert(s.automatic); assert(!s.requiresAction);
  }
});
test('capacity waits are automatic and name the cause', () => {
  const s = W.runSummary(run(), [task({waiting:'a free slot'})]);
  assert.equal(s.label,'Waiting for capacity'); assert(s.automatic);
});
test('folder waits explain safe write sequencing', () => {
  const s = W.runSummary(run(), [task({waiting:'other work in this folder'})]);
  assert.equal(s.label,'Waiting for the working folder'); assert(s.automatic);
});
test('an editor reservation is waiting rather than an agent already executing', () => {
  const s = W.runSummary(run(), [task({status:'running',waiting:'another editing agent in this folder'})]);
  assert.equal(s.activeCount,0); assert.equal(s.label,'Waiting for the working folder');
  assert(s.automatic); assert(!s.requiresAction); assert.doesNotMatch(s.detail,/1 agent is running/);
});
test('mixed execution and editor waiting counts only agents that actually started', () => {
  const r = run({taskIds:['t1','t2']});
  const s = W.projectStatus(project(), [r], [task({status:'running'}),task({id:'t2',status:'running',waiting:'another editing agent in this folder'})]);
  assert.equal(s.activeCount,1); assert.equal(s.label,'Working'); assert.match(s.detail,/1 agent is running/);
});
test('explicit queue waits need not have worker tasks yet', () => {
  const s = W.runSummary(run({intent:'queue', after:['r0'], taskIds:[]}), []);
  assert.equal(s.label,'Queued after earlier work'); assert(s.automatic);
});
test('automatic after-run waits can come from lead inference', () => {
  assert.equal(W.runSummary(run({after:['r0']}), [task()]).label,'Queued after earlier work');
});
test('dependency wait has automatic continuation', () => {
  const s = W.runSummary(run(), [task({dependsOn:['before']})]);
  assert.equal(s.label,'Waiting for another step'); assert(s.automatic);
});
test('current approval requires a waiting run and matches current scope', () => {
  const r = run({status:'waiting', approval:{want:'full',have:'edit'}});
  assert(W.approvalState(r,{want:'full',have:'edit'}).actionable);
  assert.equal(W.runSummary(r,[]).action,'review-approval');
  assert(!W.approvalState(r,{want:'edit',have:'read'}).actionable);
});
test('old approval cannot reactivate after terminal run states', () => {
  for (const status of ['done','failed','cancelled','skipped']) {
    assert(!W.approvalState(run({status, approval:{want:'full'}}), {want:'full'}).actionable);
  }
});
test('superseded, cancelled, missing and already-decided approvals have terminal labels', () => {
  assert.match(W.approvalState(run({replaced:true}),{}).label,/Superseded/);
  assert.match(W.approvalState(null,{}).label,/no longer/);
  assert.match(W.approvalState(run(),{choice:'allow'}).label,/allowed/);
  assert.match(W.approvalState(run(),{choice:'limited'}).label,/without/);
  assert.match(W.approvalState(run(),{choice:'cancel'}).label,/cancelled/);
  assert(!W.approvalState(run({status:'waiting'}),{}).actionable);
});
test('approval identities reject an older prompt with identical scope', () => {
  assert(!W.approvalState(run({status:'waiting',approval:{id:'new',want:'full'}}),{id:'old',want:'full'}).actionable);
});
test('explicit expiry on a message or current approval cannot reactivate', () => {
  const r = run({status:'waiting',approval:{id:'new',want:'full',have:'edit'}});
  assert(W.approvalState(r,{id:'new',want:'full',have:'edit'}).actionable);
  for (const a of [{expired:true,want:'full',have:'edit'}, {expired:true,id:'new'}, {expired:true,choice:'allow'}]) {
    assert(!W.approvalState(r,a).actionable);
    assert.match(W.approvalState(r,a).label,/expired/);
  }
  r.approval.expired = true;
  assert(!W.approvalState(r).actionable);
  assert(!W.approvalState(r,{id:'new'}).actionable);
  assert.notEqual(W.runSummary(r,[]).action,'review-approval');
});
test('handoff makes supervision explicit even when other workers run', () => {
  const r = run({taskIds:['t1','t2']});
  const s = W.runSummary(r,[task({status:'handoff'}),task({id:'t2',status:'running'})]);
  assert.equal(s.label,'Working · handoff needed'); assert.equal(s.action,'handoff'); assert.equal(s.taskId,'t1'); assert(s.requiresAction);
});
test('finished work never asserts goal completion or verification', () => {
  const s = W.runSummary(run({status:'done'}),[task({status:'done'})]);
  assert.equal(s.label,'Steps finished'); assert.equal(s.action,'review-result');
  assert.match(s.detail,/Read the result/); assert(!/verified successfully|goal completed|published successfully/i.test(s.detail));
});
test('reply-only completed run is not a completed project', () => {
  const s = W.runSummary(run({status:'done'}),[task({role:'lead',status:'done'})]);
  assert.equal(s.label,'Reply ready'); assert.equal(s.counts.total,0); assert.match(s.detail,/not proof/);
});
test('explicit summary failure preserves completed worker results without offering unsupported retry', () => {
  const s = W.runSummary(run({status:'done',summaryFailed:true}),[task({status:'done'})]);
  assert.equal(s.label,'Results ready · summary failed'); assert.equal(s.tone,'attention');
  assert.equal(s.action,'view-run'); assert.equal(s.taskId,null); assert(s.requiresAction);
  assert.equal(s.counts.finished,1); assert.match(s.detail,/saved worker results/);
  assert.match(s.detail,/not proof/);
});
test('legacy summary failure requires final explicitly identified synthesis and finished work', () => {
  const r = run({status:'done',taskIds:['t1','s1','s2']});
  const worker = task({status:'done'});
  const synth = task({id:'s1',role:'lead',sys:'synth',status:'failed'});
  assert.equal(W.runSummary(r,[worker,synth]).label,'Results ready · summary failed');
  assert.notEqual(W.runSummary(r,[worker,{...synth,sys:'lead'}]).label,'Results ready · summary failed');
  assert.notEqual(W.runSummary(r,[synth]).label,'Results ready · summary failed');
  assert.notEqual(W.runSummary(r,[worker,synth,{...synth,id:'s2',status:'done'}]).label,'Results ready · summary failed');
  assert.notEqual(W.runSummary({...r,summaryFailed:false},[worker,synth]).label,'Results ready · summary failed');
});
test('summary failure does not override live, cancelled or replaced run status', () => {
  for (const fields of [{status:'working'},{status:'cancelled'},{status:'done',replaced:true}]) {
    assert.notEqual(W.runSummary(run({...fields,summaryFailed:true}),[task({status:'done'})]).label,'Results ready · summary failed');
  }
});
test('partial failure is not hidden by a terminal done state', () => {
  const s = W.runSummary(run({status:'done',taskIds:['t1','t2']}),[task({status:'done'}),task({id:'t2',status:'failed'})]);
  assert.equal(s.label,'Finished with issues'); assert.equal(s.counts.finished,1); assert.equal(s.counts.failed,1); assert(s.requiresAction);
});
test('skipped and cancelled steps remain distinguishable from successful steps', () => {
  const s = W.runSummary(run({status:'done',taskIds:['t1','t2']}),[task({status:'skipped'}),task({id:'t2',status:'cancelled'})]);
  assert.equal(s.counts.skipped,1); assert.equal(s.counts.cancelled,1); assert.equal(s.label,'Finished with issues');
});
test('connection failure directs recovery without echoing arbitrary error text', () => {
  const s = W.runSummary(run({status:'failed'}),[task({status:'failed',error:'API key sk-secret-example is missing'})]);
  assert.equal(s.action,'resolve-setup'); assert.equal(s.taskId,'t1'); assert(!JSON.stringify(s).includes('sk-secret-example'));
});
test('work still running remains visible alongside failed steps', () => {
  const s = W.runSummary(run({taskIds:['t1','t2']}),[task({status:'running'}),task({id:'t2',status:'failed'})]);
  assert.equal(s.label,'Working · some steps failed'); assert.equal(s.activeCount,1); assert(s.automatic);
});
test('multiple active runs prioritize actionable approval without hiding active count', () => {
  const runs=[run(),run({id:'r2',createdAt:200,status:'waiting',approval:{want:'full'},taskIds:[]})];
  const s=W.projectStatus(project(),runs,[task({status:'running'})]);
  assert.equal(s.label,'Needs your approval'); assert.equal(s.activeRuns,2); assert.equal(s.activeCount,1); assert.equal(s.runId,'r2'); assert.match(s.detail,/2 runs/);
});
test('an older failure does not displace a newer successful result', () => {
  const s=W.projectStatus(project(),[run({status:'failed'}),run({id:'r2',createdAt:200,status:'done',taskIds:[]})],[task({status:'failed'})]);
  assert.equal(s.runId,'r2'); assert.equal(s.label,'Reply ready');
});
test('open reminders require attention without implying work resumed', () => {
  const s=W.projectStatus(project({needs:[{text:'Confirm source',done:false}]}),[],[]);
  assert.equal(s.label,'Needs your attention'); assert.match(s.detail,/does not restart/);
});
test('completed reminders do not create false blockers', () => {
  assert.equal(W.projectStatus(project({needs:[{done:true}]}),[],[]).label,'Ready to start');
});
test('loss of hub connection makes all observations explicitly stale', () => {
  const s=W.projectStatus(project(),[run()],[task({status:'running'})],false);
  assert(s.stale); assert.equal(s.action,'none'); assert.match(s.detail,/may still be running/); assert(!s.automatic);
});
test('stopped and superseded runs never promise automatic resume', () => {
  for (const fields of [{status:'cancelled'},{replaced:true}]) {
    const s=W.runSummary(run(fields),[]); assert(!s.automatic); assert.notEqual(s.label,'Working');
  }
});
test('activity timestamps ignore invalid values and include task activity', () => {
  assert.equal(W.projectStatus(project({updatedAt:NaN}),[run({endedAt:Infinity})],[task({updatedAt:500})]).lastActivity,500);
});
test('archive does not pretend a running project was stopped', () => {
  const s=W.projectStatus(project({archived:true}),[run()],[task({status:'running'})]); assert.equal(s.label,'Working'); assert.equal(s.activeCount,1);
});
test('resource evidence never calls installed handoff an automated signed-in worker', () => {
  assert.match(W.connectionLabel({kind:'app',status:'ready'}),/Assisted handoff.*not verified/);
  assert.equal(W.resourceType({kind:'app',app:'muse-app'}),'Muse app · Assisted handoff');
  assert.equal(W.resourceType('muse'),'Muse Code · Automatic worker');
  assert.match(W.providerLabel('codex'),/Codex CLI/);
});
test('key and plugin evidence do not claim live service access', () => {
  assert.equal(W.connectionLabel({kind:'key',status:'ready'}),'Key stored · service unverified');
  assert.equal(W.connectionLabel({kind:'plugin',status:'ready'}),'Setup confirmed · service unverified');
  assert.match(W.connectionLabel({kind:'cli',status:'ready'}),/service unverified/);
});
test('disabled connection wins over a stale ready label', () => {
  assert.equal(W.connectionLabel({kind:'key',enabled:false,status:'ready'}),'Disabled');
});
test('live account verification is distinct from stored keys and failed checks', () => {
  const c = {kind:'key',service:'elevenlabs',status:'ready',verification:{status:'verified'}};
  assert.equal(W.connectionLabel(c),'Account access verified · ElevenLabs');
  assert.equal(W.connectionLabel({...c,verification:{status:'failed'}}),'Service test failed');
  assert.equal(W.connectionLabel({...c,verification:undefined}),'Key stored · service unverified');
  assert.equal(W.connectionLabel({...c,enabled:false}),'Disabled');
  assert.doesNotMatch(W.connectionLabel(c),/all permissions|audio generated|task completed/i);
});
test('unknown connection metadata is not echoed or treated as ready', () => {
  assert.equal(W.connectionLabel({status:'secret-value'}),'Setup not checked');
  assert.equal(W.providerLabel('<script>'),'Unknown provider');
});
test('outputs and saved reports sort ahead of scripts and intermediate data', () => {
  const files=[{path:'build.py',mtime:900},{path:'output/render.log',mtime:800},{path:'output/final.mp4',mtime:700},{path:'.switchboard/reports/result.md',mtime:600}];
  const result=W.deliverables(files);
  assert.deepEqual(result.map(f=>f.category),['report','deliverable','implementation','intermediate']);
  assert.equal(result.length,files.length); assert.deepEqual(files.map(f=>f.path),['build.py','output/render.log','output/final.mp4','.switchboard/reports/result.md']);
});
test('cache media and check screenshots are supporting artifacts', () => {
  for (const path of ['cache/narration.wav','short/output/check-0815.jpg','quarantine-abc/image.png','work/dry-run/output/video.mp4']) assert.equal(W.classifyFile({path}).category,'intermediate');
});
test('explicit saved report paths outrank normal file classification', () => {
  assert.equal(W.classifyFile({path:'output/result.txt'},['output/result.txt']).category,'report');
});
test('secret-bearing filenames are not promoted as deliverables even if marked as reports', () => {
  for (const path of ['credentials/file.pdf','.env','keys.json','token.json','client_secret.json']) assert.equal(W.classifyFile({path},[path]).category,'intermediate');
});
test('documents retain usability and implementation files remain available', () => {
  assert.equal(W.classifyFile({path:'PLAN.md'}).category,'document');
  assert.equal(W.classifyFile({path:'captions.srt'}).category,'document');
  assert.equal(W.classifyFile({path:'requirements.txt'}).category,'implementation');
  assert.equal(W.classifyFile({path:'folder',dir:true}).category,'implementation');
});
test('all project filter excludes archive, while archive view can restore it', () => {
  const threads=[project(),project({id:'p2',archived:true})];
  assert.deepEqual(W.filterProjects(threads,{filter:'all'}).map(p=>p.id),['p1']);
  assert.deepEqual(W.filterProjects(threads,{filter:'archived'}).map(p=>p.id),['p2']);
});
test('active and attention filters use runtime truth', () => {
  const threads=[project(),project({id:'p2',needs:[{done:false}]})];
  assert.deepEqual(W.filterProjects(threads,{filter:'active'},[run()],[task({status:'running'})]).map(p=>p.id),['p1']);
  assert.deepEqual(W.filterProjects(threads,{filter:'attention'},[run()],[task({status:'running'})]).map(p=>p.id),['p2']);
});
test('project search matches names and goals case-insensitively without mutation', () => {
  const threads=[project({goal:'Produce a VIDEO'}),project({id:'p2',title:'Second'})];
  const before=JSON.stringify(threads);
  assert.deepEqual(W.filterProjects(threads,{query:'video'}).map(p=>p.id),['p1']);
  assert.equal(JSON.stringify(threads),before);
});
test('helpers tolerate absent legacy fields and malformed array inputs', () => {
  for (const value of [null,undefined,{},'bad']) {
    assert.doesNotThrow(()=>W.projectStatus(null,value,value));
    assert.doesNotThrow(()=>W.runSummary(null,value));
    assert.deepEqual(W.deliverables(value),[]);
    assert.deepEqual(W.filterProjects(value),[]);
  }
});
console.log(`\n${count} workspace presentation checks passed`);
