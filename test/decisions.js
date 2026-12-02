'use strict';
// Offline checks at the HTTP and orchestration boundaries. No real API/key/CLI.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-decisions-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
const decisions = require('../src/decisions');
const config = require('../src/config');
const { Orchestrator } = require('../src/orchestrator');
const { script } = require('./fake');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 1000; i++) { if (fn()) return; await wait(5); }
  throw new Error('Timed out waiting for an offline decision flow.');
}
const completed = (r) => ['done', 'cancelled', 'failed'].includes(r.status);
const http = (body, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(body) });
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 }, output_tokens: 0 };
const replies = (questions, overrides = {}) => questions.map((q) => ({ name: q.name, type: q.type, ...(q.type === 'predicate' ? { probability: 1 } : q.type === 'score' ? { score: 1, confidence: 1 } : { choice: q.choices[0].value, confidence: 1 }), ...overrides[q.name] }));
const plan = (extra = {}) => ({ title: 'Decision test', reply: 'Working.', success_criteria: ['Return COMPLETE with verification evidence.'], tasks: [{ id: 't1', title: 'Deliverable', kind: 'writing', difficulty: 3, needs: 'none', prompt: 'Return COMPLETE with verification evidence.', done_when: ['Return COMPLETE.'] }], synthesize: false, ...extra });
let orch, cfg, calls;
const mock = (handler) => {
  calls = [];
  orch.decisionFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body, options });
    const overrides = handler ? await handler(body, options) : {};
    return http({ answers: replies(body.questions, overrides), usage });
  };
};
const fresh = (override = {}) => orch.createThread({ title: 'Synthetic project', notes: 'Synthetic test context.', ...override });
const ask = (th, opts) => orch.sendMessage(th.id, 'Produce the requested complete deliverable.', opts).run;

