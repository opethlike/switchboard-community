'use strict';
// Whole-run checks with scripted agents (test/fake.js): migration of an older
// history, planning, delegation, permissions, steering, failover, schedules,
// files and the web endpoints. Uses no subscription. Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-flow-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
const ws = path.join(home, 'workspaces');

// ---- an older (v1) history on disk, as the previous version left it ----
fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
const usage = { input: 1, cached: 0, output: 1, cost: 0 };
const oldTask = (o) => ({ runId: 'r_old', threadId: 'th_old', role: 'worker', kind: 'research', difficulty: 3, dependsOn: [], status: 'done', quality: 'balanced', createdAt: 1, startedAt: 1, endedAt: 2, attempts: [], usage, events: 2, ...o });
fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
  threads: { th_old: { id: 'th_old', title: 'Old thread', titled: true, createdAt: 1, updatedAt: 2, cwd: '', machine: '', access: '', quality: '', messages: [{ id: 'm1', role: 'user', text: 'hello', ts: 1 }, { id: 'm2', role: 'lead', text: 'x'.repeat(5000), ts: 2, runId: 'r_old' }] } },
  runs: {
    r_old: { id: 'r_old', threadId: 'th_old', userMessageId: 'm1', request: 'hello', status: 'done', taskIds: ['t_old', 't_full'], quality: 'balanced', createdAt: 1, endedAt: 2 },
    r_live: { id: 'r_live', threadId: 'th_old', userMessageId: 'm1', request: 'still going', status: 'working', taskIds: ['t_live'], quality: 'balanced', createdAt: 3 },
  },
  tasks: {
    t_old: oldTask({ id: 't_old', title: 'Old research', needsFiles: false, access: 'read', provider: 'codex', prompt: 'P', brief: 'B', result: 'R'.repeat(3000) }),
    t_full: oldTask({ id: 't_full', title: 'Old build', kind: 'code', needsFiles: true, access: 'full', provider: 'codex', prompt: 'P2', brief: 'B2', result: 'built' }),
    t_live: oldTask({ id: 't_live', runId: 'r_live', title: 'Interrupted', status: 'running', endedAt: null, provider: 'claude', prompt: 'P3', brief: 'B3' }),
  },
  usage: {},
}));
fs.writeFileSync(path.join(home, 'tasks', 't_old.jsonl'), [{ t: 'note', text: 'Routed to ChatGPT (gpt), medium effort, on Mac', ts: 1 }, { t: 'tool', name: 'codex_apps.vidiq.vidiq_keyword_research', detail: '', ts: Date.now() - 86400000 }].map((e) => JSON.stringify(e)).join('\n') + '\n');
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ access: 'full', token: 'test-token', machineName: 'Test Mac', workspaceRoot: ws, port: 0, notify: { mac: false, ntfy: '' } }));

const config = require('../src/config');
const { startHub } = require('../src/server');
const { Orchestrator } = require('../src/orchestrator');
const { script } = require('./fake');
const files = require('../src/files');
const sched = require('../src/schedule');
const { route } = require('../src/router');

let plans = [];                // what the lead says next, in order
let workers = {};              // task title -> reply, or (call) => reply
script.handler = (call) => {
  if (call.role === 'lead') { const p = plans.shift(); return p === undefined ? {} : typeof p === 'string' ? { text: p } : { text: JSON.stringify(p) }; }
  if (call.role === 'worker') { const w = workers[call.title]; return (typeof w === 'function' ? w(call) : w) || {}; }
  return {};
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(5); }
  throw new Error(`timed out waiting for ${what}`);
}
const task = (id, title, extra = {}) => ({ id, title, kind: 'code', difficulty: 3, needs: 'none', prompt: `Do ${title}`, depends_on: [], ...extra });
const callsFor = (title) => script.log.filter((c) => c.role === 'worker' && c.title === title);
const leadCalls = () => script.log.filter((c) => c.role === 'lead');

let n = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

