'use strict';
// Offline execution-boundary checks. Only synthetic adapters and tiny local
// Node children run; no subscription, network call or real project is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-execution-'));
process.env.SWITCHBOARD_HOME = path.join(home, 'state');
const { ADAPTERS } = require('../src/providers');
const { runJob, canonicalFolder } = require('../src/runner');
const success = { ok: true, text: 'done' };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let calls = [], count = 0;
ADAPTERS.executionprobe = {
  run(job) {
    let resolve;
    const call = { job, cancelled: 0, finish(value = success) { resolve(value); } };
    calls.push(call);
    return { done: new Promise((r) => { resolve = r; }), cancel() { call.cancelled++; } };
  },
};
const start = (cwd, more = {}, events = []) => runJob({ provider: 'executionprobe', cwd, access: 'edit', editPolicy: 'single', timeoutMs: null, ...more }, {}, (event) => events.push(event));
async function test(name, fn) { calls = []; await fn(); await tick(); count++; console.log('ok - ' + name); }

(async () => {
  await test('canonical folders resolve symlinks and not-yet-created child paths', async () => {
    const real = path.join(home, 'real'); fs.mkdirSync(real);
    const alias = path.join(home, 'alias'); fs.symlinkSync(real, alias, 'dir');
    assert.equal(canonicalFolder(alias), fs.realpathSync(real));
    assert.equal(canonicalFolder(path.join(alias, 'new', 'child')), path.join(fs.realpathSync(real), 'new', 'child'));
  });
  await test('single writers serialize physical-folder aliases and readers remain parallel', async () => {
    const events = [], first = start(path.join(home, 'real')), second = start(path.join(home, 'alias'), {}, events);
    const reader = start(path.join(home, 'real'), { access: 'read' });
    assert.equal(calls.length, 2); assert.equal(calls[1].job.access, 'read');
    assert.equal(events[0].t, 'editor-wait');
    calls[0].finish(); await first.done; await tick();
    assert.equal(calls.length, 3); assert.equal(events[1].t, 'editor-start');
    calls[1].finish(); calls[2].finish(); await Promise.all([reader.done, second.done]);
  });
  await test('parallel writers share a folder until an earlier strict writer needs it', async () => {
    const cwd = path.join(home, 'mixed');
    const a = start(cwd, { editPolicy: 'parallel' }), b = start(cwd, { editPolicy: 'parallel' });
    const strict = start(cwd), late = start(cwd, { editPolicy: 'parallel' });
    assert.equal(calls.length, 2);
    calls[0].finish(); await a.done; await tick(); assert.equal(calls.length, 2);
    calls[1].finish(); await b.done; await tick(); assert.equal(calls.length, 3);
    calls[2].finish(); await strict.done; await tick(); assert.equal(calls.length, 4);
    calls[3].finish(); await late.done;
  });
  await test('manager apply writers use the same strict reservation across projects', async () => {
    const cwd = path.join(home, 'manager');
    const a = start(cwd, { editPolicy: 'manager', threadId: 'a' });
    const b = start(cwd, { editPolicy: 'parallel', threadId: 'b' });
    const other = start(path.join(home, 'other-folder'));
    assert.equal(calls.length, 2);
    calls[0].finish(); calls[1].finish(); await Promise.all([a.done, other.done]); await tick();
    assert.equal(calls.length, 3); calls[2].finish(); await b.done;
  });
  await test('a cancelled queued writer never launches and does not block the next writer', async () => {
    const cwd = path.join(home, 'cancel-queued'), a = start(cwd), b = start(cwd), c = start(cwd);
    b.cancel(); assert.equal((await b.done).cancelled, true); assert.equal(calls.length, 1);
    calls[0].finish(); await a.done; await tick();
    assert.equal(calls.length, 2); calls[1].finish(); await c.done;
  });
  await test('cancelling a running writer holds its reservation until execution actually settles', async () => {
    const cwd = path.join(home, 'cancel-active'), a = start(cwd), b = start(cwd);
    a.cancel(); await tick();
    assert.equal(calls[0].cancelled, 1); assert.equal(calls.length, 1);
    calls[0].finish({ ok: false, cancelled: true }); await a.done; await tick();
    assert.equal(calls.length, 2); calls[1].finish(); await b.done;
  });
  await test('writer duration starts at admission, not while waiting for a folder', async () => {
    const cwd = path.join(home, 'queued-timeout'), a = start(cwd), b = start(cwd, { timeoutMs: 15 });
    await sleep(25); assert.equal(calls.length, 1); assert.equal(calls[0].cancelled, 0);
    calls[0].finish(); await a.done; await tick(); assert.equal(calls.length, 2); assert.equal(calls[1].cancelled, 0);
    await sleep(25); assert.equal(calls[1].cancelled, 1);
    calls[1].finish({ ok: false, cancelled: true });
    const result = await b.done;
    assert.equal(result.cancelled, false); assert.match(result.error, /Timed out/);
  });
  await test('null duration creates no timer for in-process execution and remains cancellable', async () => {
    const timeout = global.setTimeout, delays = [];
    let h;
    try { global.setTimeout = (fn, delay, ...args) => { delays.push(delay); return timeout(fn, delay, ...args); }; h = start(home, { access: 'read', timeoutMs: null }); }
    finally { global.setTimeout = timeout; }
    assert.deepEqual(delays, []); h.cancel(); assert.equal(calls[0].cancelled, 1);
    calls[0].finish({ ok: false, cancelled: true }); assert.equal((await h.done).cancelled, true);
  });
  ADAPTERS.executionchild = {
    command(job) { return { cmd: process.execPath, args: ['-e', job.prompt] }; },
    parse(event, state, emit) { if (event.text) state.result = event.text; if (event.ready) emit({ t: 'ready' }); },
  };
  await test('null duration creates no CLI timeout and the child returns normally', async () => {
    const timeout = global.setTimeout, delays = [];
    let h;
    try {
      global.setTimeout = (fn, delay, ...args) => { delays.push(delay); return timeout(fn, delay, ...args); };
      h = runJob({ provider: 'executionchild', cwd: home, access: 'read', timeoutMs: null, prompt: 'console.log(JSON.stringify({text:"complete"}))' }, { bin: process.execPath }, () => {});
    } finally { global.setTimeout = timeout; }
    assert.deepEqual(delays, []); assert.equal((await h.done).text, 'complete');
  });
  await test('a CLI writer keeps its reservation during graceful process shutdown', async () => {
    const cwd = path.join(home, 'process-shutdown');
    let ready;
    const started = new Promise((resolve) => { ready = resolve; });
    const a = runJob({ provider: 'executionchild', cwd, access: 'edit', editPolicy: 'single', timeoutMs: null,
      prompt: 'process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),80)); console.log(JSON.stringify({ready:true})); setInterval(()=>{},1000);' },
    { bin: process.execPath }, (event) => { if (event.t === 'ready') ready(); });
    await started;
    const b = start(cwd); assert.equal(calls.length, 0);
    a.cancel(); await sleep(20); assert.equal(calls.length, 0, 'next writer cannot launch when the first merely received SIGTERM');
    assert.equal((await a.done).cancelled, true); await tick(); assert.equal(calls.length, 1);
    calls[0].finish(); await b.done;
  });
  console.log(`${count} execution limit checks passed.`);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  delete ADAPTERS.executionprobe; delete ADAPTERS.executionchild;
  fs.rmSync(home, { recursive: true, force: true });
});