test('cache reads and writes are included once and pricing is explicitly estimated', () => {
  const u = decisions.normalizeUsage(usage);
  assert.equal(u.input, 100); assert.equal(u.cached, 20); assert.equal(u.cacheWrite, 10); assert.equal(u.output, 0);
  assert.equal(u.estimatedCost, (70 * .1 + 20 * .01 + 10 * .125) / 1e6);
  assert.equal(decisions.normalizeUsage({ input_tokens: -1, output_tokens: 0 }), null);
  assert.equal(decisions.normalizeUsage({ ...usage, input_tokens: 5 }), null);
});
test('verification survives later unrelated activity and file deletions retain their meaning', () => {
  const events = [
    { t: 'tool-result', command: 'node verify.js', exitCode: 0, detail: '12 checks passed' },
    ...Array.from({ length: 12 }, (_, i) => ({ t: 'tool-result', command: 'ls', exitCode: 0, detail: `file-${i}.js` })),
    { t: 'tool-error', callId: 'git', command: 'git status', exitCode: 128, detail: 'not a repository' },
    { t: 'tool-result', callId: 'git', command: 'git status', exitCode: 128, detail: 'not a repository' },
    { t: 'file', path: '.verify-report.py', kind: 'delete' },
    { t: 'tool-result', command: 'ls', exitCode: 0, detail: 'report.js report.json' },
  ];
  const out = decisions.completionEvidence(events);
  assert.ok(out.events.some((e) => e.command === 'node verify.js' && e.exitCode === 0 && e.detail === '12 checks passed'));
  assert.equal(out.events.filter((e) => e.command === 'git status').length, 1);
  assert.ok(out.events.some((e) => e.path === '.verify-report.py' && e.kind === 'delete'));
  assert.ok(out.omitted > 0); assert.ok(out.events.length <= 6);
});
test('later failed verification is retained alongside the earlier passing check', () => {
  const out = decisions.completionEvidence([
    { t: 'tool-result', command: 'node verify.js', exitCode: 0, detail: '12 checks passed' },
    { t: 'tool-result', command: 'node verify.js', exitCode: 1, detail: 'one assertion failed' },
    ...Array.from({ length: 10 }, () => ({ t: 'file', kind: 'update', path: 'notes.md' })),
  ]);
  assert.deepEqual(out.events.filter((e) => e.command === 'node verify.js').map((e) => e.exitCode), [0, 1]);
});
test('bounded evidence retains output ends and discloses shortening and omissions', () => {
  const events = Array.from({ length: 20 }, (_, i) => ({ t: 'tool-result', command: 'node verify.js', exitCode: i % 2, detail: 'START\n' + '"\\🙂'.repeat(1000) + '\nEND: checks failed', ts: i }));
  const out = decisions.completionEvidence(events, 3000);
  assert.ok(JSON.stringify(out).length <= 3000);
  assert.equal(out.events.length, 6); assert.equal(out.omitted, 14); assert.equal(out.shortened, true);
  assert.ok(out.events.every((e) => e.shortened && e.detail.startsWith('START') && e.detail.endsWith('checks failed')));
  assert.equal(decisions.completionEvidence([{ t: 'tool-result', detail: 'Already clipped', shortened: true }]).shortened, true);
  assert.equal(decisions.completionEvidence([{ t: 'tool-result', command: 'Clipped command', metadataShortened: true }]).shortened, true);
});
test('worker prose and tool starts cannot become evidence of completed verification', () => {
  assert.deepEqual(decisions.completionEvidence([{ t: 'text', text: 'All tests passed' }, { t: 'tool', name: 'shell', detail: 'node verify.js' }]), { events: [], omitted: 0, shortened: false });
  const e = decisions.completionEvidence([{ t: 'tool-result', detail: 'unattributed result' }]).events[0];
  assert.equal(e.exitCode, undefined); assert.equal(e.command, undefined);
});
test('later file activity cannot displace successful verification output', () => {
  for (const detail of ['All 12 verification cases passed', 'PASS snapshot']) {
    const events = [
      { t: 'tool-result', command: 'node verify.js', exitCode: 0, detail },
      { t: 'tool-result', command: 'ls', exitCode: 0, detail: 'report.json' },
      { t: 'file', kind: 'delete', path: '.verify-report.py' },
      { t: 'tool-result', command: 'ls', exitCode: 0, detail: 'summary.csv' },
    ];
    const evidence = decisions.completionEvidence(events);
    assert.ok(evidence.events.some((e) => e.exitCode === 0 && e.detail === detail));
    assert.ok(evidence.events.some((e) => e.kind === 'delete' && e.path === '.verify-report.py'));
  }
});
test('answer validation rejects unexpected values and treats refusal or missing answers as uncertain', () => {
  const q = [decisions.predicate('p', 'Test'), decisions.choice('c', 'Test', [['yes', 'Yes'], ['no', 'No']])];
  assert.equal(decisions.parseAnswers([{ name: 'p', type: 'refusal' }], q).p, null);
  assert.equal(decisions.parseAnswers([], q).c, null);
  for (const a of [{ name: 'unknown', type: 'predicate', probability: 1 }, { name: 'p', type: 'predicate', probability: 2 }, { name: 'p', type: 'choice', choice: 'yes', confidence: 1 }, { name: 'c', type: 'choice', choice: 'invented', confidence: 1 }]) assert.throws(() => decisions.parseAnswers([a], q));
  assert.throws(() => decisions.parseAnswers([{ name: 'p', type: 'predicate', probability: 1 }, { name: 'p', type: 'predicate', probability: 1 }], q));
});
test('one eligible correction target still produces an API-valid choice set', () => {
  const question = decisions.completionQuestions(['Complete the task'], [{ id: 'only_task', title: 'Only deliverable' }]).find((q) => q.name === 'repair_target');
  assert.equal(question.choices.length, 2); assert.equal(question.choices[1].value, 'no_correction');
  assert.throws(() => decisions.choice('invalid', 'Choose', [['single', 'Only choice']]));
});
test('HTTP requests use the fixed endpoint, reject redirects, and never echo error bodies', async () => {
  let got;
  const fetcher = async (url, options) => { got = { url, options }; return http({ answers: [{ name: 'p', type: 'predicate', probability: .8 }], usage }); };
  const result = await decisions.request({ key: 'synthetic-secret', input: 'synthetic evidence', questions: [decisions.predicate('p', 'Test')] }, fetcher);
  assert.equal(result.answers.p.probability, .8); assert.equal(got.url, 'https://api.openai.com/v1/decisions'); assert.equal(got.options.redirect, 'error');
  await assert.rejects(decisions.request({ key: 'synthetic-secret', input: '', questions: [decisions.predicate('p', 'Test')] }, async () => http({ error: 'synthetic-secret' }, 401)), /HTTP 401/);
  await assert.rejects(decisions.request({ key: 'synthetic-secret', input: '', questions: [decisions.predicate('p', 'Test')] }, async () => { throw new Error('synthetic-secret'); }), (e) => !e.message.includes('synthetic-secret'));
});
test('timeouts bound both fetch and response-body waits', async () => {
  const hangs = (_, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  await assert.rejects(decisions.request({ key: 'synthetic', input: '', questions: [decisions.predicate('p', 'Test')], timeoutSeconds: .01 }, hangs), /timed out/);
  const bodyHang = (_, options) => Promise.resolve({ ok: true, text: () => hangs(null, options) });
  await assert.rejects(decisions.request({ key: 'synthetic', input: '', questions: [decisions.predicate('p', 'Test')], timeoutSeconds: .01 }, bodyHang), /timed out/);
});
test('response size is bounded while streaming', async () => {
  await assert.rejects(decisions.request({ key: 'synthetic', input: '', questions: [decisions.predicate('p', 'Test')] }, async () => new Response('x'.repeat(250001))), /oversized/);
});
test('settings validate bounds and reserve provider authentication key names', () => {
  for (const patch of [{ maxCalls: 0 }, { maxRepairs: 3 }, { timeoutSeconds: 31 }, { keyRef: 'OPENAI_API_KEY' }, { enabled: 'yes' }]) assert.throws(() => config.applyPatch(cfg, { decisions: patch }));
  config.applyPatch(cfg, { decisions: { enabled: true, keyRef: 'DECISIONS_API_KEY', maxCalls: 12, maxRepairs: 1 } });
  assert.equal(config.publicView(cfg).decisions.enabled, true);
  assert.throws(() => fresh({ decisions: 'yes' }));
});
test('secure env files are read privately with explicit precedence and without changing provider auth', () => {
  const file = path.join(home, 'approved-key.env'), link = path.join(home, 'key-link.env');
  const prior = process.env.DECISIONS_API_KEY, auth = process.env.OPENAI_API_KEY;
  fs.writeFileSync(file, 'OPENAI_API_KEY="synthetic-file-secret"\n', { mode: 0o600 });
  try {
    process.env.OPENAI_API_KEY = 'synthetic-provider-auth';
    process.env.DECISIONS_API_KEY = 'synthetic-env-secret';
    assert.equal(config.readDecisionCredential('DECISIONS_API_KEY', file).source, 'protected key storage');
    config.setKey('DECISIONS_API_KEY', '');
    assert.equal(config.readDecisionCredential('DECISIONS_API_KEY', file).value, 'synthetic-env-secret');
    delete process.env.DECISIONS_API_KEY;
    assert.deepEqual(config.readDecisionCredential('DECISIONS_API_KEY', file), { value: 'synthetic-file-secret', source: 'application .env.local' });
    assert.equal(process.env.OPENAI_API_KEY, 'synthetic-provider-auth');
    assert.equal(process.env.DECISIONS_API_KEY, undefined);
    assert.equal(config.readDecisionCredential('CUSTOM_DECISION_KEY', file).value, '');
    fs.symlinkSync(file, link); assert.throws(() => config.readDecisionCredential('DECISIONS_API_KEY', link));
    fs.writeFileSync(file, 'x'.repeat(65537)); assert.throws(() => config.readDecisionCredential('DECISIONS_API_KEY', file));
  } finally {
    config.setKey('DECISIONS_API_KEY', 'synthetic-decision-secret');
    if (prior === undefined) delete process.env.DECISIONS_API_KEY; else process.env.DECISIONS_API_KEY = prior;
    if (auth === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = auth;
  }
});
test('disabled mode makes zero decision calls and preserves worker results', async () => {
  mock(); const th = fresh({ decisions: false }), run = ask(th); await until(() => completed(run));
  assert.equal(run.status, 'done'); assert.equal(calls.length, 0); assert.match(orch.messages(th.id).at(-1).text, /COMPLETE/);
});
test('a direct manager answer receives a completion check without inventing worker tasks', async () => {
  mock();
  const handler = script.handler;
  script.handler = () => ({ text: JSON.stringify(plan({ reply: 'COMPLETE', tasks: [] })) });
  try {
    const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
    assert.equal(orch._workers(run).length, 0); assert.equal(run.assessment.status, 'supported');
    assert.deepEqual(run.decisions.calls.map((c) => c.stage), ['completion']);
    assert.equal(calls[0].body.questions.some((q) => q.name === 'repair_target'), false);
    assert.equal(JSON.parse(calls[0].body.input).tasks[0].result, 'COMPLETE', 'assess exactly the delivered reply, not the manager control wrapper');
    assert.equal(JSON.parse(calls[0].body.input).tasks[0].resultSource, 'delivered-answer');
  } finally { script.handler = handler; }
});
test('direct assessments retain chronological source statements separately from model claims', async () => {
  mock(); const handler=script.handler;
  script.handler=()=>({text:JSON.stringify(plan({reply:'{"limit":9}',tasks:[],notes:'Unverified current manager claim'}))});
  try {
    const th=fresh({decisions:true});
    orch.say(th,'user','Use limit 4.'); orch.say(th,'lead','I suggest limit 7.'); orch.say(th,'user','Reject 7; the accepted limit is 9.');
    const run=ask(th); await until(()=>completed(run));
    const input=calls.map(c=>JSON.parse(c.body.input)).find(input=>input.tasks);
    assert.equal(input.tasks[0].result,'{"limit":9}');
    assert.deepEqual(input.sourceContext.messages.map(m=>[m.role,m.text]),[['user','Use limit 4.'],['pm','I suggest limit 7.'],['user','Reject 7; the accepted limit is 9.']]);
    assert.ok(!JSON.stringify(input.sourceContext).includes('Unverified current manager claim'));
    assert.equal(run.assessment.status,'supported'); assert.equal(orch._workers(run).length,0);
  } finally {script.handler=handler;}
});
test('completion source excerpts disclose omitted messages and preserve both ends within the budget', () => {
  const history=Array.from({length:60},(_,i)=>({id:'m'+i,role:i%2?'lead':'user',text:'START'+i+'"\\🙂'.repeat(2000)+'END'+i}));
  const context=decisions.completionContext(history);
  assert.ok(JSON.stringify(context).length<=12000); assert.equal(context.omittedMessages,20); assert.equal(context.shortened,true);
  assert.equal(context.messages.length,40); assert.match(context.messages[0].text,/^START20/); assert.match(context.messages[0].text,/END20$/);
  assert.deepEqual(decisions.completionContext([]).messages,[]);
});
test('direct source context is captured before optional context pruning', async () => {
  mock(body=>Object.fromEntries(body.questions.filter(q=>q.name.startsWith('history_')).map(q=>[q.name,{probability:0}])));
  const handler=script.handler;
  script.handler=()=>({text:JSON.stringify(plan({reply:'COMPLETE',tasks:[]}))});
  try {
    const th=fresh({decisions:true});
    orch.say(th,'lead','Earlier proposal needing source attribution.'); orch.say(th,'user','Reject that proposal.'); orch.say(th,'user','Keep this newer requirement.');
    const run=ask(th); await until(()=>completed(run));
    const completion=calls.map(c=>JSON.parse(c.body.input)).find(input=>input.tasks);
    assert.ok(completion.sourceContext.messages.some(m=>m.text.includes('Earlier proposal')));
    orch.say(th,'user','This later statement cannot alter the earlier assessment.');
    assert.ok(!JSON.stringify(run.decisionContext).includes('This later statement'));
  } finally {script.handler=handler;}
});
test('answer-only checks preserve project state and cannot turn a judgment into work', async () => {
  mock(() => ({ criterion_0: { probability: 0 }, next_action: { choice: 'repair', confidence: 1 } }));
  const handler = script.handler;
  script.handler = () => ({ text: JSON.stringify(plan({ reply: 'COMPLETE', goal: 'Must not replace the project goal', notes: 'Must not replace notes' })) });
  try {
    const th = fresh({ decisions: true, goal: 'Original goal' }), notes = th.notes, run = ask(th, { intent: 'ask' });
    await until(() => completed(run));
    assert.equal(orch._workers(run).length, 0); assert.equal(run.decisions.repairs, 0);
    assert.equal(th.goal, 'Original goal'); assert.equal(th.notes, notes);
    assert.equal(run.assessment.status, 'needs-review'); assert.equal(orch.messages(th.id).at(-1).answerOnly, true);
  } finally { script.handler = handler; }
});
test('direct assessment uses a successful replacement plan rather than the invalid first reply', async () => {
  mock(); let attempt = 0; const handler = script.handler;
  script.handler = () => ({ text: ++attempt === 1 ? '{"tasks":' : JSON.stringify(plan({ reply: 'COMPLETE', tasks: [] })) });
  try {
    const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
    assert.equal(run.assessment.status, 'supported');
    assert.match(JSON.parse(calls[0].body.input).tasks[0].result, /COMPLETE/);
  } finally { script.handler = handler; }
});
test('enabled checks assess criteria, use conservative effort, and withhold the key from workers', async () => {
  mock(); const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
  const worker = orch._workers(run)[0];
  assert.equal(run.assessment.status, 'supported'); assert.equal(worker.decisionDifficulty, 2);
  assert.equal(run.decisions.calls.length, 2); assert.equal(run.decisions.usage.input, 200);
  assert.equal(run.decisions.usage.cached, 40);
  const job = script.log.findLast((c) => c.role === 'worker').job;
  assert.ok(job.omitEnv.includes('DECISIONS_API_KEY')); assert.ok(!job.env?.DECISIONS_API_KEY);
  assert.ok(!JSON.stringify(orch.snapshot()).includes('synthetic-decision-secret'));
});
test('context filtering keeps every user message and both newest messages', async () => {
  mock((body) => Object.fromEntries(body.questions.filter((q) => q.name.startsWith('history_')).map((q) => [q.name, { probability: 0 }])));
  const th = fresh({ decisions: true });
  orch.say(th, 'lead', 'IRRELEVANT_OLDER_ASSISTANT');
  orch.say(th, 'user', 'KEEP_ORIGINAL_CONSTRAINT');
  orch.say(th, 'lead', 'KEEP_RECENT_ASSISTANT');
  orch.say(th, 'lead', 'KEEP_LATEST_ASSISTANT');
  const run = ask(th); await until(() => completed(run));
  const prompt = orch.body(run.taskIds[0]).prompt;
  assert.ok(!prompt.includes('IRRELEVANT_OLDER_ASSISTANT')); assert.ok(prompt.includes('KEEP_ORIGINAL_CONSTRAINT'));
  assert.ok(prompt.includes('KEEP_RECENT_ASSISTANT')); assert.ok(prompt.includes('KEEP_LATEST_ASSISTANT'));
});
test('context checks see whole eligible messages and retain oversized or approval material', async () => {
  mock((body) => Object.fromEntries(body.questions.filter((q) => q.name.startsWith('history_')).map((q) => [q.name, { probability: 0 }])));
  const th = fresh({ decisions: true });
  orch.say(th, 'lead', 'LARGE_RETAINED ' + 'z'.repeat(4000));
  orch.say(th, 'lead', 'APPROVAL_RETAINED', { kind: 'approval', approval: {} });
  orch.say(th, 'lead', 'a'.repeat(1800) + 'ENDING_VISIBLE_TO_EVALUATOR');
  orch.say(th, 'lead', 'Recent'); orch.say(th, 'user', 'Latest');
  const run = ask(th); await until(() => completed(run));
  const context = calls.find((c) => c.body.questions.some((q) => q.name === 'work_mode'));
  assert.match(context.body.input, /ENDING_VISIBLE_TO_EVALUATOR/);
  const prompt = orch.body(run.taskIds[0]).prompt;
  assert.match(prompt, /LARGE_RETAINED/); assert.match(prompt, /APPROVAL_RETAINED/);
});
test('the dedicated API credential cannot be selected as a worker service connection', () => {
  cfg.connections = [{ id: 'decision-secret', name: 'Dedicated Decisions key', kind: 'key', keyRef: 'DECISIONS_API_KEY', enabled: true, machine: 'hub' }];
  const th = fresh({ connections: ['decision-secret'] });
  assert.match(orch._taskConnections({ runId: '', connections: ['decision-secret'], needs: 'shell' }, th).error, /reserved for hub checks/);
  cfg.connections = [];
});
test('uncertain context and difficulty never trigger omission or automatic correction', async () => {
  mock((body) => Object.fromEntries(body.questions.map((q) => [q.name, q.type === 'predicate' ? { probability: .5 } : { confidence: .5 }])));
  const th = fresh({ decisions: true }); orch.say(th, 'lead', 'POSSIBLY_RELEVANT'); orch.say(th, 'lead', 'Recent'); orch.say(th, 'user', 'Keep');
  const run = ask(th); await until(() => completed(run));
  assert.ok(orch.body(run.taskIds[0]).prompt.includes('POSSIBLY_RELEVANT'));
  assert.equal(orch._workers(run)[0].decisionDifficulty, undefined); assert.equal(run.decisions.repairs, 0);
  assert.equal(run.assessment.status, 'needs-review'); assert.equal(orch.messages(th.id).at(-1).assessment.status, 'needs-review');
  assert.equal(orch.messages(th.id).at(-1).text, 'COMPLETE, checked.');
});
test('completion requests include actual earlier verification rather than only worker claims', async () => {
  mock(); const handler = script.handler;
  script.handler = (call) => call.role === 'lead' ? { text: JSON.stringify(plan()) } : {
    text: 'COMPLETE, checked.', events: [
      { t: 'tool-result', name: 'shell', command: 'node verify.js', exitCode: 0, detail: '12 checks passed' },
      ...Array.from({ length: 12 }, () => ({ t: 'tool-result', name: 'shell', command: 'ls', exitCode: 0, detail: 'report.json' })),
      { t: 'file', path: '.verify-report.py', kind: 'delete' },
    ],
  };
  try {
    const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
    const request = calls.find((c) => c.body.questions.some((q) => q.name === 'next_action'));
    const evidence = JSON.parse(request.body.input).tasks[0].toolEvidence;
    assert.ok(evidence.events.some((e) => e.command === 'node verify.js' && e.exitCode === 0 && e.detail === '12 checks passed'));
    assert.ok(evidence.events.some((e) => e.kind === 'delete' && e.path === '.verify-report.py'));
    assert.ok(evidence.omitted > 0);
    assert.equal(orch.messages(th.id).at(-1).text, 'COMPLETE, checked.');
  } finally { script.handler = handler; }
});

test('a focused correction reuses the existing task scope and is assessed again', async () => {
  let assessments = 0;
  mock((body) => {
    if (!body.questions.some((q) => q.name === 'next_action')) return {};
    return ++assessments === 1 ? { criterion_0: { probability: .1 }, next_action: { choice: 'repair', confidence: 1 } } : {};
  });
  const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
  const workers = orch._workers(run);
  assert.equal(workers.length, 2); assert.equal(run.decisions.repairs, 1); assert.equal(run.assessment.status, 'supported');
  assert.equal(workers[1].continueOf, workers[0].id); assert.equal(workers[1].needs, workers[0].needs);
  assert.match(orch.body(workers[1].id).brief, /Do not publish/);
});
test('correction limits prevent repeated judgment loops', async () => {
  mock((body) => body.questions.some((q) => q.name === 'next_action') ? { criterion_0: { probability: .1 }, next_action: { choice: 'repair', confidence: 1 } } : {});
  const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
  assert.equal(orch._workers(run).length, 2); assert.equal(run.decisions.repairs, 1); assert.equal(run.assessment.status, 'needs-review');
});
test('simultaneous workers reserve the shared call cap before awaiting', async () => {
  cfg.decisions.maxCalls = 1;
  script.handler = (call) => call.role === 'lead' ? { text: JSON.stringify(plan({ tasks: [plan().tasks[0], { ...plan().tasks[0], id: 't2', title: 'Second deliverable' }] })) } : { text: 'COMPLETE, checked.' };
  mock(async () => { await wait(20); return {}; });
  const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
  assert.equal(calls.length, 1); assert.equal(run.decisions.calls.length, 1); assert.equal(run.decisions.limited, true);
  cfg.decisions.maxCalls = 12;
  script.handler = (call) => call.role === 'lead' ? { text: JSON.stringify(plan()) } : { text: 'COMPLETE, checked.' };
});
test('missing credentials fall back without a request or false quality claim', async () => {
  cfg.decisions.keyRef = 'MISSING_DECISION_KEY'; mock();
  const th = fresh({ decisions: true }), run = ask(th); await until(() => completed(run));
  assert.equal(calls.length, 0); assert.equal(run.status, 'done'); assert.equal(run.assessment.status, 'unavailable');
  cfg.decisions.keyRef = 'DECISIONS_API_KEY';
});
test('captured on/off choices survive later default changes', async () => {
  mock(); const th = fresh({ decisions: true }), run = ask(th); cfg.decisions.enabled = false;
  await until(() => completed(run)); assert.equal(run.decisionSettings.enabled, true); assert.equal(run.assessment.status, 'supported');
  cfg.decisions.enabled = true;
});
test('stopping during a pending context check cancels it and starts no provider', async () => {
  orch.decisionFetch = (_, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  const th = fresh({ decisions: true }); for (let i = 0; i < 4; i++) orch.say(th, 'lead', `Earlier ${i}`);
  const before = script.log.length, run = ask(th);
  await until(() => orch.decisionControllers.has(run.id)); orch.cancelRun(run.id); await until(() => completed(run));
  assert.equal(run.status, 'cancelled'); assert.equal(script.log.length, before); assert.equal(orch.decisionControllers.has(run.id), false);
});
test('stopping during a direct-answer check prevents late completion', async () => {
  const handler = script.handler;
  script.handler = () => ({ text: JSON.stringify(plan({ reply: 'COMPLETE', tasks: [] })) });
  orch.decisionFetch = (_, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  try {
    const th = fresh({ decisions: true }), run = ask(th); await until(() => orch.decisionControllers.has(run.id));
    orch.cancelRun(run.id); await until(() => completed(run));
    assert.equal(run.status, 'cancelled'); assert.equal(orch.messages(th.id).at(-1).text, 'Stopped.');
  } finally { script.handler = handler; }
});
test('deleting a project during assessment cannot recreate runs, messages or files', async () => {
  let pending = false;
  orch.decisionFetch = async (_, options) => {
    const body = JSON.parse(options.body);
    if (body.questions.some((q) => q.name === 'next_action')) {
      pending = true; return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
    return http({ answers: replies(body.questions), usage });
  };
  const th = fresh({ decisions: true }), run = ask(th); await until(() => pending);
  orch.deleteThread(th.id); await wait(30);
  assert.equal(orch.state.runs[run.id], undefined); assert.equal(orch.state.threads[th.id], undefined);
  assert.equal(orch.decisionControllers.has(run.id), false);
});

(async () => {
  cfg = config.load(); cfg.notify = { mac: false, ntfy: '' }; cfg.workspaceRoot = path.join(home, 'workspaces');
  config.setKey('DECISIONS_API_KEY', 'synthetic-decision-secret');
  orch = new Orchestrator(cfg); await orch.refresh();
  script.handler = (call) => call.role === 'lead' ? { text: JSON.stringify(plan()) } : { text: 'COMPLETE, checked.' };
  try { for (const [name, fn] of tests) { await fn(); console.log(`  ok  ${name}`); } console.log(`\n${tests.length} Decisions checks passed`); }
  finally { orch.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