(async () => {
  const cfg = config.load();
  let restartExits = 0;
  const { server, orch } = await startHub(cfg, { quiet: true, exit: () => { restartExits++; } });
  orch.handoffAfter = 0;
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = text; }
    return { status: r.status, body: j, headers: r.headers };
  };
  const ask = async (th, text, opts) => { const { run } = orch.sendMessage(th.id, text, opts); return run; };
  const over = (run, ms) => until(() => ['done', 'failed', 'cancelled'].includes(run.status), `run "${run.request}" to finish (status ${run.status})`, ms);
  const last = (th) => { const l = orch.messages(th.id); return l[l.length - 1]; };
  const connect = (th, raw, confirmed = false) => {
    const mod = require('../src/connections');
    const record = mod.validateCatalog([raw])[0];
    config.applyPatch(cfg, { connections: [...cfg.connections.filter((c) => c.id !== record.id), record] });
    orch.updateThread(th.id, { connections: [...new Set([...(th.connections || []), record.id])] });
    if (confirmed) orch.state.connectionChecks[record.id] = mod.check(record, orch.connectionContext(), { confirmed: true });
    return record.id;
  };


  t('an older history is carried over without losing anything', () => {
    assert.ok(fs.existsSync(path.join(home, 'state.v1.json')), 'keeps a copy of the old state');
    orch.flush();
    const disk = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    assert.strictEqual(disk.version, 2);
    assert.strictEqual(disk.threads.th_old.messages, undefined);
    assert.strictEqual(disk.tasks.t_old.result, undefined);
    assert.strictEqual(disk.tasks.t_old.needs, 'none');
    assert.strictEqual(disk.tasks.t_full.needs, 'files');
    const msgs = orch.messages('th_old');
    assert.strictEqual(msgs[0].text, 'hello');
    assert.strictEqual(msgs[1].text.length, 5000);
    assert.strictEqual(orch.taskDetail('t_old').task.result.length, 3000);
    assert.strictEqual(orch.taskDetail('t_old').task.brief, 'B');
  });
  t('work cut off by a restart is closed and explained', () => {
    assert.strictEqual(orch.state.tasks.t_live.status, 'failed');
    assert.strictEqual(orch.state.runs.r_live.status, 'failed');
    assert.match(last({ id: 'th_old' }).text, /restarted/);
  });
  t('Full auto stops being a global default and stays on the thread that used it', () => {
    assert.strictEqual(cfg.access, 'edit');
    assert.strictEqual(orch.state.threads.th_old.access, 'full');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).migrateFull, undefined);
    assert.throws(() => config.applyPatch(cfg, { access: 'full' }), (e) => e.status === 400 && !!e.fields.access);
    assert.strictEqual(cfg.access, 'edit', 'cannot be set globally again');
  });
  t('apps a subscription reached before are learned from its logs', () => {
    assert.deepStrictEqual(orch.apps().codex, ['vidiq']);
  });

  t('project settings validate atomically, inherit defaults, and reset individual or all weights', async () => {
    const created = await api('POST', '/api/threads', { title: 'Weighted project', quality: 'max', access: 'read', machine: 'saved-offline-mac', cwd: '~/weighted-project', strengths: { writing: { claude: 0, codex: 10 } } });
    assert.strictEqual(created.status, 200);
    const th = orch.state.threads[created.body.id];
    assert.strictEqual(th.cwd, '~/weighted-project', 'home paths stay unexpanded until the selected Mac executes a job');
    assert.deepStrictEqual(th.strengths, { writing: { claude: 0, codex: 10 } });
    const before = JSON.stringify(th);
    for (const patch of [
      { quality: 'unknown' }, { access: 'root' }, { machine: '../../folder' }, { machine: 3 },
      { cwd: 'relative/path' }, { cwd: '/tmp/path\nwith-control' }, { strengths: [] }, { strengths: { invented: { claude: 5 } } },
      { strengths: { writing: { unknown: 4 } } }, { strengths: { plan: { muse: 10 } } },
      { strengths: { code: { claude: -1 } } }, { strengths: { code: { claude: 11 } } },
      { strengths: { code: { claude: '8' } } }, { strengths: { code: { local: 9 } } },
    ]) {
      const result = await api('PATCH', `/api/threads/${th.id}`, { title: 'Should not apply', ...patch });
      assert.strictEqual(result.status, 400, JSON.stringify(patch));
      assert.ok(result.body.fields);
      assert.strictEqual(JSON.stringify(th), before, 'no part of an invalid edit is applied');
    }
    const count = Object.keys(orch.state.threads).length;
    assert.strictEqual((await api('POST', '/api/threads', { quality: 'nope' })).status, 400);
    assert.strictEqual(Object.keys(orch.state.threads).length, count);
    let result = await api('PATCH', `/api/threads/${th.id}`, { strengths: { writing: { claude: null, codex: 10 } } });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(th.strengths, { writing: { codex: 10 } });
    result = await api('PATCH', `/api/threads/${th.id}`, { quality: '', access: '', machine: '', strengths: {} });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual([th.quality, th.access, th.machine, th.strengths], ['', '', '', {}]);
    assert.deepStrictEqual(orch.snapshot().configDefaults.strengths, config.DEFAULTS.strengths);
    assert.strictEqual(orch.snapshot().configDefaults.token, undefined);
  });

  t('project settings accept valid long Mac IDs through the shared 160-character boundary', async () => {
    const created = await api('POST', '/api/threads', { machine: 'a'.repeat(110) });
    assert.strictEqual(created.status, 200);
    const th = orch.state.threads[created.body.id];
    assert.strictEqual(th.machine.length, 110);
    assert.strictEqual((await api('PATCH', `/api/threads/${th.id}`, { machine: 'a'.repeat(160) })).status, 200);
    assert.strictEqual(th.machine.length, 160);
    const before = JSON.stringify(th);
    const bad = await api('PATCH', `/api/threads/${th.id}`, { title: 'Must not change', machine: 'a'.repeat(161) });
    assert.strictEqual(bad.status, 400);
    assert.ok(bad.body.fields.machine);
    assert.strictEqual(JSON.stringify(th), before);
  });

  t('stale project routing replacements are refused atomically with an optional semantic baseline', async () => {
    const initial = { code: { claude: 5, codex: 7 } };
    const th = orch.createThread({ title: 'Concurrent routing', strengths: initial });
    const newer = { code: { claude: 8, codex: 7 }, writing: { grok: 2 } };
    let result = await api('PATCH', `/api/threads/${th.id}`, { strengths: newer, expectedStrengths: initial });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(th.strengths, newer);
    assert.strictEqual(Object.hasOwn(result.body, 'expectedStrengths'), false, 'baseline metadata is not stored or returned');
    const before = JSON.stringify(th);
    result = await api('PATCH', `/api/threads/${th.id}`, {
      title: 'Must not apply', cwd: '/tmp/stale-routing', machine: 'any', access: 'full', quality: 'max', goal: 'Changed', notes: 'Changed',
      strengths: { code: { claude: 5, codex: 10 } }, expectedStrengths: initial,
    });
    assert.strictEqual(result.status, 409);
    assert.match(result.body.fields.strengths, /changed in another window/);
    assert.strictEqual(JSON.stringify(th), before, 'no fields, metadata or timestamps change on conflict');

    for (const expectedStrengths of [null, [], { code: { claude: '8' } }, { invented: {} }, { plan: { muse: 5 } }]) {
      result = await api('PATCH', `/api/threads/${th.id}`, { title: 'Must not apply', strengths: {}, expectedStrengths });
      assert.strictEqual(result.status, 400);
      assert.ok(result.body.fields);
      assert.strictEqual(JSON.stringify(th), before, 'invalid baseline metadata cannot partly apply a patch');
    }
    result = await api('PATCH', `/api/threads/${th.id}`, {
      strengths: { code: { codex: 10 }, writing: { grok: 2 } },
      expectedStrengths: { writing: { claude: null, grok: 2 }, code: { codex: 7, claude: 8 }, plan: {} },
    });
    assert.strictEqual(result.status, 200, 'key order, empty rows and null resets do not create conflicts');
    assert.deepStrictEqual(th.strengths, { code: { codex: 10 }, writing: { grok: 2 } });
    assert.strictEqual(Object.hasOwn(th, 'expectedStrengths'), false);
    result = await api('PATCH', `/api/threads/${th.id}`, { strengths: {} });
    assert.strictEqual(result.status, 200, 'legacy clients may omit the baseline');
    assert.deepStrictEqual(th.strengths, {});
    delete th.strengths; // Older saved threads have no overrides field.
    result = await api('PATCH', `/api/threads/${th.id}`, { strengths: initial, expectedStrengths: {} });
    assert.strictEqual(result.status, 200);
    const count = Object.keys(orch.state.threads).length;
    result = await api('POST', '/api/threads', { strengths: initial, expectedStrengths: {} });
    assert.strictEqual(result.status, 400, 'create does not accept update-only baseline metadata');
    assert.ok(result.body.fields.expectedStrengths);
    assert.strictEqual(Object.keys(orch.state.threads).length, count);
  });

  t('project lead settings validate atomically and stale lead edits preserve every field', async () => {
    const th = orch.createThread();
    assert.strictEqual(th.lead, null);
    delete th.lead; // A saved thread created before lead selection existed.
    let result = await api('PATCH', `/api/threads/${th.id}`, { lead: { provider: 'codex', model: ' codex-mid ' }, expectedLead: null });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(th.lead, { provider: 'codex', model: 'codex-mid', effort: '' });
    assert.strictEqual(Object.hasOwn(th, 'expectedLead'), false);
    const before = JSON.stringify(th);
    result = await api('PATCH', `/api/threads/${th.id}`, { title: 'Must not apply', strengths: { code: { grok: 10 } }, lead: { provider: 'grok' }, expectedLead: null });
    assert.strictEqual(result.status, 409);
    assert.ok(result.body.fields.lead);
    assert.strictEqual(JSON.stringify(th), before);
    for (const lead of [{}, { provider: 'local' }, { provider: 'muse' }, { provider: 'auto', model: 'exact' }, { provider: 'codex', extra: true }, [], { provider: 'codex', model: 3 }]) {
      result = await api('PATCH', `/api/threads/${th.id}`, { title: 'Must not apply', lead });
      assert.strictEqual(result.status, 400);
      assert.ok(result.body.fields.lead);
      assert.strictEqual(JSON.stringify(th), before);
    }
    result = await api('PATCH', `/api/threads/${th.id}`, { lead: null, expectedLead: { model: 'codex-mid', provider: 'codex' } });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(th.lead, null);
    result = await api('PATCH', `/api/threads/${th.id}`, { lead: { provider: 'auto' }, expectedLead: null });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(th.lead, { provider: 'auto', model: '', effort: '' }, 'Auto is an explicit choice distinct from inheriting');
    const count = Object.keys(orch.state.threads).length;
    result = await api('POST', '/api/threads', { expectedLead: null });
    assert.strictEqual(result.status, 400);
    assert.ok(result.body.fields.expectedLead);
    assert.strictEqual(Object.keys(orch.state.threads).length, count);
    result = await api('PATCH', `/api/threads/${th.id}`, { title: 'Must not apply', expectedLead: { provider: 'unknown' } });
    assert.strictEqual(result.status, 400);
    assert.ok(result.body.fields.expectedLead);
  });

  t('a lead choice is saved for planning and synthesis while worker routing stays independent', async () => {
    const initialLead = cfg.lead;
    const th = orch.createThread({ strengths: { writing: { claude: 10, codex: 0, grok: 0 } } });
    try {
      cfg.lead = { provider: 'codex', model: 'codex-top' };
      workers = { 'Lead selection worker': { delay: 80 } };
      plans = [{ reply: 'Working.', synthesize: true, tasks: [task('a', 'Lead selection worker', { kind: 'writing' })] }];
      const run = await ask(th, 'use the app lead');
      await until(() => callsFor('Lead selection worker').length, 'the snapshot worker');
      cfg.lead.provider = 'grok'; cfg.lead.model = '';
      orch.updateThread(th.id, { lead: { provider: 'claude' } });
      await over(run);
      assert.deepStrictEqual(run.lead, { provider: 'codex', model: 'codex-top' }, 'snapshot is not an alias to app settings');
      const tasks = run.taskIds.map((id) => orch.state.tasks[id]);
      assert.deepStrictEqual(tasks.filter((t) => t.role === 'lead').map((t) => [t.provider, t.model, t.effort]), [['codex', 'codex-top', 'medium'], ['codex', 'codex-top', 'medium']]);
      assert.strictEqual(tasks.find((t) => t.role === 'worker').provider, 'claude');
      plans = [{ reply: 'Next run.', tasks: [] }];
      const next = await ask(th, 'use the new project lead'); await over(next);
      assert.deepStrictEqual(next.lead, { provider: 'claude', model: '', effort: '' });
      assert.strictEqual(orch.state.tasks[next.taskIds[0]].provider, 'claude');
      orch.updateThread(th.id, { lead: null });
      const inherited = await ask(th, 'inherit the new app lead'); await over(inherited);
      assert.strictEqual(orch.state.tasks[inherited.taskIds[0]].provider, 'grok');
      orch.updateThread(th.id, { lead: { provider: 'auto' }, strengths: { plan: { claude: 10, codex: 0, grok: 0 } } });
      const automatic = await ask(th, 'use project Auto'); await over(automatic);
      assert.deepStrictEqual(automatic.lead, { provider: 'auto', model: '', effort: '' });
      assert.strictEqual(orch.state.tasks[automatic.taskIds[0]].provider, 'claude', 'project Auto overrides a fixed app lead');
      orch.flush();
      const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
      assert.deepStrictEqual(saved.runs[run.id].lead, run.lead);
      assert.deepStrictEqual(saved.threads[th.id].lead, th.lead);
    } finally { cfg.lead = initialLead; }
  });

  t('Gemini can coordinate and take workers through the existing run lifecycle', async () => {
    const th = orch.createThread({ access: 'edit', lead: { provider: 'gemini', model: 'gemini-top', effort: 'high' }, strengths: { writing: { claude: 10, codex: 0, grok: 0, gemini: 0 } } });
    const previous = cfg.connections;
    try {
      const cid = connect(th, { id: 'google-native-test', name: 'Nano Banana images', kind: 'plugin', provider: 'gemini' }, true);
      plans = [{ reply: 'Working.', synthesize: true, tasks: [
        task('a', 'Google worker', { kind: 'creative', needs: 'files', use: 'gemini', connections: [cid] }),
        task('b', 'Independent Claude worker', { kind: 'writing' }),
      ] }];
      workers = {}; const start = script.log.length;
      const run = await ask(th, 'Use the Google subscription'); await over(run);
      assert.equal(run.status, 'done', JSON.stringify({ status: run.status, message: last(th) }));
      const calls = script.log.slice(start), managers = calls.filter(c=>c.role!=='worker');
      assert.equal(managers.length, 2); assert.ok(managers.every(c=>c.job.provider==='gemini'&&c.job.model==='gemini-top'&&c.job.effort==='high'&&c.job.access==='none'));
      assert.equal(calls.find(c=>c.title==='Google worker').job.provider, 'gemini');
      assert.equal(calls.find(c=>c.title==='Independent Claude worker').job.provider, 'claude');
      assert.deepStrictEqual(run.lead, { provider: 'gemini', model: 'gemini-top', effort: 'high' });
    } finally { config.applyPatch(cfg, { connections: previous }); }
  });

  t('native PM advisor snapshots cover planning, application and synthesis while workers stay independent', async () => {
    const hub = orch.machines.get(orch.hubId), previous = hub.catalog.claude.advisorModels;
    hub.catalog.claude.advisorModels = { 'claude-deep': ['fable'] };
    try {
      const th = orch.createThread({ access:'edit', editPolicy:'manager', lead:{provider:'claude',model:'claude-deep',effort:'high',advisor:'fable'} });
      const start = script.log.length;
      workers = { 'Advisor proposal': { delay: 80 } };
      plans = [{ reply:'Working', synthesize:true, tasks:[task('a','Advisor proposal',{needs:'files'})] }];
      const run = await ask(th,'Use the PM advisor');
      await until(() => callsFor('Advisor proposal').length,'advisor proposal');
      orch.updateThread(th.id,{lead:{provider:'claude',model:'claude-deep',advisor:'off'}});
      await over(run); assert.equal(run.status,'done'); assert.equal(run.lead.advisor,'fable');
      const calls=script.log.slice(start), managers=calls.filter(c=>c.role!=='worker'||c.title.startsWith('Project Manager'));
      assert.equal(managers.length,3); assert.ok(managers.every(c=>c.job.advisor==='fable'&&c.job.model==='claude-deep'&&c.job.effort==='high'));
      assert.equal(calls.find(c=>c.title==='Advisor proposal').job.advisor,undefined);
      assert.ok(managers.filter(c=>c.job.system).every(c=>c.job.system.includes('native advisor')));
      plans=[{reply:'Next',tasks:[]}]; const next=await ask(th,'Use explicit Off'); await over(next);
      assert.equal(leadCalls().at(-1).job.advisor,'off'); assert.equal(next.lead.advisor,'off');
      assert.ok(leadCalls().at(-1).job.system.includes('You have no tools.'));
      orch.updateThread(th.id,{lead:{provider:'claude',model:'claude-deep'}});
      plans=[{reply:'Inherited',tasks:[]}]; const inherited=await ask(th,'Use Claude Code default'); await over(inherited);
      assert.equal(leadCalls().at(-1).job.advisor,undefined);
      assert.ok(leadCalls().at(-1).job.system.includes('If a native advisor is available'), 'inherited advisors are allowed without claiming availability');
      const oldNode={isHub:false,execution:{editPolicy:1,unlimitedTimeout:true}};
      assert.match(orch._executionIssue(oldNode,{access:'read',timeoutMs:100,advisor:'off'}),/PM advisor/);
      oldNode.execution.pmAdvisor=true; assert.equal(orch._executionIssue(oldNode,{access:'read',timeoutMs:100,advisor:'fable'}),null);
    } finally { hub.catalog.claude.advisorModels=previous; }
  });
  t('a second planning attempt retains the original lead choice after settings change', async () => {
    const handler = script.handler, initialLead = cfg.lead;
    const th = orch.createThread({ lead: { provider: 'codex', model: 'codex-top' } });
    const start = script.log.length;
    let tries = 0;
    script.handler = () => {
      if (!tries++) {
        cfg.lead = { provider: 'grok', model: '' };
        orch.updateThread(th.id, { lead: { provider: 'claude' } });
        return { text: '[' };
      }
      return { text: JSON.stringify({ reply: 'Recovered the plan.', tasks: [] }) };
    };
    try {
      const run = await ask(th, 'retry malformed plan'); await over(run);
      assert.strictEqual(run.status, 'done');
      assert.strictEqual(last(th).text, 'Recovered the plan.');
      assert.deepStrictEqual(script.log.slice(start).map((call) => [call.provider, call.job.model]), [['codex', 'codex-top'], ['codex', 'codex-top']]);
    } finally { script.handler = handler; cfg.lead = initialLead; }
  });

  t('explicit lead failures update provider health and never fall back to another provider or exact model', async () => {
    const handler = script.handler;
    const hub = orch.machines.get(orch.hubId);
    try {
      for (const errorKind of ['rate_limit', 'auth', 'model', 'other']) {
        const start = script.log.length;
        const th = orch.createThread({ lead: { provider: 'codex', model: 'codex-mid' } });
        script.handler = () => ({ error: `Synthetic ${errorKind}`, errorKind });
        const run = await ask(th, `explicit failure ${errorKind}`); await over(run);
        assert.strictEqual(run.status, 'failed');
        const calls = script.log.slice(start);
        assert.strictEqual(calls.length, 1, 'selected exact lead makes one attempt');
        assert.deepStrictEqual([calls[0].provider, calls[0].job.model], ['codex', 'codex-mid']);
        assert.match(last(th).text, /Selected Project Manager.*Auto/);
        if (errorKind === 'rate_limit') assert.ok(orch.cooldowns.codex > Date.now());
        if (errorKind === 'auth') assert.strictEqual(hub.catalog.codex.authed, false);
        if (errorKind === 'model') assert.ok(orch.badModels.has('codex:codex-mid'));
        delete orch.cooldowns.codex; hub.catalog.codex.authed = true; orch.badModels.clear();
      }
    } finally { script.handler = handler; delete orch.cooldowns.codex; hub.catalog.codex.authed = true; orch.badModels.clear(); }
  });

  t('unavailable exact leads do not execute and failed synthesis labels the saved worker results', async () => {
    const handler = script.handler;
    const th = orch.createThread({ lead: { provider: 'codex', model: 'missing-exact-model' } });
    const start = script.log.length;
    let run = await ask(th, 'unavailable lead'); await over(run);
    assert.strictEqual(run.status, 'failed');
    assert.strictEqual(script.log.length, start);
    assert.match(last(th).text, /missing-exact-model.*Auto/);
    orch.updateThread(th.id, { lead: { provider: 'codex', model: 'codex-mid' } });
    workers = { 'Preserved worker': { text: 'Worker output stays available.' } };
    plans = [{ reply: 'Working.', synthesize: true, tasks: [task('a', 'Preserved worker', { kind: 'writing' })] }];
    script.handler = (call) => call.role === 'synth' ? { error: 'Synthetic synthesis failure', errorKind: 'other' } : handler(call);
    try {
      run = await ask(th, 'preserve worker output'); await over(run);
      assert.strictEqual(run.status, 'done');
      assert.match(last(th).text, /selected Project Manager could not write the final answer/);
      assert.match(last(th).text, /Worker output stays available/);
      const synth = run.taskIds.map((id) => orch.state.tasks[id]).find((t) => t.sys === 'synth');
      assert.strictEqual(synth.attempts.length, 1);
      assert.strictEqual(synth.provider, 'codex');
      assert.match(last(th).text, /Auto/);
    } finally { script.handler = handler; }
  });

  t('legacy runs without a saved lead choice keep automatic routing', async () => {
    const oldLead = cfg.lead;
    const th = orch.createThread({ lead: { provider: 'codex' }, strengths: { plan: { claude: 10, codex: 0, grok: 0 } } });
    const run = { id: 'legacy_lead_run', threadId: th.id, request: 'Legacy retry', createdAt: Date.now(), taskIds: [], status: 'planning', quality: 'balanced' };
    orch.state.runs[run.id] = run;
    cfg.lead = { provider: 'grok', model: '' };
    try {
      const lead = orch._newTask(run, { role: 'lead', kind: 'plan', sys: 'lead', scratch: true }, { prompt: 'Legacy retry' });
      await orch._runTask(lead);
      assert.strictEqual(lead.provider, 'claude');
      const worker = orch._newTask(run, { title: 'Legacy worker', status: 'done', provider: 'codex' }, { result: 'Preserved legacy result' });
      assert.strictEqual(worker.status, 'done');
      run.synthesize = true; run.status = 'working';
      await orch._wrapUp(run);
      const synth = run.taskIds.map((id) => orch.state.tasks[id]).find((t) => t.sys === 'synth');
      assert.strictEqual(synth.provider, 'claude', 'a restored run also keeps Auto for its final synthesis');
      assert.strictEqual(run.lead, undefined);
    } finally { run.status = 'done'; cfg.lead = oldLead; }
  });

  t('project weights reach the planning, worker and synthesis routes and do not affect another project', async () => {
    const th = orch.createThread({ strengths: { plan: { claude: 0, codex: 0, grok: 10 }, writing: { claude: 0, codex: 10, grok: 0 } } });
    const other = orch.createThread();
    const defaults = JSON.stringify(cfg.strengths);
    workers = { 'Weighted writing': {} };
    plans = [{ reply: 'Writing.', synthesize: true, tasks: [task('a', 'Weighted writing', { kind: 'writing' })] }];
    const run = await ask(th, 'use project preferences');
    await over(run);
    const tasks = run.taskIds.map((id) => orch.state.tasks[id]);
    assert.deepStrictEqual(tasks.filter((t) => t.role === 'lead').map((t) => t.provider), ['grok', 'grok']);
    assert.strictEqual(tasks.find((t) => t.role === 'worker').provider, 'codex');
    plans = [{ reply: 'Default project.', tasks: [] }];
    await over(await ask(other, 'ordinary project'));
    assert.strictEqual(leadCalls().pop().provider, 'claude');
    assert.strictEqual(JSON.stringify(cfg.strengths), defaults);
  });

  t('connection checks target the chosen Mac and retain the last successful check after failure', async () => {
    const hub = orch.machines.get(orch.hubId);
    const { id } = orch.nodeHello({ name: 'Check Mac', catalog: structuredClone(hub.catalog) });
    const execute = orch._execute;
    const received = [];
    let answer = { ok: true, text: 'READY' };
    orch._execute = (machine, _id, job) => { received.push({ machine, job }); return { done: Promise.resolve(answer), cancel() {} }; };
    try {
      const good = await api('POST', '/api/providers/codex/test', { machine: id });
      assert.strictEqual(good.body.ok, true);
      assert.strictEqual(good.body.machineId, id);
      assert.strictEqual(received[0].machine, id);
      assert.strictEqual(received[0].job.model, 'codex-fast');
      answer = { ok: false, error: 'Sign in again' };
      const bad = await api('POST', '/api/providers/codex/test', { machine: id });
      assert.strictEqual(bad.body.ok, false);
      const row = orch.machineList().find((m) => m.id === id).catalog.codex;
      assert.strictEqual(row.lastTest.error, 'Sign in again');
      assert.deepStrictEqual(row.lastSuccess, good.body);
      assert.strictEqual(orch.machineList().find((m) => m.isHub).catalog.codex.lastTest, undefined);
      orch.machines.get(id).online = false;
      assert.match((await api('POST', '/api/providers/codex/test', { machine: id })).body.error, /offline/);
      assert.strictEqual(received.length, 2, 'an offline target never falls through to the hub');
      assert.strictEqual((await api('POST', '/api/providers/missing/test', { machine: id })).status, 400);
      orch.flush();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, 'state.json'))).providerTests[id].codex.lastSuccess, good.body);
      orch.machines.get(id).catalog = structuredClone(hub.catalog);
      assert.deepStrictEqual(orch.machineList().find((m) => m.id === id).catalog.codex.lastSuccess, good.body, 'catalog refresh retains evidence');
    } finally { orch._execute = execute; orch.machines.delete(id); }
  });

  t('restart impact includes waiting plans and requires confirmation without starting any work', async () => {
    const emptyPreview = (await api('GET', '/api/restart')).body;
    const th = orch.createThread({ title: 'Waiting permission', access: 'read' });
    plans = [{ reply: 'Needs edit access.', tasks: [task('a', 'Waiting build', { needs: 'files' })] }];
    const run = await ask(th, 'build it later');
    await until(() => run.status === 'waiting', 'permission question');
    const impact = (await api('GET', '/api/restart')).body;
    assert.strictEqual(impact.running, 0);
    assert.strictEqual(impact.waiting, 1);
    assert.ok(impact.interruptedRuns.some((r) => r.id === run.id && r.title === th.title));
    const service = orch.isService;
    orch.isService = () => true;
    try {
      for (const body of [{}, { force: true }, { confirm: 'true' }, { confirm: true }, { confirm: true, impactRevision: emptyPreview.revision }]) {
        const rejected = await api('POST', '/api/restart', body);
        assert.strictEqual(rejected.status, 423);
        assert.deepStrictEqual(rejected.body.impact, impact);
      }
      assert.strictEqual(callsFor('Waiting build').length, 0);
      assert.strictEqual(run.status, 'waiting');
    } finally { orch.isService = service; orch.cancelRun(run.id); }
  });

  t('a direct answer needs no workers, and carries a next step and options', async () => {
    const th = orch.createThread();
    plans = [{ title: 'Quick question', reply: 'Four.', tasks: [], next: 'Double it', options: ['Yes', 'No'], goal: 'Reach 1,000 subscribers', notes: 'Asked a sum.', remember: 'Runs the Example Studio channel', needs_user: ['Create a YouTube OAuth client'] }];
    const run = await ask(th, 'what is 2+2');
    await over(run);
    const m = last(th);
    assert.deepStrictEqual([m.text, m.next, m.options], ['Four.', 'Double it', ['Yes', 'No']]);
    assert.deepStrictEqual([th.title, th.goal, th.notes], ['Quick question', 'Reach 1,000 subscribers', 'Asked a sum.']);
    assert.strictEqual(th.needs[0].text, 'Create a YouTube OAuth client');
    assert.match(config.loadProfile(), /Example Studio/);
    // The next request sees all of it.
    plans = [{ reply: 'ok', tasks: [] }];
    orch.editNeed(th.id, { id: th.needs[0].id, done: true });
    await over(await ask(th, 'and now?'));
    const prompt = leadCalls().pop().job.prompt;
    for (const re of [/Goal: Reach 1,000 subscribers/, /Asked a sum\./, /Shared context[\s\S]*Example Studio/, /\[x\] Create a YouTube OAuth client \(the user says this is done\)/, /# Capabilities/, /# Working folder/, /Project Manager: Four\./]) assert.match(prompt, re);
    assert.strictEqual(th.needs.length, 1, 'kept when the lead does not send a new list');
  });

  t('raw JSON never reaches the user', async () => {
    const th = orch.createThread();
    plans = ['{"title":"A","reply":"first","tasks":[]}\n\nWait, that had a bug.\n\n{"title":"A","reply":"second","tasks":[]}'];
    await over(await ask(th, 'x'));
    assert.strictEqual(last(th).text, 'second');
    plans = ['{"title":"A","reply":"line one\nline two"，"tasks":[]}'];
    await over(await ask(th, 'y'));
    assert.strictEqual(last(th).text, 'line one\nline two');
    plans = ['{"title":"A","reply":"cut off before the'];
    await over(await ask(th, 'z'));
    assert.strictEqual(last(th).text, 'cut off before the');
  });

  t('long results are never cut: they are saved and passed on by file', async () => {
    const th = orch.createThread();
    const long = `Summary first.\n\n${'A long report paragraph. '.repeat(1400)}\n\nTHE-VERY-END`;
    workers = { Research: { text: long }, Build: {} };
    plans = [{ reply: 'Delegating.', synthesize: true, tasks: [task('a', 'Research', { kind: 'research' }), task('b', 'Build', { needs: 'files', depends_on: ['a'] })] }];
    const run = await ask(th, 'research then build');
    await over(run);
    const [ta, tb] = orch._workers(run);
    assert.ok(ta.report && fs.readFileSync(path.join(ws, th.id, ta.report), 'utf8').includes('THE-VERY-END'), 'the whole result is on disk');
    const built = callsFor('Build')[0].job.prompt;
    assert.match(built, /Trimmed by Switchboard for length/);
    assert.ok(built.includes(ta.report), 'the next worker is told where the full text is');
    const synth = script.log.filter((c) => c.role === 'synth').pop().job.prompt;
    assert.ok(synth.includes('saved at ' + ta.report));
    assert.match(synth, /Do not report it as cut off/);
    assert.strictEqual(orch.taskDetail(ta.id).task.result.length, long.length);
    assert.deepStrictEqual(last(th).reports, [ta.report]);
    assert.ok(tb.startedAt >= ta.endedAt, 'the dependent task waited');
    // A single long result goes to the user whole, with its file.
    workers = { Solo: { text: long } };
    plans = [{ reply: 'One task.', tasks: [task('a', 'Solo', { kind: 'research' })] }];
    const run2 = await ask(th, 'solo');
    await over(run2);
    assert.strictEqual(last(th).text.length, long.length);
    assert.ok(last(th).report);
  });

  t('a worker\'s next step and blockers are lifted out', async () => {
    const th = orch.createThread();
    workers = { Render: { text: 'Rendered one video.\n\nNeeds you: Add your ElevenLabs key under Settings\n\n**Next step:** Render the second video the same way.' } };
    plans = [{ reply: 'On it.', tasks: [task('a', 'Render', { needs: 'files' })] }];
    await over(await ask(th, 'render'));
    const m = last(th);
    assert.strictEqual(m.next, 'Render the second video the same way.');
    assert.ok(!/Next step/.test(m.text));
    assert.strictEqual(th.needs[0].text, 'Add your ElevenLabs key under Settings');
  });

  t('worker and synthesis no-action notes preserve existing reminders and real requests', async () => {
    const previousHandler = script.handler;
    try {
      script.handler = (call) => call.role === 'synth' ? { text: 'PASS.\n\nNeeds you: No action needed.' } : previousHandler(call);
      for (const synthesize of [false, true]) {
        const th = orch.createThread();
        orch.editNeed(th.id, { text: 'Review the sample invoice' });
        orch.editNeed(th.id, { text: 'None.' }); // A manual reminder is not parser output.
        orch.editNeed(th.id, { id: th.needs[1].id, done: true });
        const existing = structuredClone(th.needs);
        workers = { Verify: { text: 'Verified.\nNeeds you: Nothing.\nNeeds you: Confirm the delivery date.' } };
        plans = [{ reply: 'Verify it.', synthesize, tasks: [task('a', 'Verify')] }];
        const run = await ask(th, 'verify'); await over(run);
        assert.strictEqual(run.status, 'done');
        assert.deepStrictEqual(th.needs.slice(0, 2), existing);
        assert.deepStrictEqual(th.needs.map((need) => need.text), ['Review the sample invoice', 'None.', 'Confirm the delivery date.']);
      }
    } finally { script.handler = previousHandler; }
  });

  t('commands at Edit files go to the agent with a sandboxed shell', async () => {
    const th = orch.createThread();
    workers = {};
    plans = [{ reply: 'Testing.', tasks: [task('a', 'Run tests', { needs: 'shell' })] }];
    const run = await ask(th, 'run the tests');
    await over(run);
    const c = callsFor('Run tests').pop();
    assert.deepStrictEqual([c.provider, c.job.access], ['codex', 'edit']);
    assert.match(orch._workers(run)[0].reason, /has to run commands/);
  });

  t('work that needs more access asks once, then proceeds', async () => {
    const th = orch.createThread();
    plans = [{ reply: 'Installing.', tasks: [task('a', 'Install schedule', { needs: 'system' })] }];
    const run = await ask(th, 'install it');
    await until(() => run.status === 'waiting', 'the run to wait for permission');
    assert.deepStrictEqual([run.approval.want, last(th).kind], ['full', 'approval']);
    assert.strictEqual(callsFor('Install schedule').length, 0, 'nothing ran yet');
    const r = await api('POST', `/api/runs/${run.id}/approve`, { choice: 'allow' });
    assert.strictEqual(r.status, 200);
    await over(run);
    const c = callsFor('Install schedule').pop();
    assert.strictEqual(th.access, 'full');
    assert.strictEqual(c.job.access, 'full');
    assert.notStrictEqual(c.provider, 'codex', 'ChatGPT stays inside the folder, so it is not picked');
    // Declining to widen access still runs it, at the level the thread has.
    const th2 = orch.createThread();
    plans = [{ reply: 'Installing.', tasks: [task('a', 'Install again', { needs: 'system' })] }];
    const run2 = await ask(th2, 'install it');
    await until(() => run2.status === 'waiting', 'the second run to wait');
    orch.approve(run2.id, 'limited');
    await over(run2);
    assert.deepStrictEqual([th2.access, callsFor('Install again').pop().job.access], ['', 'edit']);
    // And cancelling runs nothing.
    plans = [{ reply: 'Installing.', tasks: [task('a', 'Never runs', { needs: 'system' })] }];
    const run3 = await ask(th2, 'install it');
    await until(() => run3.status === 'waiting', 'the third run to wait');
    orch.approve(run3.id, 'cancel');
    await over(run3);
    assert.deepStrictEqual([run3.status, callsFor('Never runs').length], ['cancelled', 0]);
  });

  t('a new message can replace work in flight', async () => {
    const th = orch.createThread();
    workers = { 'Slow research': { delay: 600 }, 'New direction': {} };
    plans = [{ reply: 'Researching.', tasks: [task('a', 'Slow research', { kind: 'research' })] }];
    const run1 = await ask(th, 'research resorts beyond YouTube');
    await until(() => callsFor('Slow research').length === 1, 'the first worker to start');
    plans = [{ reply: 'Switching.', in_flight: 'stop', tasks: [task('a', 'New direction', { kind: 'research' })] }];
    const run2 = await ask(th, 'no, focus on YouTube only');
    await over(run2); await over(run1);
    assert.match(leadCalls().pop().job.prompt, /# Work in progress in this thread\n- "research resorts beyond YouTube"[^\n]*\[running[^\n]*Slow research/);
    assert.strictEqual(run1.status, 'cancelled');
    assert.ok(callsFor('Slow research')[0].cancelled);
    assert.ok(orch.messages(th.id).some((m) => /newer message replaces it/.test(m.text)));
  });

  t('or wait for it, and only one run writes in a folder at a time', async () => {
    const th = orch.createThread();
    workers = { 'First build': { delay: 250 }, 'Second build': {}, 'Third build': {}, 'Side research': {} };
    plans = [{ reply: 'Building.', tasks: [task('a', 'First build', { needs: 'files' })] }];
    const run1 = await ask(th, 'build one');
    await until(() => callsFor('First build').length === 1, 'the first build to start');
    plans = [{ reply: 'Queued.', in_flight: 'after', tasks: [task('a', 'Side research', { kind: 'research' })] }];
    const run2 = await ask(th, 'then research');
    plans = [{ reply: 'Also building.', in_flight: 'keep', tasks: [task('a', 'Second build', { needs: 'files' }), task('b', 'Third build', { needs: 'files' })] }];
    const run3 = await ask(th, 'build two and three');
    await until(() => orch._workers(run3).length === 2 && orch._workers(run3).every((x) => x.waiting), 'the later builds to wait');
    assert.strictEqual(orch._workers(run3)[0].waiting, 'earlier work in this folder');
    await over(run1); await over(run2); await over(run3);
    const first = callsFor('First build')[0];
    assert.ok(callsFor('Side research')[0].at >= first.endedAt, 'held until the earlier run finished');
    assert.ok(callsFor('Second build')[0].at >= first.endedAt, 'no two runs wrote at once');
    assert.ok(callsFor('Third build')[0].at >= first.endedAt);
  });

  t('a usage limit rests the plan until it lifts and hands the work on', async () => {
    const th = orch.createThread();
    orch.updateThread(th.id, { access: 'full' });
    let first = null;
    workers = { Pipeline: (call) => {
      if (!first) { first = call.provider; return { events: [{ t: 'text', text: 'Found three policy sources so far.' }, { t: 'file', path: 'notes.md', kind: 'add' }], error: 'You\'ve hit your 5-hour limit · resets in 3h 20m', errorKind: 'rate_limit' }; }
      return {};
    } };
    plans = [{ reply: 'Designing.', tasks: [task('a', 'Pipeline', { needs: 'files', difficulty: 4 })] }];
    const run = await ask(th, 'design the pipeline');
    await over(run);
    const calls = callsFor('Pipeline');
    assert.strictEqual(calls.length, 2);
    assert.notStrictEqual(calls[1].provider, first);
    const until3h = orch.state.cooldowns[first] - Date.now();
    assert.ok(until3h > 3.2 * 3600000 && until3h < 3.4 * 3600000, 'rests for as long as the message says, not a flat 30 minutes');
    assert.match(calls[1].job.prompt, /# An earlier attempt at this task[\s\S]*Found three policy sources so far\.[\s\S]*|notes\.md/);
    assert.ok(calls[1].job.prompt.includes('notes.md'));
    assert.strictEqual(run.status, 'done');
    // The lead is told who is resting, and the rest survives a restart on disk.
    assert.match(orch._capabilities(th), new RegExp(`is at its usage limit until`));
    orch.flush();
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).cooldowns[first] > Date.now());
    delete orch.state.cooldowns[first];
  });

  t('past tools are discovery suggestions; selected confirmed plugins enable their worker', async () => {
    const th = orch.createThread();
    connect(th, { id: 'vidiq', name: 'vidiq', kind: 'plugin', provider: 'codex' }, true);
    workers = { Keywords: { events: [{ t: 'tool', name: 'codex_apps.higgsfield.sandbox_exec', detail: '' }] } };
    plans = [{ reply: 'Checking keywords.', tasks: [task('a', 'Keywords', { kind: 'research', use: 'chatgpt', connections: ['vidiq'] })] }];
    await over(await ask(th, 'use vidiq'));
    assert.strictEqual(callsFor('Keywords')[0].provider, 'codex', 'research normally goes to Grok; "use" sent it to ChatGPT');
    assert.strictEqual(callsFor('Keywords')[0].job.lean, false, 'its connected apps stay switched on');
    assert.deepStrictEqual(orch.apps().codex.sort(), ['higgsfield', 'vidiq']);
    assert.match(orch._capabilities(th), /vidiq: vidiq; plugin; ready/);
    assert.ok(!orch._capabilities(th).includes('higgsfield'));
    assert.ok(orch.connectionView().discovered.some((c) => c.name === 'higgsfield'));
  });

  t('stored keys reach only workers that run commands, and never the lead', async () => {
    const r = await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: 'sk-test' });
    assert.deepStrictEqual(r.body.keys, ['ELEVENLABS_API_KEY']);
    assert.strictEqual((await api('PUT', '/api/keys', { name: 'OPENAI_API_KEY', value: 'x' })).status, 400);
    const th = orch.createThread();
    workers = {};
    connect(th, { id: 'voice', name: 'Voice service', kind: 'key', keyRef: 'ELEVENLABS_API_KEY' });
    plans = [{ reply: 'Go.', tasks: [task('a', 'Voiceover', { needs: 'shell', connections: ['voice'] }), task('b', 'Read up', { kind: 'research' })] }];
    await over(await ask(th, 'make a voiceover'));
    assert.deepStrictEqual(callsFor('Voiceover')[0].job.env, { ELEVENLABS_API_KEY: 'sk-test' });
    assert.strictEqual(callsFor('Read up')[0].job.env, undefined);
    const lead = leadCalls().pop().job;
    assert.ok(lead.prompt.includes('ELEVENLABS_API_KEY') && !lead.prompt.includes('sk-test') && lead.env === undefined);
    assert.ok(!JSON.stringify(orch.snapshot()).includes('sk-test'));
    await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: '' });
  });

  t('lead proposals persist pending connections without enabling them or a project', async () => {
    const th = orch.createThread();
    const request = { name: 'Example service', kind: 'key', keyRef: 'EXAMPLE_SERVICE_KEY', setup: 'Enter a key on the hub.' };
    plans = [{ reply: 'Complete service setup.', connection_requests: [request] }];
    await over(await ask(th, 'use the example service'));
    const record = cfg.connections.find((c) => c.name === 'Example service');
    assert.ok(record && record.enabled === false);
    assert.deepStrictEqual(th.connections, []);
    assert.ok(th.needs.some((n) => n.text.includes('Example service')));
    assert.deepStrictEqual(th.needs.find((n) => n.text.includes('Example service')).source.connections, [record.id]);
    assert.ok(config.load().connections.some((c) => c.id === record.id));
    const count = cfg.connections.length;
    plans = [{ reply: 'Still needs setup.', connection_requests: [request] }];
    await over(await ask(th, 'try again'));
    assert.strictEqual(cfg.connections.length, count);
    assert.strictEqual(th.needs.filter((n) => n.source?.connections.includes(record.id)).length, 1, 'repeated proposals update their own reminder');
    plans = [{ reply: 'Invalid request.', connection_requests: [{ ...request, value: 'must-never-be-saved' }] }];
    await over(await ask(th, 'invalid metadata'));
    assert.ok(!JSON.stringify(cfg).includes('must-never-be-saved'));
    assert.ok(th.needs.some((n) => n.text.includes('unsupported fields')));
  });

  t('schedules: next times, firing, and proposals from the lead', async () => {
    const at = (s) => new Date(s).getTime();
    assert.strictEqual(sched.nextTime({ repeat: 'day', at: '08:00' }, at('2026-11-11T07:00:00')), at('2026-11-11T08:00:00'));
    assert.strictEqual(sched.nextTime({ repeat: 'day', at: '08:00' }, at('2026-11-11T08:00:00')), at('2026-11-12T08:00:00'));
    assert.strictEqual(sched.nextTime({ repeat: 'weekday', at: '09:30' }, at('2026-11-13T10:00:00')), at('2026-11-16T09:30:00'), 'Friday rolls to Monday');
    assert.strictEqual(sched.nextTime({ repeat: 'week', at: '18:00', dow: 0 }, at('2026-11-11T12:00:00')), at('2026-11-15T18:00:00'));
    assert.strictEqual(sched.nextTime({ repeat: 'hours', hours: 6 }, 1000), 1000 + 6 * 3600000);
    assert.strictEqual(sched.nextTime({ repeat: 'once', date: '2026-11-10', at: '08:00' }, at('2026-11-11T12:00:00')), null);
    assert.strictEqual(sched.describe({ repeat: 'weekday', at: '09:30' }), 'Weekdays at 9:30 AM');

    const th = orch.createThread();
    const made = (await api('POST', '/api/schedules', { threadId: th.id, text: 'Draft today\'s Short', repeat: 'day', at: '08:00' })).body;
    assert.ok(made.enabled && made.nextAt > Date.now());
    plans = [{ reply: 'Drafted.', tasks: [] }];
    orch._tick(made.nextAt + 1000);
    await until(() => orch.messages(th.id).length >= 2, 'the scheduled run');
    const msgs = orch.messages(th.id);
    assert.deepStrictEqual([msgs[0].text, msgs[0].scheduled], ['Draft today\'s Short', true]);
    assert.match(leadCalls().pop().job.prompt, /sent automatically by a schedule/);
    assert.ok(orch.state.schedules[made.id].nextAt > made.nextAt, 'moved to the next day');
    await until(() => orch.state.runs[orch.state.schedules[made.id].lastRunId].status === 'done', 'it to finish');

    plans = [{ reply: 'I can post daily at 8.', tasks: [], schedule: { prompt: 'Post today\'s Short', every: 'day', at: '08:00' } }];
    await over(await ask(th, 'post one every day'));
    const proposed = orch.state.schedules[last(th).scheduleId];
    assert.deepStrictEqual([proposed.enabled, proposed.proposed, proposed.nextAt], [false, true, null], 'waits for the user to turn it on');
    const on = (await api('PATCH', `/api/schedules/${proposed.id}`, { enabled: true })).body;
    assert.ok(on.enabled && on.nextAt && !on.proposed);
    await api('DELETE', `/api/schedules/${made.id}`);
    assert.strictEqual(orch.state.schedules[made.id], undefined);
  });

  t('files: listing, previews with seeking, uploads, and no way out of the folder', async () => {
    const th = orch.createThread();
    const up = await api('POST', `/api/threads/${th.id}/upload?name=${encodeURIComponent('../../evil name.txt')}`, Buffer.from('0123456789'), { 'Content-Type': 'text/plain' });
    assert.deepStrictEqual([up.status, up.body.path, up.body.size], [200, 'uploads/evil name.txt', 10]);
    assert.ok(fs.existsSync(path.join(ws, th.id, 'uploads', 'evil name.txt')));
    const again = await api('POST', `/api/threads/${th.id}/upload?name=evil%20name.txt`, Buffer.from('x'), { 'Content-Type': 'application/octet-stream' });
    assert.strictEqual(again.body.path, 'uploads/evil name-2.txt');
    const ls = await api('GET', `/api/threads/${th.id}/files?dir=uploads`);
    assert.deepStrictEqual(ls.body.entries.map((e) => [e.name, e.kind]), [['evil name-2.txt', 'text'], ['evil name.txt', 'text']]);
    const part = await api('GET', `/api/threads/${th.id}/file?path=${encodeURIComponent('uploads/evil name.txt')}`, undefined, { Range: 'bytes=2-5' });
    assert.deepStrictEqual([part.status, String(part.body), part.headers.get('content-range')], [206, '2345', 'bytes 2-5/10']);
    for (const bad of ['../../../etc/hosts', '/etc/hosts', 'uploads/../../x']) {
      const r = await api('GET', `/api/threads/${th.id}/file?path=${encodeURIComponent(bad)}`);
      assert.ok(r.status === 400 || r.status === 404, `${bad} -> ${r.status}`);
      assert.ok(!/localhost/.test(String(r.body)), 'no file content came back');
    }
    fs.symlinkSync('/etc', path.join(ws, th.id, 'sneaky'));
    assert.strictEqual((await api('GET', `/api/threads/${th.id}/file?path=sneaky/hosts`)).status, 400, 'symlinks cannot lead out');
    fs.writeFileSync(path.join(ws, th.id, 'page.html'), '<script>1</script>');
    assert.match((await api('GET', `/api/threads/${th.id}/file?path=page.html`)).headers.get('content-security-policy'), /sandbox/);
    // An attachment is named to the lead.
    plans = [{ reply: 'Seen.', tasks: [] }];
    await over(await ask(th, '', { files: ['uploads/evil name.txt'] }));
    assert.match(leadCalls().pop().job.prompt, /Files the user attached[\s\S]*- uploads\/evil name\.txt/);
    assert.match(leadCalls().pop().job.prompt, /Files, newest first:[\s\S]*uploads\/evil name/);
    assert.strictEqual(files.safeJoin('/a/b', '../c'), null);
  });

  t('node HTTP polling retains commands until the node acknowledges them', async () => {
    const headers = { Authorization: `Bearer ${cfg.token}` };
    const hello = await api('POST', '/api/node/hello', { name: 'delivery-test', commandAcks: true }, headers);
    assert.strictEqual(hello.status, 200);
    const id = hello.body.id;
    const m = orch.machines.get(id);
    try {
      orch._queue(m, { type: 'refresh' });
      const poll = async (ack) => {
        const r = await api('POST', '/api/node/poll', { id, ack, commandSession: hello.body.commandSession }, headers);
        assert.strictEqual(r.status, 200);
        return r.body.commands.map((c) => c.seq);
      };
      assert.deepStrictEqual(await poll(0), [1]);
      assert.deepStrictEqual(await poll(0), [1]);
      orch._queue(m, { type: 'refresh' });
      assert.deepStrictEqual(await poll(1), [2], 'The HTTP route must pass the acknowledgment to the hub');
      const stale = await api('POST', '/api/node/poll', { id, ack: 2, commandSession: 'old-session' }, headers);
      assert.strictEqual(stale.status, 410);
      assert.deepStrictEqual(m.queue.map((c) => c.seq), [2]);
    } finally { orch.machines.delete(id); }
  });

  t('the web endpoints refuse strangers and other sites', async () => {
    // fetch() will not send a made-up Host header, so this one goes out by hand.
    const evil = await new Promise((resolve, reject) => require('http').get({ host: '127.0.0.1', port: server.address().port, path: '/api/state', headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
    assert.strictEqual(evil, 403);
    assert.strictEqual((await api('POST', '/api/threads', {}, { Origin: 'http://evil.example' })).status, 403);
    assert.strictEqual((await api('POST', '/api/threads', 'x=1', { 'Content-Type': 'text/plain' })).status, 415);
    const snap = (await api('GET', '/api/state')).body;
    assert.ok(snap.threads.length && snap.hub.version && !JSON.stringify(snap).includes('test-token'));
    assert.strictEqual(snap.threads.find((x) => x.id === 'th_old').messages, undefined, 'message text is fetched per thread');
    const d = (await api('GET', '/api/threads/th_old')).body;
    assert.ok(d.messages.length >= 3 && d.runs.length === 2 && d.tasks.every((x) => x.result === undefined));
    assert.strictEqual((await api('GET', '/api/tasks/t_old')).body.task.result.length, 3000);
    const rot = (await api('POST', '/api/token', {})).body;
    assert.ok(rot.url.includes('token=') && !rot.url.includes('test-token') && cfg.token !== 'test-token');
    assert.strictEqual((await api('POST', '/api/restart', {})).status, 409, 'only a hub run by the login service restarts itself');
  });

  t('a follow-up goes back to the same worker, with its session', async () => {
    const th = orch.createThread();
    workers = { 'Write scripts': { events: [{ t: 'session', id: 'sess-42' }] }, 'Fix two scripts': {} };
    plans = [{ reply: 'Writing.', tasks: [task('a', 'Write scripts', { kind: 'writing', needs: 'files' })] }];
    const run = await ask(th, 'write the scripts');
    await over(run);
    const first = orch._workers(run)[0];
    assert.deepStrictEqual([first.session.id, first.session.provider], ['sess-42', callsFor('Write scripts')[0].provider]);
    plans = [{ reply: 'Fixing.', tasks: [task('a', 'Fix two scripts', { kind: 'code', needs: 'files', continue: first.ref })] }];
    await over(await ask(th, 'fix the two that failed'));
    assert.match(leadCalls().pop().job.prompt, new RegExp(`# Earlier workers[^\\n]*\\n- ${first.ref} · Write scripts`));
    const again = callsFor('Fix two scripts')[0];
    assert.deepStrictEqual([again.provider, again.job.resume], [first.provider, 'sess-42'], 'same agent, same session, even though code would normally route elsewhere');
    // A session that will not reopen falls back to a fresh start that is told what was done.
    let n = 0;
    workers['Fix again'] = () => (n++ ? {} : { error: 'No conversation found with session ID sess-42' });
    plans = [{ reply: 'Fixing.', tasks: [task('a', 'Fix again', { needs: 'files', continue: first.ref })] }];
    const run3 = await ask(th, 'once more');
    await over(run3);
    const calls = callsFor('Fix again');
    assert.deepStrictEqual([calls.length, calls[0].job.resume, calls[1].job.resume, calls[1].provider, run3.status], [2, 'sess-42', undefined, first.provider, 'done']);
    assert.match(calls[1].job.prompt, /# The earlier work this follows up on[\s\S]*Result of Write scripts/);
  });

  t('commands refused for lack of access can be allowed and run again with one tap', async () => {
    const th = orch.createThread();
    let n = 0;
    workers = { 'Build app': () => (n++ ? {} : { text: 'Built it, but could not run the tests.', events: [{ t: 'tool-error', detail: 'This Bash command contains multiple operations. The following part requires approval: python3 -m unittest' }] }) };
    plans = [{ reply: 'Building.', tasks: [task('a', 'Build app', { needs: 'files' })] }];
    const run = await ask(th, 'build it');
    await over(run);
    assert.deepStrictEqual([last(th).blocked.want, last(th).blocked.count], ['full', 1]);
    assert.strictEqual((await api('POST', `/api/runs/${run.id}/escalate`, {})).status, 200);
    await over(run);
    assert.deepStrictEqual([th.access, callsFor('Build app').length, callsFor('Build app')[1].job.access, last(th).blocked], ['full', 2, 'full', undefined]);
  });

  t('an answer that is not readable JSON is asked for once more', async () => {
    const th = orch.createThread();
    plans = ['{"title": "A", "tasks": [ {"id": ', { reply: 'Second time lucky.', tasks: [] }];
    await over(await ask(th, 'hello'));
    assert.strictEqual(last(th).text, 'Second time lucky.');
    assert.match(leadCalls().pop().job.prompt, /could not be read as JSON/);
  });

  t('bare JSON answers get format-aware recovery and exact delivery', async () => {
    const th = orch.createThread();
    const answer = JSON.stringify({ audience: 'beginners', days: 30, notes: 'Keep "quotes" and line\nbreaks.' }, null, 2);
    const before = leadCalls().length;
    plans = [answer, { reply: answer, tasks: [] }];
    const run = await ask(th, 'Return only the accepted specification as JSON.');
    await over(run);
    assert.strictEqual(run.status, 'done');
    assert.strictEqual(last(th).text, answer);
    assert.strictEqual(leadCalls().length - before, 2);
    assert.strictEqual(orch._workers(run).length, 0);
    const retry = leadCalls().at(-1).job;
    assert.match(retry.system, /separate from the user's deliverable/);
    assert.match(retry.prompt, /contains JSON but is missing or has invalid Switchboard control fields/);
    assert.match(retry.prompt, /"reply" as a string and "tasks" as an array/);
    assert.doesNotMatch(retry.prompt, /could not be read as JSON/);
  });

  t('repeated unwrapped JSON stays failed without applying embedded actions', async () => {
    const th = orch.createThread();
    const bare = { answer: 'ready', schedule: { prompt: 'Do not schedule this', every: 'day' }, in_flight: 'stop', notes: 'Do not save this' };
    const before = Object.keys(orch.state.schedules || {}).length;
    plans = [bare, bare];
    const run = await ask(th, 'Return a JSON answer.');
    await over(run);
    assert.strictEqual(run.status, 'failed');
    assert.strictEqual(last(th).failureKind, 'invalid-plan');
    assert.strictEqual(orch._workers(run).length, 0);
    assert.notStrictEqual(th.notes, bare.notes);
    assert.strictEqual(Object.keys(orch.state.schedules || {}).length, before);
  });

  t('a lane can be proven with a one-line test', async () => {
    const before = script.handler;
    script.handler = (call) => (/READY/.test(call.job.prompt) ? { text: 'READY' } : before(call));
    const r = (await api('POST', '/api/providers/grok/test', {})).body;
    script.handler = before;
    assert.deepStrictEqual([r.ok, r.text], [true, 'READY']);
    assert.strictEqual((await api('POST', '/api/providers/nope/test', {})).status, 400);
  });

  t('thumbs up and down nudge who gets that kind of work', async () => {
    const th = orch.createThread();
    workers = {};
    plans = [{ reply: 'Writing.', tasks: [task('a', 'Write copy', { kind: 'writing' })] }];
    const run = await ask(th, 'write copy');
    await over(run);
    const who = callsFor('Write copy')[0].provider;
    await api('POST', `/api/runs/${run.id}/feedback`, { v: -1 });
    assert.deepStrictEqual(orch.state.scores.writing[who], { up: 0, down: 1 });
    assert.strictEqual(last(th).feedback, -1);
    await api('POST', `/api/runs/${run.id}/feedback`, { v: 1 });
    assert.deepStrictEqual(orch.state.scores.writing[who], { up: 1, down: 0 }, 'changing your mind replaces the old vote');
    const ctx = { ...orch._ctx(), scores: { writing: { claude: { up: 0, down: 6 } } } };
    assert.notStrictEqual(route({ kind: 'writing', difficulty: 3 }, ctx).provider, 'claude');
    delete orch.state.scores.writing;
  });

  t('Muse stays off until it is switched on, and never leads', async () => {
    const ctx = orch._ctx();
    assert.ok(ctx.machines[0].catalog.muse.installed);
    assert.strictEqual(route({ kind: 'code', difficulty: 3, pin: { provider: 'muse' } }, ctx).provider, 'muse', 'you can still pick it by hand');
    assert.ok(!orch._readyProviders().includes('muse'));
    config.applyPatch(cfg, { muse: { enabled: true }, strengths: { code: { muse: 10 } } });
    assert.strictEqual(route({ kind: 'code', difficulty: 3, access: 'edit', needs: 'files' }, orch._ctx()).provider, 'muse');
    assert.notStrictEqual(route({ kind: 'code', difficulty: 3, access: 'read', strictRead: true }, orch._ctx()).provider, 'muse', 'not in a read-only thread');
    config.applyPatch(cfg, { strengths: { plan: { muse: 10 } } });
    assert.notStrictEqual(route({ kind: 'plan', difficulty: 2 }, orch._ctx()).provider, 'muse');
    config.applyPatch(cfg, { muse: { enabled: false } });
  });

  t('a step can be handed to the Muse app, and its saved report brings the work on', async () => {
    const th = orch.createThread();
    connect(th, { id: 'muse-gui', name: 'Muse', kind: 'app', app: 'muse-app' });
    workers = { 'Write the caption': { text: 'Caption: Glowing waves!' }, 'Log the upload': (call) => ({ text: /Uploaded as private: https:\/\/youtu\.be\/abc/.test(call.job.prompt) ? 'logged' : 'the report did not arrive' }) };
    plans = [{ reply: 'Handing the upload to Muse.', tasks: [
      task('a', 'Write the caption', { kind: 'writing' }),
      task('b', 'Upload the Short', { use: 'muse-app', connections: ['muse-gui'], needs: 'system', prompt: 'Upload shorts/final.mp4 to YouTube Studio as a private video.', depends_on: ['a'] }),
      task('c', 'Log the upload', { depends_on: ['b'] }),
    ] }];
    const run = await ask(th, 'upload it');
    const tb = () => Object.values(orch.state.tasks).find((x) => x.runId === run.id && x.title === 'Upload the Short');
    await until(() => tb() && tb().status === 'handoff', 'the hand-off to be waiting');
    assert.strictEqual(run.status, 'working', 'no access question: it runs in the user\'s own app');
    assert.strictEqual(callsFor('Upload the Short').length, 0, 'no agent is started for it');
    assert.match(leadCalls().pop().job.prompt, /Handoff use: muse-app/);
    const brief = orch.taskDetail(tb().id).task.prompt;
    assert.match(brief, /^Upload shorts\/final\.mp4/);
    assert.match(brief, /Caption: Glowing waves!/);
    assert.match(brief, /save a short report[\s\S]*handoffs\/w\d+-upload-the-short-handoff_[a-f0-9]+\.md/);
    const o = await api('POST', `/api/tasks/${tb().id}/handoff`, { action: 'open' });
    assert.deepStrictEqual([o.status, o.body.ok], [200, true]);
    assert.strictEqual(o.body.prompt, brief, 'only the validated brief is returned for copying');
    assert.ok(tb().handoff.openedAt);
    // Muse saves its report where the brief said; the hub notices once it has stopped changing.
    const file = path.join(orch.root(th), tb().handoff.report);
    fs.writeFileSync(file, 'Uploaded as private: https://youtu.be/abc');
    orch._tick();
    assert.strictEqual(tb().status, 'handoff', 'a report still being written is left alone');
    const past = new Date(Date.now() - 10000);
    fs.utimesSync(file, past, past);
    orch._tick();
    await over(run);
    assert.deepStrictEqual([tb().status, tb().report], ['done', tb().handoff.report]);
    assert.strictEqual(last(th).text, 'logged');
  });

  t('a hand-off also takes a pasted reply, can be skipped, and outlives a restart', async () => {
    const th = orch.createThread();
    workers = {};
    connect(th, { id: 'chatgpt-gui', name: 'ChatGPT', kind: 'app', app: 'chatgpt-app' });
    connect(th, { id: 'muse-gui', name: 'Muse', kind: 'app', app: 'muse-app' });
    const first = (r) => Object.values(orch.state.tasks).find((x) => x.runId === r.id && x.role === 'worker');
    plans = [{ reply: 'Over to you.', tasks: [task('a', 'Ask ChatGPT what it remembers', { use: 'ChatGPT app', connections: ['chatgpt-gui'] })] }];
    let run = await ask(th, 'ask it');
    await until(() => first(run) && first(run).status === 'handoff', 'the hand-off to be waiting');
    assert.strictEqual(first(run).handoff.name, 'ChatGPT');
    assert.strictEqual((await api('POST', `/api/tasks/${first(run).id}/handoff`, { action: 'done', text: 'It remembers the Example Studio.' })).status, 200);
    await over(run);
    assert.strictEqual(last(th).text, 'It remembers the Example Studio.');
    assert.strictEqual((await api('POST', `/api/tasks/${first(run).id}/handoff`, { action: 'done', text: 'again' })).status, 409, 'only while it is waiting');

    plans = [{ reply: 'Over to you.', tasks: [task('a', 'Send the invite', { use: 'muse-app', connections: ['muse-gui'] }), task('b', 'After the invite', { depends_on: ['a'] })] }];
    run = await ask(th, 'send it');
    await until(() => first(run) && first(run).status === 'handoff', 'the second hand-off to be waiting');
    orch.flush();
    const again = new Orchestrator(config.load());          // the hub restarts while it waits on you
    assert.strictEqual(again.state.runs[run.id].status, 'working');
    assert.deepStrictEqual(again.state.tasks[first(run).id].handoff, first(run).handoff, 'the same attempt and report path survive restart');
    assert.deepStrictEqual(again.state.runs[run.id].taskIds.map((i) => again.state.tasks[i]).filter((x) => x.role === 'worker').map((x) => x.status), ['handoff', 'queued']);
    again.shutdown();
    await api('POST', `/api/tasks/${first(run).id}/handoff`, { action: 'skip' });
    await over(run);
    assert.strictEqual(run.status, 'failed');
    assert.match(last(th).text, /None of the tasks finished[\s\S]*You skipped this step/);
  });

  t('connected shell work requests access for its exact provider and Mac', async () => {
    const th = orch.createThread({ access: 'edit' });
    connect(th, { id: 'grok-shell', name: 'Grok tools', kind: 'plugin', provider: 'grok' }, true);
    plans = [{ reply: 'Using the selected tools.', tasks: [task('a', 'Connected shell', { needs: 'shell', connections: ['grok-shell'] })] }];
    const run = await ask(th, 'run the selected tool');
    await until(() => run.status === 'waiting', 'connection-specific permission');
    assert.strictEqual(run.approval.want, 'full', 'Grok shell cannot use another provider\'s edit permission');
    assert.strictEqual(callsFor('Connected shell').length, 0);
    assert.match(last(th).text, /Full auto in this project/);
    await api('POST', `/api/runs/${run.id}/approve`, { choice: 'allow' });
    await over(run);
    assert.deepStrictEqual([callsFor('Connected shell')[0].provider, callsFor('Connected shell')[0].job.access], ['grok', 'full']);

    const impossible = orch.createThread({ access: 'edit' });
    connect(impossible, { id: 'codex-system', name: 'ChatGPT tools', kind: 'plugin', provider: 'codex' }, true);
    plans = [{ reply: 'Checking setup.', tasks: [task('a', 'Impossible system connection', { needs: 'system', connections: ['codex-system'] })] }];
    const failed = await ask(impossible, 'use system access');
    await over(failed);
    assert.strictEqual(failed.status, 'failed');
    assert.strictEqual(failed.approval, undefined, 'Full auto cannot make this selected provider support system access');
    assert.strictEqual(callsFor('Impossible system connection').length, 0);
    assert.match(orch._workers(failed)[0].error, /configured provider and computer/);

    const recovery = orch.createThread({ access: 'edit' });
    connect(recovery, { id: 'grok-recovery', name: 'Grok recovery', kind: 'plugin', provider: 'grok' });
    plans = [{ reply: 'Waiting for setup.', tasks: [
      task('a', 'Repaired Grok shell', { needs: 'shell', connections: ['grok-recovery'] }),
      task('b', 'After repaired shell', { depends_on: ['a'] }),
      task('c', 'Unrelated completed work'),
    ] }];
    const recovered = await ask(recovery, 'recover after setup');
    await over(recovered);
    const blocked = orch._workers(recovered).find((t) => t.title === 'Repaired Grok shell');
    assert.strictEqual(blocked.status, 'failed');
    assert.strictEqual(callsFor('Unrelated completed work').length, 1);
    connect(recovery, { id: 'grok-recovery', name: 'Grok recovery', kind: 'plugin', provider: 'grok' }, true);
    assert.strictEqual((await api('POST', `/api/tasks/${blocked.id}/retry`, {})).status, 200);
    assert.deepStrictEqual([recovered.status, recovered.approval.want, recovery.access], ['waiting', 'full', 'edit']);
    assert.strictEqual(callsFor('Repaired Grok shell').length, 0, 'setup repair does not grant permission');
    await api('POST', `/api/runs/${recovered.id}/approve`, { choice: 'allow' });
    await over(recovered);
    assert.strictEqual(blocked.status, 'done');
    assert.strictEqual(callsFor('After repaired shell').length, 1);
    assert.strictEqual(callsFor('Unrelated completed work').length, 1, 'retry preserves unaffected work');
    assert.strictEqual(recovery.needs.find((n) => n.source?.taskId === blocked.id).done, true);
  });

  t('simultaneous setup failures publish one final answer and notice per attempt', async () => {
    const th = orch.createThread();
    let notices = 0;
    const onNotice = (msg) => { if (msg.type === 'notice' && msg.threadId === th.id) notices++; };
    orch.on('broadcast', onNotice);
    try {
      plans = [{ reply: 'Checking two tools.', tasks: [
        task('a', 'Missing Claude tool', { kind: 'research', use: 'claude' }),
        task('b', 'Missing ChatGPT tool', { kind: 'research', use: 'chatgpt' }),
      ] }];
      const sent = await api('POST', `/api/threads/${th.id}/messages`, { text: 'Use both tools' });
      assert.strictEqual(sent.status, 200);
      const run = orch.state.runs[sent.body.run.id];
      const finals = () => orch.messages(th.id).filter((m) => m.runId === run.id && m.role === 'lead' && !['plan', 'approval'].includes(m.kind));
      await over(run);
      await sleep(10); // allow all in-flight slot cleanup callbacks to settle
      assert.strictEqual(run.status, 'failed');
      assert.ok(orch._workers(run).every((w) => w.status === 'failed' && /matching selected/.test(w.error)));
      assert.deepStrictEqual([finals().length, notices], [1, 1]);
      assert.match(finals()[0].text, /Missing Claude tool[\s\S]*Missing ChatGPT tool/);

      // A manual retry is a new completion, even when setup is still missing.
      const worker = orch._workers(run)[0];
      assert.strictEqual((await api('POST', `/api/tasks/${worker.id}/retry`, {})).status, 200);
      await over(run);
      await sleep(10);
      assert.strictEqual(run.status, 'failed');
      assert.deepStrictEqual([finals().length, notices], [2, 2]);
    } finally { orch.off('broadcast', onNotice); }
  });

  t('failed setup can be repaired and retried without clearing manual reminders', async () => {
    const th = orch.createThread({ access: 'edit' });
    connect(th, { id: 'repair-key', name: 'Repair key', kind: 'key', keyRef: 'REPAIR_TEST_KEY' });
    plans = [{ reply: 'Checking the service.', tasks: [task('a', 'Repair service', { needs: 'shell', connections: ['repair-key'] })] }];
    const run = await ask(th, 'use the service');
    await over(run);
    const worker = orch._workers(run)[0];
    const need = th.needs.find((n) => n.source?.taskId === worker.id);
    assert.ok(need && !need.done);
    assert.deepStrictEqual(need.source.connections, ['repair-key']);
    th.needs.push({ id: 'manual-setup-reminder', text: need.text, done: false });
    // Checking a reminder is a checklist operation, not permission to launch work.
    orch.editNeed(th.id, { id: need.id, done: true });
    assert.strictEqual(callsFor('Repair service').length, 0);
    orch.editNeed(th.id, { id: need.id, done: false });
    config.setKey('REPAIR_TEST_KEY', 'synthetic-test-only');
    assert.strictEqual((await api('POST', `/api/tasks/${worker.id}/retry`, { effort: 'high' })).status, 200);
    await over(run);
    assert.strictEqual(worker.status, 'done');
    assert.strictEqual(callsFor('Repair service')[0].job.effort, 'high', 'Best fit retains an effort-only retry');
    assert.strictEqual(worker.pin.provider, undefined);
    assert.strictEqual(need.done, true);
    assert.strictEqual(th.needs.find((n) => n.id === 'manual-setup-reminder').done, false);
  });

  t('past one-time schedule saves and enables fail atomically with useful errors', async () => {
    const th = orch.createThread();
    assert.deepStrictEqual([th.title, th.titled], ['New project', false]);
    const beforeIds = Object.keys(orch.state.schedules);
    const past = { threadId: th.id, text: 'Past one-off', repeat: 'once', date: '2001-01-01', at: '08:00' };
    const rejected = await api('POST', '/api/schedules', past);
    assert.strictEqual(rejected.status, 400);
    assert.match(rejected.body.fields.date, /future date and time.*hub computer/);
    assert.deepStrictEqual(Object.keys(orch.state.schedules), beforeIds);
    const future = new Date(); future.setDate(future.getDate() + 2);
    const date = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, '0')}-${String(future.getDate()).padStart(2, '0')}`;
    const made = (await api('POST', '/api/schedules', { ...past, date })).body;
    assert.ok(made.enabled && made.nextAt > Date.now());
    orch.flush();
    const diskBefore = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).schedules[made.id];
    const update = await api('PATCH', `/api/schedules/${made.id}`, { date: past.date, text: 'Must not persist' });
    assert.strictEqual(update.status, 400);
    assert.deepStrictEqual(orch.state.schedules[made.id], made);
    orch.flush();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).schedules[made.id], diskBefore);
    const saved = (await api('POST', '/api/schedules', { ...past, enabled: false })).body;
    assert.deepStrictEqual([saved.enabled, saved.nextAt], [false, null]);
    assert.strictEqual((await api('PATCH', `/api/schedules/${saved.id}`, { enabled: true })).status, 400);
    assert.strictEqual(orch.state.schedules[saved.id].enabled, false);
    assert.strictEqual((await api('POST', '/api/schedules', { ...past, date: '2099-02-31' })).status, 400, 'invalid calendar dates cannot silently roll over');
    assert.strictEqual(sched.nextTime({ repeat: 'once', date: '2099-02-31', at: '08:00' }), null);
    await api('DELETE', `/api/schedules/${made.id}`);
    await api('DELETE', `/api/schedules/${saved.id}`);
  });

  t('a skipped handoff retry ignores a late report from the old attempt', async () => {
    const th = orch.createThread();
    connect(th, { id: 'handoff-retry', name: 'Retry app', kind: 'app', app: 'muse-app' });
    plans = [{ reply: 'Handing over.', tasks: [task('a', 'Retry app step', { use: 'muse-app', connections: ['handoff-retry'] })] }];
    const run = await ask(th, 'prepare the brief');
    await until(() => orch._workers(run)[0]?.status === 'handoff', 'first handoff');
    const worker = orch._workers(run)[0];
    const old = { ...worker.handoff };
    await api('POST', `/api/tasks/${worker.id}/handoff`, { action: 'skip' });
    await over(run);
    await api('POST', `/api/tasks/${worker.id}/retry`, {});
    await until(() => worker.status === 'handoff', 'retry handoff');
    assert.notStrictEqual(worker.handoff.attempt, old.attempt);
    assert.notStrictEqual(worker.handoff.report, old.report);
    const oldFile = path.join(orch.root(th), old.report);
    const currentFile = path.join(orch.root(th), worker.handoff.report);
    const past = new Date(Date.now() - 10000);
    fs.writeFileSync(oldFile, 'Late output from the abandoned brief'); fs.utimesSync(oldFile, past, past);
    orch._checkHandOffs();
    assert.strictEqual(worker.status, 'handoff');
    fs.writeFileSync(currentFile, 'Current attempt complete'); fs.utimesSync(currentFile, past, past);
    orch._checkHandOffs();
    await over(run);
    assert.strictEqual(orch.body(worker.id).result, 'Current attempt complete');
  });

  t('capacity updates wake queued leads and lowering the cap lets active jobs finish', async () => {
    const originalExecute = orch._execute;
    const originalMax = cfg.maxParallel;
    const jobs = [];
    const runs = [];
    orch._execute = (_machine, _id, job) => {
      let resolve;
      const done = new Promise((r) => { resolve = r; });
      jobs.push({ job, resolve });
      return { done, cancel: () => resolve({ ok: false, cancelled: true }) };
    };
    try {
      assert.strictEqual((await api('PUT', '/api/config', { maxParallel: 1 })).status, 200);
      for (let i = 0; i < 3; i++) runs.push(await ask(orch.createThread(), `Capacity request ${i}`));
      assert.deepStrictEqual([jobs.length, orch.handles.size, orch.slotWaiters.size], [1, 1, 2]);
      orch.flush();
      const recovered = new Orchestrator(config.load());
      assert.strictEqual(recovered.state.runs[runs[1].id].status, 'failed', 'queued planning is explained as interrupted after restart');
      recovered.shutdown();
      assert.strictEqual((await api('PUT', '/api/config', { maxParallel: 2 })).status, 200);
      await until(() => jobs.length === 2, 'new capacity to admit the second lead');
      assert.strictEqual((await api('PUT', '/api/config', { maxParallel: 1 })).status, 200);
      assert.strictEqual(orch.handles.size, 2, 'lowering the limit does not interrupt existing jobs');
      assert.strictEqual((await api('POST', '/api/providers/claude/test', {})).status, 423);
      jobs[0].resolve({ ok: true, text: JSON.stringify({ reply: 'First complete' }) });
      await over(runs[0]);
      assert.strictEqual(jobs.length, 2, 'no new admission while the lower limit is full');
      jobs[1].resolve({ ok: true, text: JSON.stringify({ reply: 'Second complete' }) });
      await until(() => jobs.length === 3, 'last lead after capacity is freed');
      jobs[2].resolve({ ok: true, text: JSON.stringify({ reply: 'Third complete' }) });
      await over(runs[2]);
      assert.deepStrictEqual([orch.handles.size, orch.slots.size, orch.slotWaiters.size], [0, 0, 0]);
    } finally {
      for (const run of runs) orch.cancelRun(run.id);
      await sleep(10);
      orch._execute = originalExecute;
      await api('PUT', '/api/config', { maxParallel: originalMax });
    }
  });

  t('everything is still there after a restart, and saving stays small', async () => {
    const th = orch.createThread({ strengths: { code: { claude: 0, codex: 10 } } });
    workers = { Keep: { text: 'kept result '.repeat(300) } };
    plans = [{ reply: 'Keeping.', goal: 'Stay put', tasks: [task('a', 'Keep', { needs: 'files' })] }];
    const run = await ask(th, 'keep this');
    await over(run);
    orch.shutdown();
    const disk = fs.readFileSync(path.join(home, 'state.json'), 'utf8');
    assert.ok(!disk.includes('kept result') && !/"(prompt|result|brief)":/.test(disk), 'state.json holds no message or result text');
    const again = new Orchestrator(config.load());
    const d = again.threadDetail(th.id);
    assert.deepStrictEqual([d.thread.goal, d.messages.length, d.runs[0].status], ['Stay put', orch.messages(th.id).length, 'done']);
    assert.deepStrictEqual(d.thread.strengths, { code: { claude: 0, codex: 10 } });
    assert.ok(again.state.providerTests['check-mac'].codex.lastSuccess.ok, 'successful connection evidence also survives restart');
    const kept = d.tasks.find((x) => x.title === 'Keep');
    assert.match(again.taskDetail(kept.id).task.result, /^kept result/);
    assert.ok(kept.report && again.messages(th.id).pop().report === kept.report);
    again.shutdown();
  });

  t('a confirmed restart stops immediately and refuses later mutations before its scheduled exit', async () => {
    const impact = (await api('GET', '/api/restart')).body;
    assert.strictEqual(impact.interruptedRuns.length, 0);
    orch.isService = () => true;
    const accepted = await api('POST', '/api/restart', { confirm: true, impactRevision: impact.revision });
    assert.strictEqual(accepted.status, 200);
    assert.strictEqual(orch.stopped, true);
    const count = Object.keys(orch.state.threads).length;
    assert.strictEqual((await api('POST', '/api/threads', {})).status, 503);
    assert.strictEqual((await api('POST', '/api/providers/claude/test', { machine: orch.hubId })).status, 503);
    assert.strictEqual((await api('POST', '/api/restart', { confirm: true })).status, 503);
    assert.strictEqual(Object.keys(orch.state.threads).length, count);
    await until(() => restartExits === 1, 'the injected restart exit callback');
  });

  for (const [name, fn] of tests) {
    try { await fn(); n++; console.log(`  ok  ${name}`); }
    catch (e) { console.log(`  FAIL  ${name}\n${String(e.stack || e).split("\n").slice(0, 24).join('\n')}`); process.exitCode = 1; break; }
  }
  if (!process.exitCode) console.log(`\n  ${n} flow checks passed\n`);
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})().catch((e) => { console.error(e); process.exit(1); });
