'use strict';
// Offline HTTP and CLI checks. All files are temporary and providers scripted.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const exec = promisify(execFile);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-config-api-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
const config = require('../src/config');
const { startHub } = require('../src/server');
const cliPath = path.resolve(__dirname, '../bin/switchboard.js');
const file = path.join(home, 'config.json');
const cli = (...args) => exec(process.execPath, [cliPath, ...args], { env: process.env, timeout: 8000 });
let hub;
let other;
let n = 0;
const check = async (name, fn) => { await fn(); n++; console.log(`  ok  ${name}`); };

// Run the actual CLI functions against temporary files and scripted macOS
// commands. No launchctl, plutil, provider, real config, or network call escapes.
const cliSource = fs.readFileSync(cliPath, 'utf8').replace(/main\(\)\.catch\([\s\S]*$/, '')
  + '\nglobalThis.cli = { main, installService, serviceStatus, waitForService };';
function serviceFixture(options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(home, 'service-')));
  const userHome = path.join(root, 'user');
  const stateHome = path.join(root, 'state & data');
  const script = path.join(root, 'app', 'bin', 'switchboard.js');
  const node = path.join(root, 'node', 'bin', 'node');
  const agents = path.join(userHome, 'Library', 'LaunchAgents');
  const mode = options.mode || 'hub';
  const uid = 501;
  const target = `gui/${uid}/com.switchboard.${mode}`;
  const plist = path.join(agents, `com.switchboard.${mode}.plist`);
  const lock = path.join(agents, 'com.switchboard.installing');
  for (const dir of [stateHome, path.dirname(script), path.dirname(node), agents]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(script, '// scripted CLI');
  fs.writeFileSync(path.join(root, 'app', 'package.json'), '{"name":"switchboard"}');
  fs.writeFileSync(node, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const calls = [], logs = [], jobs = new Map();
  const cfg = { port: 7717, hubUrl: 'http://synthetic-hub.invalid', hubToken: 'SYNTHETIC-HUB-SECRET', ...options.cfg };
  const fixture = { root, userHome, stateHome, script, node, agents, mode, uid, target, plist, lock, calls, logs, jobs, cfg,
    runtime: null, impact: { revision: 'reviewed-revision', running: 0, waiting: 0, interruptedRuns: [] }, now: 0, bootstrapCount: 0 };
  const io = { ...fs };
  // Every filesystem access is bounded to this fixture, including reads.
  for (const name of ['accessSync', 'realpathSync', 'mkdirSync', 'lstatSync', 'readFileSync', 'writeFileSync', 'existsSync', 'renameSync', 'chmodSync', 'unlinkSync', 'rmdirSync']) {
    io[name] = (...args) => {
      for (const value of name === 'renameSync' ? args.slice(0, 2) : args.slice(0, 1)) assert.ok(path.resolve(value).startsWith(root + path.sep), `${name} escaped fixture: ${value}`);
      fixture.beforeFs?.(name, args);
      const value = fs[name](...args);
      if (name === 'lstatSync') return Object.assign(value, { uid: fixture.owner ?? uid });
      return value;
    };
  }
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  function parsePlist(xml) {
    const text = (key) => decode(new RegExp('<key>' + key + '</key>\\s*<string>([\\s\\S]*?)</string>').exec(xml)?.[1] || '');
    const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1] || '';
    const env = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1] || '';
    return { Label: text('Label'), ProgramArguments: [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => decode(m[1])),
      EnvironmentVariables: Object.fromEntries([...env.matchAll(/<key>(.*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map((m) => [m[1], decode(m[2])])),
      RunAtLoad: /<key>RunAtLoad<\/key>\s*<true\/>/.test(xml), KeepAlive: /<key>KeepAlive<\/key>\s*<true\/>/.test(xml),
      ThrottleInterval: Number(/<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(xml)?.[1]),
      StandardOutPath: text('StandardOutPath'), StandardErrorPath: text('StandardErrorPath') };
  }
  const command = (bin, args) => {
    calls.push({ bin, args: [...args] });
    fixture.beforeCommand?.(bin, args);
    if (bin === '/usr/bin/plutil') {
      if (args[0] === '-lint') { assert.ok(fs.readFileSync(args[1], 'utf8').includes('<plist')); return ''; }
      assert.deepStrictEqual(Array.from(args).slice(0, 4), ['-convert', 'json', '-o', '-']);
      return JSON.stringify(fixture.saved ?? parsePlist(fs.readFileSync(args[4], 'utf8')));
    }
    assert.strictEqual(bin, '/bin/launchctl');
    if (args[0] === 'print') {
      const job = jobs.get(args[1]);
      if (!job) throw Object.assign(new Error('not loaded'), { stderr: 'Could not find service' });
      return job.pid ? `state = running\n pid = ${job.pid}\n` : 'state = waiting\n';
    }
    if (args[0] === 'bootout') { jobs.delete(args[1]); fixture.runtime = null; return ''; }
    assert.strictEqual(args[0], 'bootstrap');
    fixture.bootstrapCount++;
    const outcome = fixture.bootstrap?.(fixture.bootstrapCount);
    if (outcome === false) return '';
    jobs.set(target, { pid: 202 });
    if (mode === 'hub') fixture.runtime = { pid: 202, port: cfg.port, instance: 'new-instance' };
    return '';
  };
  const sandbox = {
    __filename: script, Buffer, URL, AbortSignal,
    Date: { now: () => fixture.now },
    setTimeout(fn, delay) { fixture.now += delay; fn(); },
    process: { argv: [node, script, ...(options.args || ['service', 'install', mode])], platform: options.platform || 'darwin',
      versions: { node: options.version || '22.22.3' }, getuid: () => options.uid ?? uid, execPath: node, pid: 12345,
      env: { PATH: '/do-not-copy', PRIVATE_TOKEN: 'SYNTHETIC-ENV-SECRET' }, exit: () => assert.fail('unexpected exit') },
    console: { log: (...s) => logs.push(s.join(' ')), error: (...s) => logs.push(s.join(' ')) },
    async fetch(url, opts = {}) {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
      if (!fixture.runtime) throw Object.assign(new Error('offline'), { cause: { code: 'ECONNREFUSED' } });
      if (url.endsWith('/api/runtime')) return { ok: true, json: async () => ({ kind: 'switchboard-hub', home: fixture.identityHome || stateHome }) };
      assert.ok(url.endsWith('/api/restart'));
      if (opts.method === 'POST') {
        fixture.onRestart?.(JSON.parse(opts.body));
        return { ok: !fixture.rejectRestart, json: async () => fixture.rejectRestart ? { error: 'The restart impact has changed' } : { ok: true } };
      }
      return { ok: true, json: async () => fixture.impact };
    },
    require(name) {
      if (name === 'fs') return io;
      if (name === 'os') return { homedir: () => userHome };
      if (name === 'child_process') return { execFileSync: command, spawn: () => assert.fail('must not spawn a provider') };
      if (name === '../src/config') return { HOME: stateHome, load: () => { fixture.configLoads = (fixture.configLoads || 0) + 1; return cfg; }, readHubRuntime: () => fixture.readRuntime ? fixture.readRuntime() : fixture.runtime };
      if (name === '../src/setup') return { runSetup: (value) => { fixture.setup = value; } };
      assert.ok(['path', 'crypto'].includes(name), 'unexpected module: ' + name);
      return require(name);
    },
  };
  vm.createContext(sandbox); vm.runInContext(cliSource, sandbox);
  fixture.run = () => sandbox.cli.main();
  fixture.install = () => sandbox.cli.installService(mode, cfg);
  fixture.parsed = () => parsePlist(fs.readFileSync(plist, 'utf8'));
  fixture.mutations = () => calls.filter((c) => c.args && ['bootstrap', 'bootout'].includes(c.args[0]));
  fixture.clean = () => {
    assert.ok(!fs.existsSync(lock), 'installation lock released');
    assert.ok(!fs.readdirSync(agents).some((name) => name.endsWith('.tmp')), 'staged files cleaned');
  };
  fixture.prepareExisting = async () => {
    await fixture.install();
    fixture.original = fs.readFileSync(plist);
    fixture.saved = fixture.parsed();
    // A valid prior installation from an older Node path requires replacement.
    fixture.saved.ProgramArguments[0] = path.join(root, 'old-node', 'node');
    fixture.saved.EnvironmentVariables.PATH = fixture.saved.EnvironmentVariables.PATH.replace(path.dirname(node), path.join(root, 'old-node'));
    fs.writeFileSync(plist, 'previous valid plist (decoded by fake plutil)');
    fixture.previous = fs.readFileSync(plist);
    jobs.set(target, { pid: 101 });
    if (mode === 'hub') fixture.runtime = { pid: 101, port: cfg.port, instance: 'previous-instance' };
    calls.length = 0; logs.length = 0; fixture.bootstrapCount = 0;
  };
  return fixture;
}

(async () => {
  await check('service recovery commands remain usable with unreadable configuration', async () => {
    const source = fs.readFileSync(cliPath, 'utf8').replace(/main\(\)\.catch\([\s\S]*$/, '') + '\nglobalThis.run = main;';
    for (const args of [['restart', '--force'], ['service', 'uninstall', 'hub'], ['service', 'uninstall', 'node']]) {
      const calls = [];
      const sandbox = {
        process: { argv: [process.execPath, cliPath, ...args], platform: 'darwin', getuid: () => 123, exit: () => assert.fail('unexpected exit') },
        console: { log() {}, error() {} },
        require(name) {
          if (name === '../src/config') return { load() { assert.fail('must not load broken config'); }, readHubRuntime() { assert.fail('must not inspect broken registry'); } };
          if (name === 'child_process') return { execFileSync: (...values) => calls.push(values), spawn: () => assert.fail('must not spawn a provider') };
          if (name === 'os') return { homedir: () => home };
          if (name === 'fs') return { rmSync: (target) => assert.ok(target.startsWith(home + path.sep)) };
          return require(name);
        },
      };
      vm.createContext(sandbox);
      vm.runInContext(source, sandbox);
      await sandbox.run();
      assert.strictEqual(calls[0][0], 'launchctl');
      assert.strictEqual(calls.length, 1);
    }
  });
  await check('guided setup dispatch precedes runtime and config loading', async () => {
    for (const install of [false, true]) {
      const f = serviceFixture({ args: ['setup', ...(install ? ['--install'] : [])] });
      f.readRuntime = () => assert.fail('setup must own its runtime checks');
      await f.run();
      assert.strictEqual(f.setup.install, install);
      assert.strictEqual(f.configLoads, undefined);
      assert.strictEqual(f.calls.length, 0);
    }
  });
  await check('service preflight rejects unsupported systems, modes, sudo and missing node setup', async () => {
    for (const [options, pattern] of [
      [{ platform: 'linux' }, /macOS/], [{ args: ['service', 'install', 'other'] }, /install <hub\|node>/],
      [{ uid: 0 }, /without sudo/], [{ version: '18.0.0' }, /Node 20/],
      [{ mode: 'node', cfg: { hubToken: '' } }, /Join a hub/],
    ]) {
      const f = serviceFixture(options);
      await assert.rejects(f.run(), pattern);
      assert.strictEqual(f.mutations().length, 0);
      assert.ok(!fs.existsSync(f.plist));
      f.clean();
    }
    for (const unavailable of ['node', 'stateHome']) {
      const f = serviceFixture();
      f.beforeFs = (name, args) => { if (name === 'accessSync' && args[0] === f[unavailable]) throw Object.assign(new Error('synthetic inaccessible ' + unavailable), { code: 'EACCES' }); };
      await assert.rejects(f.install(), /synthetic inaccessible/);
      assert.strictEqual(f.mutations().length, 0); f.clean();
    }
  });
  await check('fresh service install saves only canonical paths and verifies hub or node honestly', async () => {
    for (const mode of ['hub', 'node']) {
      const f = serviceFixture({ mode });
      await f.run();
      const saved = f.parsed();
      assert.deepStrictEqual(saved.ProgramArguments, [f.node, f.script, mode]);
      assert.deepStrictEqual(Object.keys(saved.EnvironmentVariables).sort(), ['PATH', 'SWITCHBOARD_HOME']);
      assert.strictEqual(saved.EnvironmentVariables.SWITCHBOARD_HOME, f.stateHome);
      assert.ok(saved.EnvironmentVariables.PATH.startsWith(path.dirname(f.node) + ':'));
      assert.ok(saved.EnvironmentVariables.PATH.includes(path.join(f.userHome, '.local/bin')));
      assert.ok(saved.EnvironmentVariables.PATH.includes('/usr/bin:/bin:/usr/sbin:/sbin'));
      assert.ok(!fs.readFileSync(f.plist, 'utf8').includes('SYNTHETIC'));
      assert.ok(!fs.readFileSync(f.plist, 'utf8').includes('/do-not-copy'));
      assert.strictEqual(fs.statSync(f.plist).mode & 0o777, 0o600);
      assert.match(f.logs.join('\n'), mode === 'hub' ? /hub is reachable/ : /does not yet prove its connection or provider sign-ins/);
      assert.strictEqual(f.calls.filter((c) => c.url?.endsWith('/api/restart')).length, 0);
      f.clean();
    }
  });
  await check('existing service ownership, data home and custom settings are preserved by refusal', async () => {
    for (const change of ['owner', 'home', 'app', 'environment', 'path', 'options']) {
      const f = serviceFixture(); await f.prepareExisting();
      if (change === 'owner') f.owner = 502;
      if (change === 'home') f.saved.EnvironmentVariables.SWITCHBOARD_HOME = path.join(f.root, 'another-state');
      if (change === 'app') f.saved.Label = 'com.other.application';
      if (change === 'environment') f.saved.EnvironmentVariables.PRIVATE_TOKEN = 'SYNTHETIC-CUSTOM-SECRET';
      if (change === 'path') f.saved.EnvironmentVariables.PATH += ':/custom/bin';
      if (change === 'options') f.saved.WorkingDirectory = f.root;
      await assert.rejects(f.install(), /not owned|another application|custom settings/);
      assert.deepStrictEqual(fs.readFileSync(f.plist), f.previous);
      assert.strictEqual(f.mutations().length, 0);
      assert.ok(!f.logs.join('\n').includes('SYNTHETIC'));
      f.clean();
    }
    const link = serviceFixture();
    const original = path.join(link.root, 'unrelated.plist'); fs.writeFileSync(original, 'keep');
    fs.symlinkSync(original, link.plist);
    await assert.rejects(link.install(), /not owned/);
    assert.strictEqual(fs.readFileSync(original, 'utf8'), 'keep');
    assert.strictEqual(link.mutations().length, 0); link.clean();
  });
  await check('service install refuses unknown registrations, concurrent installers and the opposite role', async () => {
    for (const situation of ['unknown', 'lock', 'other-loaded', 'other-file']) {
      const f = serviceFixture();
      if (situation === 'unknown') f.jobs.set(f.target, { pid: 101 });
      if (situation === 'lock') fs.mkdirSync(f.lock);
      if (situation === 'other-loaded') f.jobs.set(`gui/${f.uid}/com.switchboard.node`, { pid: 101 });
      if (situation === 'other-file') fs.writeFileSync(path.join(f.agents, 'com.switchboard.node.plist'), 'keep');
      await assert.rejects(f.install(), /without its expected file|installation is in progress|other Switchboard role/);
      assert.strictEqual(f.mutations().length, 0);
      assert.ok(!fs.existsSync(f.plist));
      if (situation === 'lock') fs.rmdirSync(f.lock);
      f.clean();
    }
  });
  await check('exact healthy service reruns do not restart even while work is active', async () => {
    const f = serviceFixture(); await f.install();
    const before = fs.readFileSync(f.plist);
    f.calls.length = 0; f.impact.running = 2;
    await f.install();
    assert.deepStrictEqual(fs.readFileSync(f.plist), before);
    assert.strictEqual(f.mutations().length, 0);
    assert.strictEqual(f.calls.filter((c) => c.url?.endsWith('/api/restart')).length, 0);
    assert.match(f.logs.at(-1), /already installed and running/); f.clean();
  });
  await check('service replacement refuses active work and stale restart approval', async () => {
    for (const state of ['running', 'waiting', 'interrupted', 'stale']) {
      const f = serviceFixture(); await f.prepareExisting();
      if (state === 'interrupted') f.impact.interruptedRuns = [{ id: 'synthetic' }];
      else if (state === 'stale') f.rejectRestart = true;
      else f.impact[state] = 1;
      await assert.rejects(f.install(), /active work|restart impact has changed/);
      assert.deepStrictEqual(fs.readFileSync(f.plist), f.previous);
      assert.strictEqual(f.mutations().length, 0);
      const posts = f.calls.filter((c) => c.method === 'POST');
      assert.strictEqual(posts.length, state === 'stale' ? 1 : 0);
      if (posts.length) assert.deepStrictEqual(posts[0].body, { confirm: false, impactRevision: 'reviewed-revision' });
      f.clean();
    }
  });
  await check('idle replacement stages before a revision-checked non-forcing restart barrier', async () => {
    const f = serviceFixture(); await f.prepareExisting();
    f.onRestart = (body) => {
      assert.deepStrictEqual(body, { confirm: false, impactRevision: 'reviewed-revision' });
      assert.ok(f.calls.some((c) => c.bin === '/usr/bin/plutil' && c.args[0] === '-lint'));
      assert.ok(fs.readdirSync(f.agents).some((name) => name.endsWith('.previous')));
      assert.strictEqual(f.mutations().length, 0);
    };
    await f.install();
    assert.deepStrictEqual(f.mutations().map((c) => c.args[0]), ['bootout', 'bootstrap']);
    assert.strictEqual(f.runtime.pid, 202);
    assert.ok(!fs.readdirSync(f.agents).some((name) => name.endsWith('.previous'))); f.clean();
  });
  await check('a staged plist failure never stops the old service', async () => {
    const f = serviceFixture(); await f.prepareExisting();
    f.beforeCommand = (bin, args) => { if (bin === '/usr/bin/plutil' && args[0] === '-lint') throw new Error('synthetic lint failure'); };
    await assert.rejects(f.install(), /synthetic lint failure/);
    assert.deepStrictEqual(fs.readFileSync(f.plist), f.previous);
    assert.strictEqual(f.mutations().length, 0);
    assert.strictEqual(f.calls.filter((c) => c.method === 'POST').length, 0); f.clean();
  });
  await check('failed bootstrap rolls back only when no new job was registered', async () => {
    for (const existing of [false, true]) {
      const f = serviceFixture(); if (existing) await f.prepareExisting();
      f.bootstrap = (attempt) => { if (attempt === 1) throw new Error('synthetic bootstrap failure'); };
      await assert.rejects(f.install(), existing ? /previous login-service file was restored/ : /new login-service file was removed/);
      if (existing) { assert.deepStrictEqual(fs.readFileSync(f.plist), f.previous); assert.strictEqual(f.bootstrapCount, 2); }
      else assert.ok(!fs.existsSync(f.plist));
      assert.ok(!fs.readdirSync(f.agents).some((name) => name.endsWith('.previous'))); f.clean();
    }
    const failedRecovery = serviceFixture(); await failedRecovery.prepareExisting();
    failedRecovery.bootstrap = () => { throw new Error('synthetic unavailable launchd'); };
    await assert.rejects(failedRecovery.install(), /automatic recovery could not finish/);
    assert.deepStrictEqual(fs.readFileSync(failedRecovery.plist), failedRecovery.previous);
    assert.strictEqual(failedRecovery.bootstrapCount, 2); failedRecovery.clean();
    const renameFailure = serviceFixture(); await renameFailure.prepareExisting();
    renameFailure.beforeFs = (name, args) => { if (name === 'renameSync' && args[0].endsWith('.tmp')) throw new Error('synthetic rename failure'); };
    await assert.rejects(renameFailure.install(), /previous login-service file was restored/);
    assert.deepStrictEqual(fs.readFileSync(renameFailure.plist), renameFailure.previous);
    assert.strictEqual(renameFailure.bootstrapCount, 1); renameFailure.clean();
  });
  await check('a bootout error recovers a stopped service but preserves an uncertain one', async () => {
    for (const outcome of ['stopped', 'running', 'unknown']) {
      const f = serviceFixture(); await f.prepareExisting();
      let requested = false;
      f.beforeCommand = (bin, args) => {
        if (args[0] === 'bootout') {
          requested = true;
          if (outcome === 'stopped') { f.jobs.delete(f.target); f.runtime = null; }
          throw new Error('synthetic bootout failure');
        }
        if (requested && outcome === 'unknown' && args[0] === 'print') throw Object.assign(new Error('synthetic status failure'), { stderr: 'SYNTHETIC-LAUNCHD-SECRET' });
      };
      await assert.rejects(f.install(), outcome === 'stopped' ? /previous login-service file was restored/ : outcome === 'unknown' ? /state is uncertain.*backup is at/ : /not replaced/);
      assert.deepStrictEqual(fs.readFileSync(f.plist), f.previous);
      assert.strictEqual(f.bootstrapCount, outcome === 'stopped' ? 1 : 0);
      assert.strictEqual(fs.readdirSync(f.agents).some((name) => name.endsWith('.previous')), outcome === 'unknown'); f.clean();
    }
  });
  await check('uncertain bootstrap registration preserves the new file and previous backup', async () => {
    for (const uncertain of ['registered', 'inspection']) {
      const f = serviceFixture(); await f.prepareExisting();
      f.bootstrap = () => {
        if (uncertain === 'registered') f.jobs.set(f.target, { pid: 303 });
        else f.beforeCommand = (bin, args) => { if (args[0] === 'print') throw Object.assign(new Error('status failed'), { stderr: 'SYNTHETIC-LAUNCHD-SECRET' }); };
        throw new Error('synthetic bootstrap failure');
      };
      await assert.rejects(f.install(), (e) => /uncertain|could not be inspected/.test(e.message) && /previous file is preserved/.test(e.message) && !e.message.includes('SYNTHETIC'));
      assert.notDeepStrictEqual(fs.readFileSync(f.plist), f.previous);
      const backup = fs.readdirSync(f.agents).find((name) => name.endsWith('.previous'));
      assert.deepStrictEqual(fs.readFileSync(path.join(f.agents, backup)), f.previous);
      assert.strictEqual(f.mutations().filter((c) => c.args[0] === 'bootout').length, 1); f.clean();
    }
  });
  await check('hub health requires the installed launchd PID and expected data home', async () => {
    for (const mismatch of ['home', 'pid', 'instance']) {
      const f = serviceFixture(); await f.prepareExisting();
      let reads = 0;
      f.bootstrap = () => {
        if (mismatch === 'home') f.identityHome = path.join(f.root, 'other-data');
        if (mismatch === 'pid') f.readRuntime = () => ({ pid: 909, port: f.cfg.port, instance: 'wrong-pid' });
        if (mismatch === 'instance') f.readRuntime = () => ({ pid: 202, port: f.cfg.port, instance: 'changed-' + reads++ });
      };
      await assert.rejects(f.install(), /expected hub did not become reachable.*service file remains installed/);
      assert.ok(fs.existsSync(f.plist));
      assert.ok(fs.readdirSync(f.agents).some((name) => name.endsWith('.previous')));
      assert.strictEqual(f.mutations().length, 2); f.clean();
    }
    const node = serviceFixture({ mode: 'node' });
    let pid = 400;
    node.beforeCommand = (bin, args) => { if (args[0] === 'print' && node.bootstrapCount && args[1] === node.target) node.jobs.set(node.target, { pid: pid++ }); };
    await assert.rejects(node.install(), /did not keep a node process running.*service file remains installed/);
    assert.strictEqual(node.mutations().length, 1); node.clean();
  });
  await check('last-moment PID or plist changes are never stopped or overwritten', async () => {
    for (const race of ['pid', 'plist']) {
      const f = serviceFixture(); await f.prepareExisting();
      f.onRestart = () => {
        if (race === 'pid') f.jobs.set(f.target, { pid: 303 });
        else fs.writeFileSync(f.plist, 'concurrent file change');
      };
      await assert.rejects(f.install(), /changed after its review/);
      assert.strictEqual(f.mutations().length, 0);
      assert.strictEqual(fs.readFileSync(f.plist, 'utf8'), race === 'plist' ? 'concurrent file change' : f.previous.toString());
      f.clean();
    }
  });
  await check('running node and foreground hub replacement require a deliberate stop', async () => {
    const node = serviceFixture({ mode: 'node' }); await node.prepareExisting();
    await assert.rejects(node.install(), /node service is running/);
    assert.strictEqual(node.mutations().length, 0); node.clean();
    const manual = serviceFixture();
    manual.runtime = { pid: 101, port: manual.cfg.port, instance: 'manual' };
    await assert.rejects(manual.install(), /running outside this login service/);
    assert.strictEqual(manual.mutations().length, 0); manual.clean();
  });
  const cfg = config.load();
  cfg.port = 0;
  cfg.notify.mac = false;
  hub = await startHub(cfg, { quiet: true });
  config.save(cfg); // remember the test server's ephemeral port for CLI calls
  const base = `http://127.0.0.1:${cfg.port}`;
  const api = async (method, endpoint, body) => {
    const res = await fetch(base + endpoint, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  };

  await check('settings revisions prevent stale dashboard saves', async () => {
    const before = (await api('GET', '/api/config')).body;
    const saved = await api('PUT', '/api/config', { _revision: before._revision, quality: 'economy' });
    assert.strictEqual(saved.status, 200);
    assert.notStrictEqual(saved.body._revision, before._revision);
    const stale = await api('PUT', '/api/config', { _revision: before._revision, quality: 'max' });
    assert.strictEqual(stale.status, 409);
    assert.strictEqual(cfg.quality, 'economy');
    assert.ok(!('_revision' in JSON.parse(fs.readFileSync(file, 'utf8'))));
    assert.ok(!('token' in saved.body));
  });

  await check('lead settings are public, atomic, revision guarded and persisted', async () => {
    const initial = (await api('GET', '/api/config')).body;
    assert.deepStrictEqual(initial.lead, { provider: 'auto', model: '', effort: '' });
    const selected = await api('PUT', '/api/config', { _revision: initial._revision, lead: { provider: 'codex', model: 'codex-mid' } });
    assert.strictEqual(selected.status, 200);
    assert.deepStrictEqual(selected.body.lead, { provider: 'codex', model: 'codex-mid', effort: '' });
    assert.strictEqual((await api('PUT', '/api/config', { _revision: initial._revision, lead: { provider: 'grok' } })).status, 409);
    const before = fs.readFileSync(file, 'utf8');
    const invalid = await api('PUT', '/api/config', { quality: 'max', lead: { model: 'no-provider' } });
    assert.strictEqual(invalid.status, 400);
    assert.ok(invalid.body.fields.lead);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    const reset = await api('PUT', '/api/config', { lead: { provider: 'auto' } });
    assert.deepStrictEqual(reset.body.lead, { provider: 'auto', model: '', effort: '' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).lead, reset.body.lead);
  });

  await check('shared catalog saves use the existing atomic settings revision', async () => {
    const before = (await api('GET', '/api/config')).body;
    const saved = await api('PUT', '/api/config', { _revision: before._revision, connections: [{ id: 'shared-key', name: 'Example service', kind: 'key', keyRef: 'EXAMPLE_API_KEY' }] });
    assert.strictEqual(saved.status, 200);
    const current = (await api('GET', '/api/connections')).body;
    assert.strictEqual(current.revision, saved.body._revision);
    assert.strictEqual(current.connections[0].status, 'needs-key');
    assert.strictEqual((await api('PUT', '/api/config', { _revision: before._revision, connections: [] })).status, 409);
    const disk = fs.readFileSync(file, 'utf8');
    assert.strictEqual((await api('PUT', '/api/config', { quality: 'max', connections: [{ id: 'bad', name: 'Bad', kind: 'key', apiKey: 'do-not-save' }] })).status, 400);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), disk);
    assert.strictEqual((await api('POST', '/api/connections/shared-key/check', {})).status, 409);
    assert.strictEqual((await api('POST', '/api/connections/shared-key/check', { expectedFingerprint: current.connections[0].fingerprint, confirmed: 'yes' })).status, 400);
    const checked = await api('POST', '/api/connections/shared-key/check', { expectedFingerprint: current.connections[0].fingerprint });
    assert.strictEqual(checked.status, 200);
    assert.strictEqual(checked.body.connections[0].status, 'needs-key');
    assert.ok(checked.body.connections[0].checkedAt);
  });

  await check('connection readiness exposes key names without leaking or discarding credentials', async () => {
    const secret = 'synthetic-value-never-returned';
    assert.strictEqual((await api('PUT', '/api/keys', { name: 'EXAMPLE_API_KEY', value: secret })).status, 200);
    const view = (await api('GET', '/api/connections')).body;
    assert.strictEqual(view.connections[0].status, 'ready');
    assert.match(view.connections[0].message, /not been tested/);
    assert.ok(!JSON.stringify(view).includes(secret));
    assert.ok(!JSON.stringify((await api('GET', '/api/state')).body).includes(secret));
    const keys = path.join(home, 'keys.json');
    const damaged = '{"EXAMPLE_API_KEY":"' + secret + '"';
    fs.writeFileSync(keys, damaged);
    const broken = (await api('GET', '/api/connections')).body;
    assert.strictEqual(broken.connections[0].status, 'needs-attention');
    assert.ok(!JSON.stringify(broken).includes(secret));
    const save = await api('PUT', '/api/keys', { name: 'OTHER_API_KEY', value: 'nope' });
    assert.strictEqual(save.status, 400); assert.ok(!JSON.stringify(save).includes(secret));
    assert.strictEqual(fs.readFileSync(keys, 'utf8'), damaged);
    fs.unlinkSync(keys);
    assert.strictEqual((await api('PUT', '/api/config', { connections: [] })).status, 200);
  });

  await check('manual connection confirmation is bound to the reviewed descriptor and revoked on edits', async () => {
    const metadata = { id: 'shared-plugin', name: 'Example plugin', kind: 'plugin', provider: 'codex', account: 'Work account' };
    assert.strictEqual((await api('PUT', '/api/config', { connections: [metadata] })).status, 200);
    const first = (await api('GET', '/api/connections')).body.connections[0];
    assert.strictEqual(first.status, 'needs-check');
    const checked = await api('POST', '/api/connections/shared-plugin/check', { expectedFingerprint: first.fingerprint, confirmed: true });
    assert.strictEqual(checked.status, 200); assert.strictEqual(checked.body.connections[0].status, 'ready');
    assert.match(checked.body.connections[0].message, /confirmed by you/);
    assert.strictEqual((await api('PUT', '/api/config', { connections: [{ ...metadata, account: 'Different account' }] })).status, 200);
    assert.strictEqual((await api('POST', '/api/connections/shared-plugin/check', { expectedFingerprint: first.fingerprint, confirmed: true })).status, 409);
    assert.strictEqual((await api('GET', '/api/connections')).body.connections[0].status, 'needs-check');
    assert.strictEqual((await api('PUT', '/api/config', { connections: [metadata] })).status, 200);
    assert.strictEqual((await api('GET', '/api/connections')).body.connections[0].status, 'needs-check', 'restoring old fields must not resurrect old consent');
    const second = (await api('GET', '/api/connections')).body.connections[0];
    assert.strictEqual((await api('POST', '/api/connections/shared-plugin/check', { expectedFingerprint: second.fingerprint, confirmed: true })).status, 200);
    await api('PUT', '/api/config', { connections: [] });
    assert.ok(!hub.orch.state.connectionChecks['shared-plugin']);
    assert.strictEqual((await api('POST', '/api/connections/shared-plugin/check', { expectedFingerprint: second.fingerprint })).status, 404);
  });

  const serviceMetadata = (id = 'voice-service') => ({ id, name: 'Studio voice account', kind: 'key', service: 'elevenlabs', keyRef: 'ELEVENLABS_API_KEY', account: 'Synthetic QA account' });
  const serviceView = async (id = 'voice-service') => (await api('GET', '/api/connections')).body.connections.find((row) => row.id === id);
  const withServiceFetch = async (handler, fn) => {
    const actual = globalThis.fetch;
    globalThis.fetch = (url, options) => String(url) === 'https://api.elevenlabs.io/v1/user' ? handler(url, options) : actual(url, options);
    try { await fn(); } finally { globalThis.fetch = actual; }
  };
  const accountResponse = () => new Response(JSON.stringify({ user_id: 'synthetic-user', workspace_id: 'synthetic-workspace', xi_api_key_preview: 'synthetic-service-secret' }));
  await check('connection key changes require a saved reviewed hub key connection and never echo the value', async () => {
    assert.strictEqual((await api('PUT', '/api/connections/not-saved/key', { expectedFingerprint: 'draft', value: 'synthetic-service-secret' })).status, 404);
    await api('PUT', '/api/config', { connections: [serviceMetadata(), { id: 'not-a-key', name: 'Plugin', kind: 'plugin', provider: 'codex' }] });
    const row = await serviceView();
    assert.strictEqual((await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: 'stale', value: 'synthetic-service-secret' })).status, 409);
    assert.strictEqual((await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: row.fingerprint, value: null })).status, 400);
    const plugin = await serviceView('not-a-key');
    assert.strictEqual((await api('PUT', '/api/connections/not-a-key/key', { expectedFingerprint: plugin.fingerprint, value: 'synthetic-service-secret' })).status, 400);
    const saved = await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: row.fingerprint, value: 'synthetic-service-secret' });
    assert.strictEqual(saved.status, 200); assert.ok(saved.body.keys.includes('ELEVENLABS_API_KEY'));
    assert.ok(!JSON.stringify(saved.body).includes('synthetic-service-secret'));
    assert.strictEqual((await serviceView()).verification, null);
    const before = fs.readFileSync(path.join(home, 'keys.json'), 'utf8');
    assert.strictEqual((await api('PUT', '/api/keys', { name: 'OPENAI_API_KEY', value: 'must-not-save' })).status, 400);
    assert.strictEqual(fs.readFileSync(path.join(home, 'keys.json'), 'utf8'), before);
  });
  await check('live service intent is explicit and only a saved enabled ElevenLabs key can make a request', async () => {
    let requests = 0;
    await withServiceFetch(async () => { requests++; return accountResponse(); }, async () => {
      const initial = await serviceView();
      assert.strictEqual((await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: initial.fingerprint })).status, 200);
      assert.strictEqual(requests, 0);
      assert.strictEqual((await api('POST', '/api/connections/not-saved/check', { expectedFingerprint: 'draft', mode: 'live' })).status, 404);
      for (const patch of [{ service: '' }, { service: 'other' }, { enabled: false }, { machine: 'remote-missing' }, { keyRef: 'MISSING_SERVICE_KEY' }]) {
        await api('PUT', '/api/config', { connections: [{ ...serviceMetadata(), ...patch }] });
        const row = await serviceView();
        assert.strictEqual((await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint, mode: 'live' })).status, 400);
      }
      assert.strictEqual(requests, 0);
    });
    await api('PUT', '/api/config', { connections: [serviceMetadata()] });
  });
  await check('live verification returns narrow evidence, survives local checks, and exposes no key identity', async () => {
    await withServiceFetch(async (_url, options) => { assert.strictEqual(options.headers['xi-api-key'], 'synthetic-service-secret'); return accountResponse(); }, async () => {
      const row = await serviceView();
      const checked = await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint, mode: 'live' });
      assert.strictEqual(checked.status, 200);
      const result = checked.body.connections[0];
      assert.strictEqual(result.status, 'ready'); assert.strictEqual(result.verification.status, 'verified');
      assert.deepStrictEqual([result.verification.accountId, result.verification.workspaceId], ['synthetic-user', 'synthetic-workspace']);
      const identity = require('../src/connections').keyIdentity('synthetic-service-secret');
      assert.ok(!JSON.stringify(checked.body).includes(identity)); assert.ok(!JSON.stringify(checked.body).includes('synthetic-service-secret'));
      const state = JSON.stringify((await api('GET', '/api/state')).body);
      assert.ok(!state.includes(identity)); assert.ok(!state.includes('synthetic-service-secret')); assert.ok(!state.includes('keyIdentities'));
      hub.orch.flush();
      const persisted = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
      assert.deepStrictEqual(persisted.connectionChecks[row.id].verification, result.verification);
      assert.strictEqual(persisted.connectionChecks[row.id].keyIdentity, identity);
      assert.ok(!JSON.stringify(persisted).includes('synthetic-service-secret'));
      const local = await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint });
      assert.deepStrictEqual(local.body.connections[0].verification, result.verification);
    });
  });
  await check('failed live checks distinguish restricted account details without leaking service errors', async () => {
    await withServiceFetch(async () => new Response(JSON.stringify({ secret: 'synthetic-service-secret', detail: 'private account error' }), { status: 403 }), async () => {
      const row = await serviceView();
      const checked = await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint, mode: 'live' });
      assert.strictEqual(checked.status, 200); assert.strictEqual(checked.body.connections[0].status, 'ready');
      assert.strictEqual(checked.body.connections[0].verification.status, 'failed');
      assert.match(checked.body.connections[0].verification.message, /account details.*403/);
      assert.ok(!JSON.stringify(checked.body).includes('private account error')); assert.ok(!JSON.stringify(checked.body).includes('synthetic-service-secret'));
    });
  });
  await check('one key replacement invalidates every referencing connection including when the old key returns', async () => {
    await api('PUT', '/api/config', { connections: [serviceMetadata(), serviceMetadata('second-voice')] });
    await withServiceFetch(async () => accountResponse(), async () => {
      for (const id of ['voice-service', 'second-voice']) {
        const row = await serviceView(id);
        assert.strictEqual((await api('POST', `/api/connections/${id}/check`, { expectedFingerprint: row.fingerprint, mode: 'live' })).status, 200);
        assert.strictEqual((await serviceView(id)).verification.status, 'verified');
      }
    });
    const row = await serviceView();
    assert.strictEqual((await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: row.fingerprint, value: 'replacement-service-secret' })).status, 200);
    assert.ok((await api('GET', '/api/connections')).body.connections.every((r) => r.verification === null));
    await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: 'synthetic-service-secret' });
    assert.ok((await api('GET', '/api/connections')).body.connections.every((r) => r.verification === null));
    hub.orch.flush();
    const persisted = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    assert.ok(!persisted.connectionChecks['voice-service']); assert.ok(!persisted.connectionChecks['second-voice']);
  });
  await check('in-flight live tests refuse duplicates and reject metadata or key changes before saving evidence', async () => {
    for (const change of ['metadata', 'scoped-key', 'legacy-key', 'external-key']) {
      await api('PUT', '/api/config', { connections: [serviceMetadata()] });
      await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: 'synthetic-service-secret' });
      let release, started;
      const entered = new Promise((resolve) => { started = resolve; });
      await withServiceFetch(async () => { started(); return new Promise((resolve) => { release = () => resolve(accountResponse()); }); }, async () => {
        const row = await serviceView();
        const pending = api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint, mode: 'live' });
        await entered;
        assert.strictEqual((await api('POST', '/api/connections/voice-service/check', { expectedFingerprint: row.fingerprint, mode: 'live' })).status, 409);
        if (change === 'metadata') {
          await api('PUT', '/api/config', { connections: [{ ...serviceMetadata(), account: 'changed' }] });
          await api('PUT', '/api/config', { connections: [serviceMetadata()] });
        } else if (change === 'scoped-key') {
          await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: row.fingerprint, value: 'replacement-service-secret' });
          await api('PUT', '/api/connections/voice-service/key', { expectedFingerprint: row.fingerprint, value: 'synthetic-service-secret' });
        } else if (change === 'legacy-key') {
          await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: 'replacement-service-secret' });
        } else config.setKey('ELEVENLABS_API_KEY', 'external-replacement');
        release(); const result = await pending;
        assert.strictEqual(result.status, 409); assert.match(result.body.error, /changed during/);
        assert.strictEqual((await serviceView()).verification, null);
      });
    }
    await api('PUT', '/api/config', { connections: [] });
    await api('PUT', '/api/keys', { name: 'ELEVENLABS_API_KEY', value: '' });
  });

  await check('invalid mixed patches and malformed JSON leave settings unchanged', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const bad = await api('PUT', '/api/config', { quality: 'max', maxParallel: 1.5 });
    assert.strictEqual(bad.status, 400);
    assert.ok(bad.body.fields.maxParallel);
    assert.strictEqual(cfg.quality, 'economy');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.strictEqual((await api('PUT', '/api/config', '{bad')).status, 400);
    assert.strictEqual((await api('PUT', '/api/config', [])).status, 400);
  });

  await check('disk failure reports failure without applying the candidate in memory', async () => {
    const rename = fs.renameSync;
    const before = config.publicView(cfg);
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error('Synthetic disk failure'), { code: 'EIO' });
      return rename(from, to);
    };
    try {
      const failed = await api('PUT', '/api/config', { quality: 'max' });
      assert.strictEqual(failed.status, 500);
      assert.deepStrictEqual(config.publicView(cfg), before);
    } finally { fs.renameSync = rename; }
  });

  await check('About you detects concurrent updates and refuses silent truncation', async () => {
    assert.strictEqual((await api('PUT', '/api/profile', { text: 'First', expected: '' })).status, 200);
    assert.strictEqual((await api('PUT', '/api/profile', { text: 'Newer', expected: 'First' })).status, 200);
    assert.strictEqual((await api('PUT', '/api/profile', { text: 'Stale', expected: 'First' })).status, 409);
    const long = await api('PUT', '/api/profile', { text: 'x'.repeat(6001), expected: 'Newer' });
    assert.strictEqual(long.status, 400);
    assert.ok(long.body.fields.text);
    assert.strictEqual(config.loadProfile(), 'Newer');
  });

  await check('CLI token rotation changes the running hub and survives later saves', async () => {
    const old = cfg.token;
    const rotated = await cli('link', '--new');
    assert.match(rotated.stdout, /old one has stopped working/);
    assert.notStrictEqual(cfg.token, old);
    assert.ok(rotated.stdout.includes(cfg.token));
    const token = cfg.token;
    assert.strictEqual((await api('PUT', '/api/config', { lean: false })).status, 200);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, token);
    assert.strictEqual((await api('POST', '/api/login', { token: old })).status, 401);
    assert.strictEqual((await api('POST', '/api/login', { token })).status, 200);
  });

  await check('starting another hub cannot overwrite the running hub configuration', async () => {
    const before = fs.readFileSync(file, 'utf8');
    await assert.rejects(cli('hub', '--lan'), (e) => /already running/.test(e.stderr));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    await assert.rejects(cli('config', 'restore'), (e) => /Stop the hub/.test(e.stderr));
  });

  await check('a starter that loses registration cannot recover or flush shared state', async () => {
    const stateFile = path.join(home, 'state.json');
    const before = fs.readFileSync(stateFile, 'utf8');
    const configBefore = fs.readFileSync(file, 'utf8');
    const runtime = config.readHubRuntime();
    const readRuntime = config.readHubRuntime;
    const rename = fs.renameSync;
    let stateWrites = 0;
    // Simulate both starters seeing an empty registry before the first one wins.
    // registerHubRuntime still reads the actual record and rejects this loser.
    config.readHubRuntime = () => null;
    fs.renameSync = (from, to) => { if (to === stateFile) stateWrites++; return rename(from, to); };
    try {
      await assert.rejects(startHub({ ...cfg, port: 0 }, { quiet: true, persistConfig: true }), /already registered/);
      assert.strictEqual(stateWrites, 0, 'the losing starter must not construct or shut down an orchestrator');
      assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), configBefore, 'the losing starter must not save startup flags');
    } finally { config.readHubRuntime = readRuntime; fs.renameSync = rename; }
    assert.deepStrictEqual(config.readHubRuntime(), runtime, 'the running hub keeps its registration');
  });

  await check('runtime discovery blocks recovery when the backup has a different port', async () => {
    const backupFile = path.join(home, 'config.json.bak');
    const before = fs.readFileSync(backupFile, 'utf8');
    const backup = JSON.parse(before);
    backup.port = 0;
    fs.writeFileSync(backupFile, JSON.stringify(backup));
    try {
      await assert.rejects(cli('config', 'restore'), (e) => /Stop the hub/.test(e.stderr));
      assert.strictEqual(config.readHubRuntime().port, cfg.port);
    } finally { fs.writeFileSync(backupFile, before); }
  });

  await check('a missing primary is not recreated by CLI while its hub is running', async () => {
    const before = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    try {
      await assert.rejects(cli('hub', '--lan'), (e) => /already running/.test(e.stderr));
      assert.ok(!fs.existsSync(file));
    } finally { fs.writeFileSync(file, before); }
  });

  await check('CLI restart explains waiting work and refuses it without confirmation', async () => {
    const th = hub.orch.createThread({ title: 'Waiting test project' });
    hub.orch.state.runs.restartPreview = { id: 'restartPreview', threadId: th.id, status: 'waiting', taskIds: [], request: 'offline preview' };
    try {
      await assert.rejects(cli('restart'), (e) => /Waiting test project/.test(e.stdout) && /--confirm/.test(e.stderr));
      assert.ok(!hub.orch.stopped, 'preview never stops the hub');
    } finally { delete hub.orch.state.runs.restartPreview; }
  });

  hub.orch.shutdown();
  await new Promise((resolve) => hub.server.close(resolve));
  hub = null;
  assert.strictEqual(config.readHubRuntime(), null, 'closed hub removes its runtime record');
  await check('failed startup persistence releases ownership without recovering shared history', async () => {
    const candidate = config.load();
    candidate.port = 0;
    const before = fs.readFileSync(file, 'utf8');
    const stateBefore = fs.readFileSync(path.join(home, 'state.json'), 'utf8');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === file) throw new Error('Synthetic startup save failure');
      return rename(from, to);
    };
    try { await assert.rejects(startHub(candidate, { quiet: true, persistConfig: true }), /Synthetic startup save failure/); }
    finally { fs.renameSync = rename; }
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(config.readHubRuntime(), null);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.strictEqual(fs.readFileSync(path.join(home, 'state.json'), 'utf8'), stateBefore);
  });
  for (const [action, args] of [
    ['startup', ['hub', '--port', '0', '--lan']],
    ['token rotation', ['link', '--new']],
    ['backup restore', ['config', 'restore']],
  ]) await check(`a CLI ${action} that loses after its offline probe cannot change saved settings`, async () => {
    const ready = path.join(home, 'startup-probe-ready');
    const release = path.join(home, 'startup-probe-release');
    const preload = path.join(home, 'pause-offline-probe.cjs');
    // Hold a real CLI after the connection was refused but before its caller
    // handles that answer. Another hub can win during this normal async gap.
    fs.writeFileSync(preload, `
      const fs = require('fs');
      const originalFetch = global.fetch;
      global.fetch = async (...args) => {
        try { return await originalFetch(...args); }
        catch (e) {
          if (e.cause?.code === 'ECONNREFUSED') {
            fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
            const deadline = Date.now() + 6000;
            while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline)
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
          throw e;
        }
      };
    `);
    const loser = spawn(process.execPath, ['-r', preload, cliPath, ...args], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    loser.stderr.on('data', (chunk) => { errors += chunk; });
    const exited = new Promise((resolve, reject) => { loser.once('exit', resolve); loser.once('error', reject); });
    try {
      const deadline = Date.now() + 6000;
      while (!fs.existsSync(ready) && Date.now() < deadline && loser.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(fs.existsSync(ready), 'the second CLI reached its offline probe');
      const winner = config.load();
      hub = await startHub(winner, { quiet: true, persistConfig: true });
      const before = fs.readFileSync(file, 'utf8');
      const backupBefore = fs.readFileSync(file + '.bak', 'utf8');
      fs.writeFileSync(release, 'go');
      assert.notStrictEqual(await exited, 0);
      assert.match(errors, /already running|running hub|Stop the hub/i);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
      assert.strictEqual(fs.readFileSync(file + '.bak', 'utf8'), backupBefore);
      const response = await fetch(`http://127.0.0.1:${winner.port}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxParallel: 3 }) });
      assert.strictEqual(response.status, 200, 'the winner can still save without an external-file conflict');
    } finally {
      if (loser.exitCode === null) { loser.kill('SIGTERM'); await exited; }
      if (hub) { hub.orch.shutdown(); await new Promise((resolve) => hub.server.close(resolve)); hub = null; }
      for (const target of [ready, release, preload]) fs.rmSync(target, { force: true });
    }
  });
  await check('reading the existing offline link preserves the recovery backup', async () => {
    const before = fs.readFileSync(file + '.bak', 'utf8');
    await cli('link');
    assert.strictEqual(fs.readFileSync(file + '.bak', 'utf8'), before);
  });
  await check('offline token rotation still works', async () => {
    const old = config.load().token;
    const changed = await cli('link', '--new');
    assert.match(changed.stdout, /when the hub starts/);
    assert.notStrictEqual(config.load().token, old);
  });

  await check('an unrelated listener never permits a fallback disk write', async () => {
    other = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ kind: 'other' })); });
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    const next = config.load();
    next.port = other.address().port;
    config.save(next);
    const before = fs.readFileSync(file, 'utf8');
    await assert.rejects(cli('link', '--new'), (e) => /different or older hub/.test(e.stderr));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    await new Promise((resolve) => other.close(resolve));
    other = null;
  });

  await check('CLI recovery preserves the damaged original and does not print secrets', async () => {
    const backup = config.loadBackup();
    fs.writeFileSync(file, '{damaged');
    const restored = await cli('config', 'restore');
    assert.match(restored.stdout, /Restored the last good/);
    assert.ok(!restored.stdout.includes(backup.token));
    assert.strictEqual(config.load().token, backup.token);
    assert.ok(fs.readdirSync(home).some((name) => name.startsWith('config.json.') && fs.statSync(path.join(home, name)).isFile() && fs.readFileSync(path.join(home, name), 'utf8') === '{damaged'));
  });

  console.log(`\n  ${n} configuration API and CLI checks passed\n`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => {
  if (hub) { hub.orch.shutdown(); await new Promise((resolve) => hub.server.close(resolve)); }
  if (other) await new Promise((resolve) => other.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
});
