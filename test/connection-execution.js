'use strict';
// Independent offline checks for connection routing, credential selection and
// assisted app handoffs. Uses temporary state and scripted providers only.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-connection-execution-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
const config = require('../src/config');
const connections = require('../src/connections');
const { Orchestrator } = require('../src/orchestrator');
const { route } = require('../src/router');
const { parsePlan } = require('../src/plan');
const { ADAPTERS, childEnv } = require('../src/providers');
const { runJob } = require('../src/runner');
const { script } = require('./fake');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
let count = 0;
let orch;
const row = (id, fields = {}) => connections.validateCatalog([{ id, name: id, kind: 'key', keyRef: 'SERVICE_A_KEY', ...fields }])[0];
const select = (records, fields = {}) => {
  orch.cfg.connections = records;
  return orch.createThread({ title: `Connections ${++count}`, access: 'full', connections: records.map((c) => c.id), ...fields });
};
const makeTask = (th, fields = {}) => {
  const run = { id: `execution-run-${++count}`, threadId: th.id, taskIds: [], status: 'done', quality: 'balanced', createdAt: Date.now() };
  orch.state.runs[run.id] = run;
  return orch._newTask(run, { title: `Execution ${count}`, needs: 'shell', ...fields }, { brief: 'Complete this offline scripted task.' });
};
const execute = async (th, fields = {}) => {
  const t = makeTask(th, fields);
  orch.setBody(t, { prompt: orch._workerPrompt(t, th) });
  const before = script.log.length;
  await orch._runTask(t);
  return { task: t, calls: script.log.slice(before) };
};
const confirm = (record) => { orch.state.connectionChecks[record.id] = connections.check(record, {}, { confirmed: true }); };
const scope = (th, fields) => orch._taskConnections({ role: 'worker', needs: 'shell', ...fields }, th);

