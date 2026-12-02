'use strict';
// Offline execution-policy regressions. All state and simulated edits stay in
// a temporary folder; no provider CLI, account, service or live hub is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-editor-policy-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ machineName: 'Editor test', workspaceRoot: path.join(home, 'workspaces'), notify: { mac: false, ntfy: '' } }));
const config = require('../src/config');
const { Orchestrator } = require('../src/orchestrator');
const { EXECUTION_CAPABILITIES } = require('../src/runner');
const { script } = require('./fake');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label = 'condition') {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (fn()) return; await sleep(5); }
  throw new Error(`Timed out: ${label}`);
}
const ended = r => ['done', 'failed', 'cancelled'].includes(r.status);
const task = (id, title, extra = {}) => ({ id, title, kind: 'code', difficulty: 3, needs: 'none', prompt: `Do ${title}`, depends_on: [], ...extra });
const applyTitle = title => `Project Manager · Apply and verify: ${title}`;
const calls = title => script.log.filter(c => c.title === title);
let plans = [], workers = {};
script.handler = call => {
  if (call.role === 'lead') return { text: JSON.stringify(plans.shift() || { reply: 'Answer', tasks: [] }) };
  if (call.role === 'synth') return { text: 'Summary' };
  const result = workers[call.title];
  return typeof result === 'function' ? result(call) : result || { text: `Finished ${call.title}` };
};

