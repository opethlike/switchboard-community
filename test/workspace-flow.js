'use strict';
// Isolated offline tests: no subscriptions, credentials, live hub or user files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-workspace-flow-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({port: 0, workspaceRoot: path.join(home, 'workspaces'), notify: {mac: false, ntfy: ''}}));
const config = require('../src/config');
const { startHub } = require('../src/server');
const { script } = require('./fake');
const { parsePlan } = require('../src/plan');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i=0;i<1000;i++) { if (fn()) return; await sleep(5); } throw new Error('Timed out'); }
const ended = r => ['done','failed','cancelled'].includes(r.status);
const worker = (title, extra = {}) => ({id: 'worker', title, prompt: title, kind: 'code', difficulty: 3, needs: 'none', ...extra});
let plans = [], workers = {};
script.handler = call => call.role === 'lead' ? {text: typeof plans[0] === 'string' ? plans.shift() : JSON.stringify(plans.shift() || {reply:'Answer', tasks:[]})} : call.role === 'worker' ? workers[call.title] || {text:'Finished responding'} : {text:'Summary'};
(async () => {
 const { server, orch } = await startHub(config.load(), {quiet:true});
 let n=0;
 const test = async (name, fn) => { await fn(); n++; console.log('ok - ' + name); };
 const send = (th, request, intent) => orch.sendMessage(th.id, request, {intent}).run;
 const last = th => orch.messages(th.id).at(-1);
 const active = async (title, th = orch.createThread({title})) => { plans.push({reply:'Working',tasks:[worker(title)]}); workers[title]={text:'Finished',delay:220}; const run=send(th,title,'auto'); await until(()=>script.log.some(c=>c.title===title)); return {th,run}; };
 try {
  await test('invalid intent is refused before persisting a message', () => {
   const th=orch.createThread({title:'Validation'}); assert.throws(()=>send(th,'test','surprise'),/intent/); assert.equal(orch.messages(th.id).length,0);
  });
  await test('archive is reversible shared metadata and preserves schedules and history', () => {
   const th=orch.createThread({title:'Archive'}); const schedule=orch.createSchedule({threadId:th.id,text:'Scheduled',repeat:'day',at:'09:00',enabled:false});
   orch.updateThread(th.id,{archived:true}); assert.equal(th.archived,true); assert.ok(orch.state.schedules[schedule.id]);
   assert.throws(()=>orch.updateThread(th.id,{archived:'yes'})); orch.updateThread(th.id,{archived:false}); assert.equal(th.archived,false);
  });
  await test('ask ignores every proposed mutation and does not interrupt work', async () => {
   const {th,run}=await active('Ask background'); const before={goal:th.goal,notes:th.notes,title:th.title,needs:JSON.stringify(th.needs),schedules:Object.keys(orch.state.schedules).length,connections:orch.cfg.connections.length};
   plans.push({reply:'Still working',tasks:[worker('Forbidden')],in_flight:'stop',goal:'Changed',notes:'Changed',title:'Changed',needs_user:['Changed'],remember:'Do not save this',schedule:{prompt:'Changed',every:'day'},connection_requests:[{name:'Changed',kind:'cli',command:'gh'}]});
   const question=send(th,'What is happening?','ask'); await until(()=>ended(question));
   assert.equal(question.intent,'ask'); assert.equal(last(th).answerOnly,true); assert.equal(last(th).text,'Still working');
   assert.equal(run.cancelled,undefined); assert.equal(question.taskIds.length,1); assert.equal(script.log.some(c=>c.title==='Forbidden'),false);
   assert.equal(th.goal,before.goal); assert.equal(th.notes,before.notes); assert.equal(th.title,before.title); assert.equal(JSON.stringify(th.needs),before.needs); assert.equal(Object.keys(orch.state.schedules).length,before.schedules); assert.equal(orch.cfg.connections.length,before.connections); assert.equal(config.loadProfile().includes('Do not save this'),false);
   await until(()=>ended(run));
  });
  await test('queue waits before planning and receives the completed prior answer', async () => {
   const {th,run}=await active('Queue background'); const leadCount=script.log.filter(c=>c.role==='lead').length;
   plans.push({reply:'Queued answer',tasks:[]}); const queued=send(th,'Next request','queue');
   assert.equal(queued.status,'waiting'); assert.equal(queued.taskIds.length,0); assert.deepEqual(queued.after,[run.id]);
   await sleep(25); assert.equal(script.log.filter(c=>c.role==='lead').length,leadCount);
   await until(()=>ended(queued)); assert.ok(ended(run)); assert.equal(last(th).text,'Queued answer'); assert.equal(orch.pendingPlans.size,0);
   const call=script.log.filter(c=>c.role==='lead').at(-1); assert.match(call.job.prompt,/Finished/);
  });
  await test('same-millisecond requests retain acceptance order without circular waits', async () => {
   const th=orch.createThread({title:'Simultaneous'});
   plans.push({reply:'First',in_flight:'after',tasks:[worker('Simultaneous first')]},{reply:'Second',tasks:[]});
   const first=send(th,'First','auto'); const second=send(th,'Second','queue'); second.createdAt=first.createdAt;
   assert.deepEqual(orch._earlier(first),[]); assert.deepEqual(orch._earlier(second).map(r=>r.id),[first.id]);
   await until(()=>ended(second)); assert.equal(first.status,'done');
  });
  await test('cancelled queued request never starts a planning call', async () => {
   const {th,run}=await active('Cancel queue background'); const queued=send(th,'Do not start','queue'); orch.cancelRun(queued.id);
   assert.equal(queued.status,'cancelled'); await until(()=>ended(run)); assert.equal(queued.taskIds.length,0); assert.equal(orch.pendingPlans.size,0);
  });
  await test('parallel intent does not allow inferred replacement and retains folder serialization', async () => {
   const th=orch.createThread({title:'Parallel',access:'edit'});
   plans.push({reply:'First',tasks:[worker('Parallel first',{needs:'files'})]}); workers['Parallel first']={text:'First done',delay:220};
   const first=send(th,'First','auto'); await until(()=>script.log.some(c=>c.title==='Parallel first'));
   plans.push({reply:'Second',in_flight:'stop',tasks:[worker('Parallel second',{needs:'files'})]}); const second=send(th,'Second','parallel');
   await until(()=>second.status==='working'); assert.equal(first.cancelled,undefined); assert.equal(script.log.some(c=>c.title==='Parallel second'),false);
   await until(()=>ended(second)); const a=script.log.find(c=>c.title==='Parallel first'),b=script.log.find(c=>c.title==='Parallel second'); assert.ok(b.at>=a.endedAt);
  });
  await test('replace cancels only prior work in the same project', async () => {
   const first=await active('Replace first'); const other=await active('Keep other');
   plans.push({reply:'Replacement',tasks:[],in_flight:'after'}); const replacement=send(first.th,'Replace now','replace');
   await until(()=>ended(replacement)); await until(()=>ended(first.run)); assert.equal(first.run.status,'cancelled'); assert.equal(other.run.cancelled,undefined); await until(()=>ended(other.run));
  });
  await test('replace disarms queued planners before cancelling their predecessors', async () => {
   const {th,run}=await active('Replace queued background'); const queued=send(th,'Obsolete queued request','queue');
   plans.push({reply:'New request',tasks:[]}); const replacement=send(th,'Replace the whole queue','replace');
   await until(()=>ended(replacement)); await until(()=>ended(run)); assert.equal(queued.status,'cancelled'); assert.equal(queued.taskIds.length,0);
  });
  await test('auto inferred replacement disarms queued planners before cancellation', async () => {
   const {th,run}=await active('Auto replace queued background'); const queued=send(th,'Obsolete inferred queue','queue');
   plans.push({reply:'New inferred request',in_flight:'stop',tasks:[]}); const replacement=send(th,'Replace inferred queue','auto');
   await until(()=>ended(replacement)); await until(()=>ended(run)); assert.equal(queued.status,'cancelled'); assert.equal(queued.taskIds.length,0);
  });
  await test('retry uses exact chosen model and never silently falls back', async () => {
   const th=orch.createThread({title:'Exact model'}); plans.push({reply:'Work',tasks:[worker('Exact retry')]}); const run=send(th,'Work','auto'); await until(()=>ended(run));
   const task=orch._workers(run)[0]; workers['Exact retry']={error:'Model not available',errorKind:'model'};
   const before=script.log.filter(c=>c.title==='Exact retry').length;
   orch.retryTask(task.id,{provider:'codex',model:'codex-exact-custom',effort:'high'}); await until(()=>ended(run));
   const calls=script.log.filter(c=>c.title==='Exact retry').slice(before); assert.equal(calls.length,1); assert.equal(calls[0].provider,'codex'); assert.equal(calls[0].job.model,'codex-exact-custom'); assert.equal(task.status,'failed');
  });
  await test('expired approval cannot grant access and terminal message is marked expired', async () => {
   const th=orch.createThread({title:'Approval',access:'read'}); plans.push({reply:'Needs access',tasks:[worker('Write',{needs:'files'})]}); const run=send(th,'Write','auto'); await until(()=>run.status==='waiting');
   assert.ok(run.approval.id); assert.equal(orch.messages(th.id).find(m=>m.kind==='approval').approval.id,run.approval.id); assert.equal(orch.approve(run.id,'allow','stale-approval'),null); assert.equal(th.access,'read');
   orch.cancelRun(run.id); assert.equal(orch.approve(run.id,'allow'),null); assert.equal(th.access,'read'); assert.equal(run.approval.expired,true); assert.equal(orch.messages(th.id).find(m=>m.kind==='approval').approval.expired,true);
  });
  await test('malformed protocol output fails cleanly after one correction attempt', async () => {
   const raw='Here is the plan: {"reply":BROKEN,"tasks":oops}'; assert.equal(parsePlan(raw).invalid,true); assert.equal(parsePlan(raw).reply,'');
   const th=orch.createThread({title:'Malformed'}); plans.push(raw,raw); const run=send(th,'Malformed','auto'); await until(()=>ended(run));
   assert.equal(run.status,'failed'); assert.equal(run.taskIds.length,2); assert.equal(last(th).failureKind,'invalid-plan'); assert.doesNotMatch(last(th).text,/BROKEN/); assert.match(last(th).text,/No worker tasks/);
  });
  await test('auto and selected lead synthesis failures preserve results with explicit warning and retry clears it', async () => {
   const handler=script.handler;
   try {
    for (const lead of [{provider:'auto',model:''},{provider:'codex',model:'codex-mid'}]) {
     script.handler=call=>call.role==='synth'?{error:'Summary unavailable',errorKind:'other'}:handler(call);
     const th=orch.createThread({title:'Summary failure',lead}); plans.push({reply:'Working',synthesize:true,tasks:[worker('Summary worker')]});
     const run=send(th,'Summarize work','auto'); await until(()=>ended(run));
     assert.equal(run.status,'done'); assert.equal(run.summaryFailed,true); assert.equal(last(th).summaryFailed,true); assert.match(last(th).text,/could not write the final answer/); assert.match(last(th).text,/Finished responding/);
     const task=orch._workers(run)[0]; assert.equal(task.status,'done'); script.handler=handler;
     orch.retryTask(task.id,{}); assert.equal(run.summaryFailed,undefined); await until(()=>ended(run));
     assert.equal(run.status,'done'); assert.equal(run.summaryFailed,undefined); assert.equal(last(th).summaryFailed,undefined);
    }
   } finally {script.handler=handler;}
  });
  await test('HTTP messages retain intent and project archive validation', async () => {
   const th=orch.createThread({title:'HTTP'}); const base='http://127.0.0.1:'+server.address().port;
   const request=(method,url,body)=>fetch(base+url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   plans.push({reply:'HTTP answer',tasks:[]}); const r=await request('POST',`/api/threads/${th.id}/messages`,{text:'Question',intent:'ask'}); assert.equal(r.status,200); const {run}=await r.json(); assert.equal(run.intent,'ask'); await until(()=>ended(orch.state.runs[run.id]));
   assert.equal((await request('PATCH',`/api/threads/${th.id}`,{archived:true})).status,200); assert.equal(th.archived,true);
   assert.equal((await request('POST',`/api/threads/${th.id}/messages`,{text:'Question',intent:'bad'})).status,400);
  });
  console.log(`\n${n} workspace flow checks passed`);
 } finally { server.close(); orch.stopped=true; orch.flush(); fs.rmSync(home,{recursive:true,force:true}); setTimeout(()=>process.exit(process.exitCode||0),20); }
})().catch(e=>{console.error(e);process.exit(1);});