(async () => {
  const cfg = config.load();
  Object.assign(cfg, { machineName: 'Execution test', workspaceRoot: path.join(home, 'workspaces'), notify: { mac: false, ntfy: '' }, lean: true });
  orch = new Orchestrator(cfg);
  await orch.refresh();
  config.setKey('SERVICE_A_KEY', 'fake-service-a');
  config.setKey('SERVICE_B_KEY', 'fake-service-b');

  test('plan parsing keeps explicit connection IDs and deduplicates them', () => {
    const plan = parsePlan(JSON.stringify({ tasks: [{ prompt: 'Use service A', connections: ['a', 'a', 'b'] }] }));
    assert.deepStrictEqual(plan.tasks[0].connections, ['a', 'b']);
    assert.deepStrictEqual(parsePlan('{"tasks":[{"prompt":"No service"}]}').tasks[0].connections, []);
  });

  test('malformed task connection lists cannot collide with a saved connection ID', () => {
    const th = select([row('invalid-connection-list')]);
    for (const invalid of ['invalid-connection-list', null, [5], ['bad id'], Array(101).fill('invalid-connection-list')]) {
      const t = parsePlan(JSON.stringify({ tasks: [{ prompt: 'Invalid selection', needs: 'shell', connections: invalid }] })).tasks[0];
      assert.ok(scope(th, t).error, JSON.stringify(invalid));
    }
  });

  test('unknown, unselected, disabled and missing-key connections fail explicitly', () => {
    const selected = row('selected');
    const hidden = row('hidden');
    const th = select([selected, hidden], { connections: ['selected', 'removed'] });
    assert.match(scope(th, { connections: ['hidden'] }).error, /not selected/);
    assert.match(scope(th, { connections: ['removed'] }).error, /no longer saved/);
    selected.enabled = false;
    assert.match(scope(th, { connections: ['selected'] }).error, /Disabled/);
    selected.enabled = true;
    selected.keyRef = 'MISSING_SERVICE_KEY';
    assert.match(scope(th, { connections: ['selected'] }).error, /Add the key/);
  });

  test('key connections require commands and reject a conflicting project Mac', () => {
    const th = select([row('service')]);
    assert.match(scope(th, { connections: ['service'], needs: 'none' }).error, /requires a task that can run commands/);
    th.machine = 'another-mac';
    assert.match(scope(th, { connections: ['service'] }).error, /conflicts/);
  });

  test('connections requiring different providers cannot share one task', () => {
    const a = row('plugin-a', { kind: 'plugin', keyRef: '', provider: 'claude' });
    const b = row('plugin-b', { kind: 'plugin', keyRef: '', provider: 'codex' });
    const th = select([a, b]);
    confirm(a); confirm(b);
    assert.match(scope(th, { connections: [a.id, b.id], needs: 'none' }).error, /different computers or providers/);
    assert.match(scope(th, { connections: [a.id], needs: 'none', use: 'grok' }).error, /does not own/);
  });

  test('explicit service-provider requests require a selected matching connection', async () => {
    const plugin = row('plugin', { kind: 'plugin', keyRef: '', provider: 'codex' });
    const th = select([plugin, row('key')]); confirm(plugin);
    const blocked = await execute(th, { needs: 'none', connections: [], use: 'codex' });
    assert.strictEqual(blocked.task.status, 'failed');
    assert.strictEqual(blocked.calls.length, 0);
    assert.ok(scope(th, { connections: ['key'], use: 'codex' }).error, 'a service key is not a provider plugin connection');
    assert.ok(!scope(th, { needs: 'none', connections: [plugin.id], use: 'codex' }).error);
  });

  test('different connection Macs and implied project folder Macs cannot be combined', () => {
    const hub = orch.machines.get(orch.hubId);
    orch.machines.set('remote-test', { ...hub, id: 'remote-test', isHub: false, catalog: structuredClone(hub.catalog), queue: [] });
    const a = row('plugin-hub', { kind: 'plugin', keyRef: '', provider: 'codex' });
    const b = row('plugin-remote', { kind: 'plugin', keyRef: '', provider: 'codex', machine: 'remote-test' });
    try {
      const th = select([a, b]); confirm(a); confirm(b);
      assert.match(scope(th, { needs: 'none', connections: [a.id, b.id] }).error, /different computers/);
      const app = row('muse-gui', { kind: 'app', keyRef: '', app: 'muse-app' });
      const project = select([app], { cwd: path.join(home, 'remote-project') });
      orch.cfg.defaultMachine = 'remote-test';
      assert.match(scope(project, { needs: 'none', app: 'muse-app', connections: [app.id] }).error, /conflicts/);
    } finally { orch.cfg.defaultMachine = ''; orch.machines.delete('remote-test'); }
  });

  test('router keeps the exact connection Mac and provider despite preferences', () => {
    const ctx = orch._ctx();
    ctx.machines.push({ ...ctx.machines[0], id: 'remote-mac', name: 'Remote test', isHub: false, catalog: structuredClone(ctx.machines[0].catalog) });
    const input = { kind: 'writing', difficulty: 2, needs: 'none', access: 'read', toolFree: true, connection: { machine: 'remote-mac', provider: 'codex' }, prefer: { machine: orch.hubId, provider: 'claude' } };
    const picked = route(input, ctx);
    assert.strictEqual(picked.provider, 'codex');
    assert.strictEqual(picked.machine, 'remote-mac');
    assert.ok(route({ ...input, pin: { provider: 'claude' } }, ctx).none);
    assert.ok(route({ ...input, machine: orch.hubId }, ctx).none);
    assert.ok(route(input, ctx, new Set(['codex@remote-mac'])).none);
    ctx.machines[1].online = false;
    assert.ok(route(input, ctx).none);
  });

  test('connection manual pins cannot bypass disabled, cooldown or tool-capability gates', () => {
    const input = { kind: 'code', difficulty: 3, needs: 'shell', access: 'read', pin: { provider: 'claude' }, connection: { machine: orch.hubId, provider: 'claude' } };
    assert.ok(route(input, orch._ctx()).none, 'read-only shell never falls back to best effort');
    const ctx = orch._ctx();
    ctx.cfg = { ...ctx.cfg, disabledProviders: ['claude'] };
    assert.ok(route({ ...input, needs: 'none' }, ctx).none);
    ctx.cfg = { ...ctx.cfg, disabledProviders: [] };
    ctx.cooldowns = { claude: Date.now() + 60000 };
    assert.ok(route({ ...input, needs: 'none' }, ctx).none);
  });

  test('a task receives only its requested key, with other saved names marked for removal', async () => {
    const th = select([row('a'), row('b', { keyRef: 'SERVICE_B_KEY' })], { connectionResources: { a: 'workspace A', b: 'workspace B' } });
    const { task, calls } = await execute(th, { connections: ['a'] });
    assert.strictEqual(task.status, 'done');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].job.env, { SERVICE_A_KEY: 'fake-service-a' });
    assert.ok(calls[0].job.omitEnv.includes('SERVICE_B_KEY'));
    assert.match(calls[0].job.prompt, /workspace A/);
    assert.doesNotMatch(calls[0].job.prompt, /SERVICE_B_KEY|workspace B|fake-service-a/);
  });

  test('legacy and unconnected tasks receive no saved key values', async () => {
    const th = select([row('a')]);
    const { task, calls } = await execute(th);
    assert.strictEqual(task.status, 'done');
    assert.strictEqual(calls[0].job.env, undefined);
    assert.ok(calls[0].job.omitEnv.includes('SERVICE_A_KEY'));
    assert.doesNotMatch(calls[0].job.prompt, /SERVICE_A_KEY/);
  });

  test('missing selections stop before launching a provider and add setup guidance', async () => {
    const th = select([row('a')], { connections: [] });
    const { task, calls } = await execute(th, { connections: ['a'] });
    assert.strictEqual(task.status, 'failed');
    assert.strictEqual(calls.length, 0);
    assert.ok(th.needs.some((item) => /not selected/.test(item.text)));
  });

  test('plugin work keeps its native tools enabled and never switches provider on failure', async () => {
    const plugin = row('plugin', { kind: 'plugin', keyRef: '', provider: 'codex' });
    const th = select([plugin]); confirm(plugin);
    script.handler = () => ({ error: 'Scripted provider unavailable', errorKind: 'other' });
    try {
      const { task, calls } = await execute(th, { needs: 'none', connections: [plugin.id] });
      assert.strictEqual(task.status, 'failed');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].provider, 'codex');
      assert.strictEqual(calls[0].job.lean, false);
    } finally { script.handler = null; }
  });

  test('successful connection recovery resolves only linked automatic blockers', async () => {
    const th = select([row('recover', { keyRef: 'RECOVERY_KEY' })]);
    const { task, calls } = await execute(th, { connections: ['recover'] });
    assert.strictEqual(task.status, 'failed');
    assert.strictEqual(calls.length, 0);
    const generated = th.needs.find((n) => n.source?.taskId === task.id);
    assert.deepStrictEqual(generated.source, { kind: 'connection', taskId: task.id, connections: ['recover'] });
    const manual = { id: 'manual-recovery', text: generated.text, done: false };
    th.needs.push(manual);
    orch._connectionNeed({ connections: ['recover'] }, th, 'Set up recovery service');
    orch._connectionNeed({ connections: ['unrelated'] }, th, 'Set up another service');
    orch._connectionNeed({ id: 'another-task', connections: ['recover'] }, th, 'Another task needs recovery');
    config.setKey('RECOVERY_KEY', 'synthetic-recovered-value');
    await orch._runTask(task);
    assert.strictEqual(task.status, 'done');
    assert.strictEqual(generated.done, true);
    assert.strictEqual(th.needs.find((n) => n.text === 'Set up recovery service').done, true);
    assert.strictEqual(manual.done, false);
    assert.strictEqual(th.needs.find((n) => n.text === 'Set up another service').done, false);
    assert.strictEqual(th.needs.find((n) => n.source?.taskId === 'another-task').done, false);
    orch.flush();
    const restored = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).threads[th.id].needs;
    assert.deepStrictEqual(restored.find((n) => n.id === generated.id), generated, 'source and resolved status persist');
  });

  test('connection revocation is rechecked between provider attempts', async () => {
    const service = row('service');
    const th = select([service]);
    script.handler = () => { service.enabled = false; return { error: 'First scripted attempt failed', errorKind: 'other' }; };
    try {
      const { task, calls } = await execute(th, { connections: [service.id] });
      assert.strictEqual(task.status, 'failed');
      assert.strictEqual(calls.length, 1);
      assert.match(task.error, /Disabled/);
    } finally { script.handler = null; }
  });

  test('connected continuations start fresh even when provider and Mac match', async () => {
    const th = select([row('service')]);
    const from = makeTask(th, { connections: ['service'], status: 'done' });
    from.session = { id: 'fake-prior-session', provider: 'claude', machine: orch.hubId };
    orch.setBody(from, { result: 'Earlier offline work.' });
    for (const ids of [['service'], []]) {
      const { task, calls } = await execute(th, { connections: ids, continueOf: from.id });
      assert.strictEqual(task.status, 'done');
      assert.strictEqual(calls[0].job.resume, undefined);
      assert.match(calls[0].job.prompt, /Earlier offline work/);
    }
    delete from.connections;
    const legacy = await execute(th, { needs: 'none', connections: [], continueOf: from.id });
    assert.strictEqual(legacy.task.status, 'done');
    assert.strictEqual(legacy.calls[0].job.resume, undefined, 'legacy sessions may retain the former all-key context');
    assert.match(legacy.calls[0].job.prompt, /Earlier offline work/);
  });

  test('assisted handoffs require a matching selected app and cannot mix other connections', () => {
    const app = row('muse-gui', { kind: 'app', keyRef: '', app: 'muse-app' });
    const th = select([app, row('key')]);
    assert.match(scope(th, { app: 'muse-app', connections: [], needs: 'none' }).error, /matching selected app/);
    assert.match(scope(th, { app: 'chatgpt-app', connections: [app.id], needs: 'none' }).error, /matching selected app/);
    assert.match(scope(th, { app: 'muse-app', connections: [app.id, 'key'], needs: 'none' }).error, /only its matching app/);
    const blocked = makeTask(th, { app: 'muse-app', needs: 'none', connections: [] });
    orch._handOff(blocked);
    assert.strictEqual(blocked.status, 'failed');
    const accepted = makeTask(th, { app: 'muse-app', needs: 'none', connections: [app.id] });
    orch._handOff(accepted);
    assert.strictEqual(accepted.status, 'handoff');
    th.connections = [];
    assert.throws(() => orch.handOffAction(accepted.id, 'open', '', true), /not selected/);
  });

  test('waiting handoffs cannot open a stale account or resource brief', () => {
    for (const change of ['account', 'resource']) {
      const app = row('muse-gui', { kind: 'app', keyRef: '', app: 'muse-app', account: 'Original account' });
      const th = select([app], { connectionResources: { 'muse-gui': 'Original workspace' } });
      const task = makeTask(th, { app: 'muse-app', needs: 'none', connections: [app.id] });
      orch._handOff(task);
      if (change === 'account') app.account = 'Replacement account';
      else th.connectionResources[app.id] = 'Replacement workspace';
      assert.throws(() => orch.handOffAction(task.id, 'open', '', true), /changed|retry|updated/i, change);
    }
  });

  test('child environments remove registered inherited keys before selected injection', () => {
    const previous = { a: process.env.SERVICE_A_KEY, b: process.env.SERVICE_B_KEY, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN };
    Object.assign(process.env, { SERVICE_A_KEY: 'inherited-a', SERVICE_B_KEY: 'inherited-b', CLAUDE_CODE_OAUTH_TOKEN: 'fake-provider-login' });
    try {
      const env = childEnv({ SERVICE_A_KEY: 'selected-a' }, ['SERVICE_A_KEY', 'SERVICE_B_KEY']);
      assert.strictEqual(env.SERVICE_A_KEY, 'selected-a');
      assert.strictEqual(env.SERVICE_B_KEY, undefined);
      assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, 'fake-provider-login');
    } finally {
      for (const [key, value] of [['SERVICE_A_KEY', previous.a], ['SERVICE_B_KEY', previous.b], ['CLAUDE_CODE_OAUTH_TOKEN', previous.oauth]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  test('the actual runner strips registered keys from a spawned process', async () => {
    const previous = process.env.SERVICE_B_KEY;
    process.env.SERVICE_B_KEY = 'inherited-b';
    ADAPTERS.connectionprobe = {
      command: () => ({ cmd: process.execPath, args: ['-e', 'console.log(JSON.stringify({selected:process.env.SERVICE_A_KEY === "fake-service-a",unselected:!!process.env.SERVICE_B_KEY}))'] }),
      parse: (value, state) => { state.result = JSON.stringify(value); },
    };
    try {
      const result = await runJob({ provider: 'connectionprobe', cwd: home, env: { SERVICE_A_KEY: 'fake-service-a' }, timeoutMs: 5000 }, { bin: process.execPath }, () => {}).done;
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(JSON.parse(result.text), { selected: true, unselected: false });
    } finally {
      delete ADAPTERS.connectionprobe;
      if (previous === undefined) delete process.env.SERVICE_B_KEY; else process.env.SERVICE_B_KEY = previous;
    }
  });
  test('provider authentication omissions cannot be reintroduced by a task environment', async () => {
    const previous = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'synthetic-inherited-key';
    ADAPTERS.googleauthprobe = {
      command: () => ({ cmd: process.execPath, args: ['-e', 'console.log(JSON.stringify({hasKey:!!process.env.GEMINI_API_KEY,hasProject:!!process.env.GOOGLE_CLOUD_PROJECT}))'], omitEnv: ['GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT'] }),
      parse: (value, state) => { state.result = JSON.stringify(value); },
    };
    try {
      const result = await runJob({ provider: 'googleauthprobe', cwd: home, env: { GEMINI_API_KEY: 'synthetic-selected-key', GOOGLE_CLOUD_PROJECT: 'synthetic-project' }, timeoutMs: 5000 }, { bin: process.execPath }, () => {}).done;
      assert.equal(result.ok, true);
      assert.deepStrictEqual(JSON.parse(result.text), { hasKey: false, hasProject: false });
    } finally {
      delete ADAPTERS.googleauthprobe;
      if (previous === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous;
    }
  });

  for (const [name, fn] of tests) {
    await fn();
    console.log(`  ok  ${name}`);
  }
  console.log(`\n${tests.length} connection execution checks passed.`);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  script.handler = null;
  if (orch) orch.shutdown();
  fs.rmSync(home, { recursive: true, force: true });
});