(async () => {
  const cfg = config.load();
  const orch = new Orchestrator(cfg);
  await orch.refresh();
  let passed = 0;
  const test = async (name, fn) => { await fn(); passed++; console.log('ok - ' + name); };
  const send = (th, tasks, intent = 'auto') => {
    plans.push({ reply: 'Working', tasks });
    return orch.sendMessage(th.id, `Request ${th.title}`, { intent }).run;
  };
  try {
    await test('editor settings validate atomically and PM effort participates in conflict checks', () => {
      const th = orch.createThread({ editPolicy: 'manager', lead: { provider: 'codex', model: 'codex-mid', effort: 'high' } });
      assert.equal(th.editPolicy, 'manager');
      assert.throws(() => orch.updateThread(th.id, { title: 'Do not save', editPolicy: 'unknown' }), e => e.status === 400);
      assert.notEqual(th.title, 'Do not save');
      assert.throws(() => orch.updateThread(th.id, { title: 'Do not save', expectedLead: { provider: 'codex', model: 'codex-mid', effort: 'low' } }), e => e.status === 409);
      assert.notEqual(th.title, 'Do not save');
      orch.updateThread(th.id, { editPolicy: '' }); assert.equal(th.editPolicy, '');
    });

    let manager, managedRun, proposal, applied, consumer;
    await test('PM applies a read-only proposal in the actual workspace before dependent work, using captured choice', async () => {
      manager = orch.createThread({ title: 'Managed', editPolicy: 'manager', access: 'edit', lead: { provider: 'codex', model: 'codex-top', effort: 'high' } });
      workers.Proposal = call => {
        assert.equal(call.job.access, 'read'); assert.equal(call.job.env, undefined); assert.equal(call.job.resume, undefined);
        assert.match(call.job.prompt, /Do not write files/);
        return { text: 'Propose result.txt containing applied', delay: 90 };
      };
      workers[applyTitle('Proposal')] = call => {
        assert.equal(call.provider, 'codex'); assert.equal(call.job.model, 'codex-top'); assert.equal(call.job.effort, 'high');
        assert.equal(call.job.access, 'edit'); assert.equal(call.job.scratch, false); assert.equal(call.job.editPolicy, 'manager');
        assert.equal(call.job.resume, undefined); assert.match(call.job.prompt, /Propose result.txt/);
        fs.writeFileSync(path.join(call.job.cwd, 'result.txt'), 'applied');
        return { text: 'Applied result.txt and verified contents', delay: 40 };
      };
      workers.Consumer = call => {
        assert.equal(fs.readFileSync(path.join(call.job.cwd, 'result.txt'), 'utf8'), 'applied');
        assert.match(call.job.prompt, /Applied result.txt and verified/);
        return { text: 'Consumer verified applied file' };
      };
      managedRun = send(manager, [task('a', 'Proposal', { needs: 'files' }), task('b', 'Consumer', { depends_on: ['a'] }), task('c', 'Independent')]);
      await until(() => calls('Proposal').length, 'proposal starts');
      orch.updateThread(manager.id, { lead: { provider: 'grok', model: 'grok-mid' }, editPolicy: 'parallel' });
      await until(() => ended(managedRun));
      [proposal, applied, consumer] = ['Proposal', applyTitle('Proposal'), 'Consumer'].map(title => orch._workers(managedRun).find(t => t.title === title));
      assert.equal(proposal.proposal, true); assert.equal(applied.pmApply, true);
      assert.deepEqual(applied.dependsOn, [proposal.id]); assert.deepEqual(consumer.dependsOn, [applied.id]);
      assert.ok(calls('Consumer')[0].at >= calls(applyTitle('Proposal'))[0].endedAt);
      assert.equal(managedRun.editPolicy, 'manager'); assert.equal(managedRun.status, 'done');
    });

    await test('retrying a proposal invalidates application and dependent results but preserves unrelated work', async () => {
      const independent = orch._workers(managedRun).find(t => t.title === 'Independent');
      const result = orch.body(independent.id).result;
      assert.ok(orch.retryTask(proposal.id));
      await until(() => ended(managedRun));
      assert.equal(calls('Proposal').length, 2); assert.equal(calls(applyTitle('Proposal')).length, 2); assert.equal(calls('Consumer').length, 2);
      assert.equal(calls('Independent').length, 1); assert.equal(orch.body(independent.id).result, result);
      assert.equal(applied.status, 'done'); assert.equal(consumer.status, 'done');
    });

    await test('PM application failure blocks consumers and does not silently change the selected PM', async () => {
      const th = orch.createThread({ title: 'Failed application', editPolicy: 'manager', access: 'edit', lead: { provider: 'codex', model: 'codex-mid' } });
      workers[applyTitle('Rejected proposal')] = { error: 'Cannot apply this change', errorKind: 'other' };
      const run = send(th, [task('a', 'Rejected proposal', { needs: 'files' }), task('b', 'Never consume', { depends_on: ['a'] })]);
      await until(() => ended(run));
      assert.equal(calls(applyTitle('Rejected proposal')).length, 1);
      assert.equal(calls(applyTitle('Rejected proposal'))[0].provider, 'codex'); assert.equal(calls('Never consume').length, 0);
      assert.equal(orch._workers(run).find(t => t.pmApply).status, 'failed');
      assert.equal(orch._workers(run).find(t => t.title === 'Never consume').status, 'skipped');
      assert.match(orch.messages(th.id).at(-1).text, /Not finished/);
    });

    await test('PM apply retry ignores worker pins without disabling automatic PM failover', async () => {
      const th = orch.createThread({ title: 'Automatic PM retry', editPolicy: 'manager', access: 'edit', lead: { provider: 'auto' } });
      let attempts = 0;
      workers[applyTitle('Automatic proposal')] = () => ++attempts % 2
        ? { error: 'Try another available PM', errorKind: 'other' } : { text: 'Applied and verified' };
      const run = send(th, [task('a', 'Automatic proposal', { needs: 'files' })]);
      await until(() => ended(run));
      const apply = orch._workers(run).find(t => t.pmApply);
      assert.equal(apply.status, 'done'); assert.equal(attempts, 2);
      assert.ok(orch.retryTask(apply.id, { provider: 'muse' })); assert.equal(apply.pin, undefined);
      await until(() => ended(run));
      assert.equal(apply.status, 'done'); assert.equal(attempts, 4);
      const retry = calls(applyTitle('Automatic proposal')).slice(2);
      assert.notEqual(retry[0].provider, retry[1].provider); assert.ok(retry.every(c => c.provider !== 'muse'));
    });

    await test('Ask never produces apply tasks and manager mode uses existing access approval', async () => {
      const th = orch.createThread({ title: 'Read only manager', editPolicy: 'manager', access: 'read' });
      const question = send(th, [task('a', 'Ignored edit', { needs: 'files' })], 'ask');
      await until(() => ended(question));
      assert.equal(orch._workers(question).length, 0); assert.equal(calls('Ignored edit').length, 0);
      const run = send(th, [task('a', 'Approved edit', { needs: 'files' })]);
      await until(() => run.status === 'waiting');
      assert.equal(run.approval.want, 'edit'); assert.equal(calls('Approved edit').length, 0);
      assert.deepEqual(run.approval.tasks, [applyTitle('Approved edit')]);
      orch.approve(run.id, 'allow', run.approval.id);
      await until(() => ended(run));
      assert.equal(calls('Approved edit')[0].job.access, 'read'); assert.equal(calls(applyTitle('Approved edit'))[0].job.access, 'edit');
    });

    await test('one editor serializes writers within a run while readers remain parallel', async () => {
      const th = orch.createThread({ title: 'Single editor', access: 'edit', editPolicy: 'single' });
      workers['Writer A'] = { text: 'A', delay: 100 }; workers['Writer B'] = { text: 'B', delay: 60 }; workers.Reader = { text: 'Read', delay: 10 };
      const run = send(th, [task('a', 'Writer A', { needs: 'files' }), task('b', 'Writer B', { needs: 'files' }), task('c', 'Reader')]);
      await until(() => orch._workers(run).some(t => t.waiting === 'another editing agent in this folder'));
      await until(() => ended(run));
      assert.ok(calls('Writer B')[0].at >= calls('Writer A')[0].endedAt);
      assert.ok(calls('Reader')[0].at < calls('Writer A')[0].endedAt);
      assert.equal(orch._workers(run).some(t => t.waiting), false);
    });

    await test('canonical folder aliases and mixed policies preserve strict editor ordering across projects', async () => {
      const folder = path.join(home, 'shared'); fs.mkdirSync(folder); fs.symlinkSync(folder, path.join(home, 'alias'));
      const parallel = orch.createThread({ title: 'Parallel writers', cwd: folder, editPolicy: 'parallel' });
      const strict = orch.createThread({ title: 'Strict alias', cwd: path.join(home, 'alias'), editPolicy: 'single' });
      const later = orch.createThread({ title: 'Later parallel', cwd: path.join(folder, '..', 'shared'), editPolicy: 'parallel' });
      workers['Parallel A'] = { delay: 100 }; workers['Parallel B'] = { delay: 100 }; workers['Strict writer'] = { delay: 60 };
      const first = send(parallel, [task('a', 'Parallel A', { needs: 'files' }), task('b', 'Parallel B', { needs: 'files' })]);
      await until(() => calls('Parallel B').length);
      const second = send(strict, [task('a', 'Strict writer', { needs: 'files' })], 'parallel');
      const third = send(later, [task('a', 'Later writer', { needs: 'files' })], 'parallel');
      await until(() => [first, second, third].every(ended));
      assert.ok(calls('Parallel B')[0].at < calls('Parallel A')[0].endedAt);
      assert.ok(calls('Strict writer')[0].at >= calls('Parallel A')[0].endedAt);
      assert.ok(calls('Strict writer')[0].at >= calls('Parallel B')[0].endedAt);
      assert.ok(calls('Later writer')[0].at >= calls('Strict writer')[0].endedAt);
    });

    await test('cancelling a writer waiting for an editor never starts its provider', async () => {
      const th = orch.createThread({ title: 'Cancel editor queue' });
      workers['Held writer'] = { delay: 100 };
      const run = send(th, [task('a', 'Held writer', { needs: 'files' }), task('b', 'Cancelled writer', { needs: 'files' })]);
      await until(() => orch._workers(run).some(t => t.waiting === 'another editing agent in this folder'));
      const waiting = orch._workers(run).find(t => t.title === 'Cancelled writer');
      orch.cancelTask(waiting.id); await until(() => ended(run));
      assert.equal(waiting.status, 'cancelled'); assert.equal(calls('Cancelled writer').length, 0); assert.equal(orch.handles.size, 0);
    });

    await test('a parallel override honors another active project\'s stricter policy while it is reading', async () => {
      const folder = path.join(home, 'mixed-reading');
      const strict = orch.createThread({ title: 'Strict reader', cwd: folder, editPolicy: 'single' });
      const parallel = orch.createThread({ title: 'Parallel override', cwd: folder, editPolicy: 'parallel' });
      workers['Strict reading'] = { delay: 180 }; workers['Restricted A'] = { delay: 70 }; workers['Restricted B'] = { delay: 20 };
      const reading = send(strict, [task('a', 'Strict reading')]);
      await until(() => calls('Strict reading').length);
      const writing = send(parallel, [task('a', 'Restricted A', { needs: 'files' }), task('b', 'Restricted B', { needs: 'files' })]);
      await until(() => ended(reading) && ended(writing));
      assert.equal(calls('Restricted A')[0].job.editPolicy, 'single');
      assert.equal(calls('Restricted B')[0].job.editPolicy, 'single');
      assert.ok(calls('Restricted B')[0].at >= calls('Restricted A')[0].endedAt);
    });

    await test('unlimited starts more than the former twelve-slot ceiling and keeps running invocation deadlines', async () => {
      cfg.maxParallel = null; cfg.taskTimeoutMin = null;
      const a = orch.createThread({ title: 'Unlimited A' }), b = orch.createThread({ title: 'Unlimited B' });
      const items = Array.from({ length: 16 }, (_, i) => task(`t${i}`, `Unlimited ${i}`));
      for (const item of items) workers[item.title] = { delay: 180 };
      const first = send(a, items.slice(0, 8)), second = send(b, items.slice(8));
      await until(() => items.every(t => calls(t.title).length));
      assert.ok(orch.handles.size >= 16); assert.ok(items.every(t => calls(t.title)[0].job.timeoutMs === null));
      cfg.taskTimeoutMin = 1; // already-dispatched jobs retain their captured timeout
      assert.ok(items.every(t => calls(t.title)[0].job.timeoutMs === null));
      await until(() => ended(first) && ended(second));
      cfg.maxParallel = 4; cfg.taskTimeoutMin = 45;
    });

    await test('older remote nodes reject editor/unlimited requests but finite read-only jobs remain compatible', async () => {
      const catalog = structuredClone(orch.machines.get(orch.hubId).catalog);
      const old = orch.nodeHello({ name: 'Old node', catalog });
      const limited = { provider: 'codex', access: 'edit', editPolicy: 'parallel', timeoutMs: 5000, threadId: 'remote', prompt: 'test' };
      let result = await orch._execute(old.id, 'old-edit', limited, () => {}).done;
      assert.equal(result.ok, false); assert.match(result.error, /Update Switchboard/);
      result = await orch._execute(old.id, 'old-unlimited', { ...limited, access: 'read', timeoutMs: null }, () => {}).done;
      assert.match(result.error, /unlimited task duration/); assert.equal(orch.machines.get(old.id).queue.length, 0);
      const current = orch.nodeHello({ name: 'Current node', catalog, execution: EXECUTION_CAPABILITIES });
      const handle = orch._execute(current.id, 'new-edit', { ...limited, timeoutMs: null }, () => {});
      assert.equal(orch.machines.get(current.id).queue[0].job.timeoutMs, null);
      assert.equal(orch.machines.get(current.id).queue[0].job.editPolicy, 'parallel');
      orch.remote.get('new-edit').resolve({ ok: true, text: 'Remote result' }); orch.remote.delete('new-edit'); await handle.done;
      const read = orch._execute(old.id, 'old-read', { ...limited, access: 'read' }, () => {});
      assert.equal(orch.machines.get(old.id).queue.length, 1);
      orch.remote.get('old-read').resolve({ ok: true, text: 'Legacy read' }); orch.remote.delete('old-read'); await read.done;
      orch.machines.delete(old.id); orch.machines.delete(current.id);
    });
    console.log(`\n${passed} editor-policy checks passed`);
  } finally {
    const pending = [...orch.handles.values()].map(h => h.done);
    orch.shutdown(); await Promise.allSettled(pending); fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
