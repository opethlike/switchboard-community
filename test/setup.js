'use strict';
// Temporary files and fake terminal/vendor/process boundaries only.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { EventEmitter } = require('events');
const root = path.resolve(__dirname, '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-setup-test-'));
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok  ' + name); }
const plain = (value) => JSON.parse(JSON.stringify(value));
function harness({ answers = [], rootUser = false, platform = 'darwin', interactive = true, loaded = false, inspectError = false, existing = false, spawnFails = false, portBusy = false } = {}) {
  const home = fs.mkdtempSync(path.join(temporary, 'user-'));
  const stateHome = path.join(home, 'state');
  const prior = process.env.SWITCHBOARD_HOME;
  process.env.SWITCHBOARD_HOME = stateHome;
  const configPath = require.resolve('../src/config');
  delete require.cache[configPath];
  const config = require(configPath);
  if (prior === undefined) delete process.env.SWITCHBOARD_HOME; else process.env.SWITCHBOARD_HOME = prior;
  const load = config.load;
  config.load = (opts) => { const cfg = load(opts); cfg.machineName = 'Setup test Mac'; cfg.workspaceRoot = path.join(home, 'workspaces'); return cfg; };
  if (existing) config.save(config.load({ persist: false }));
  const calls = [], output = [], catalog = {};
  for (const id of ['claude', 'codex', 'grok', 'gemini', 'muse', 'local']) catalog[id] = { installed: false, authed: false };
  let checks = 0;
  const provider = {
    childEnv: (extra) => ({ PATH: '/usr/bin:/bin', ...extra }),
    which: (id) => '/fake/' + id,
    detectAll: async () => catalog,
    ADAPTERS: Object.fromEntries(Object.keys(catalog).map((id) => [id, { detect: async () => { checks++; return catalog[id]; } }])),
  };
  const fakeProcess = { pid: process.pid, platform, getuid: () => rootUser ? 0 : 501, versions: { node: '22.22.3' }, execPath: '/fake/runtime/bin/node', stdin: { isTTY: interactive }, stdout: { isTTY: interactive }, env: {} };
  const fakeNet = { createServer() { const server = new EventEmitter(); server.close = (fn) => fn(); server.listen = (port, host, fn) => queueMicrotask(() => portBusy ? server.emit('error', new Error('busy')) : fn()); return server; } };
  const context = {
    __dirname: path.join(root, 'src'), module: { exports: {} }, process: fakeProcess,
    console: { log: (...args) => output.push(args.join(' ')) }, Buffer, AbortController, AbortSignal,
    fetch: async (url) => { calls.push({ download: url }); return { ok: true, url, text: async () => '#!/bin/sh\n# fake installer never executed\n' }; },
    require(name) {
      if (name === './config') return config;
      if (name === './providers') return provider;
      if (name === 'os') return { ...os, homedir: () => home, tmpdir: () => temporary };
      if (name === 'net') return fakeNet;
      if (name === 'child_process') return {
        spawnSync(cmd, args) { calls.push({ inspect: cmd, args: plain(args) }); return { status: inspectError ? 1 : loaded ? 0 : 113, stderr: inspectError ? 'unexpected failure' : loaded ? '' : 'Could not find service' }; },
        spawn(cmd, args, options) { calls.push({ spawn: cmd, args: plain(args), env: plain(options.env) }); const child = new EventEmitter(); queueMicrotask(() => child.emit('exit', spawnFails ? 1 : 0)); return child; },
      };
      if (name === 'readline/promises') return { createInterface() { const rl = new EventEmitter(); rl.question = async (prompt) => { output.push(prompt); if (!answers.length) throw new Error('Unscripted prompt: ' + prompt); return answers.shift(); }; rl.close = () => rl.emit('close'); return rl; } };
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/setup.js'), 'utf8'), context);
  return { home, stateHome, config, calls, output, catalog, context, api: context.module.exports, checks: () => checks };
}
// Defaults after provider selection: name, folder, quality, lead, access,
// concurrency, sharing, port, login service, final Save, start now.
const laterAnswers = () => ['later', '', '', '', '', '', '', '', '18771', 'no', 'yes', 'no'];

(async () => {
  await test('unsupported platforms, sudo and noninteractive setup refuse before creating state', async () => {
    for (const options of [{ platform: 'win32' }, { rootUser: true }, { interactive: false }]) {
      const h = harness(options);
      await assert.rejects(h.api.runSetup(), /macOS|sudo|interactive/);
      assert.equal(fs.existsSync(h.stateHome), false);
      assert.equal(h.calls.length, 0);
    }
  });
  await test('loaded or uninspectable login services block setup before saving', async () => {
    for (const options of [{ loaded: true }, { inspectError: true }]) {
      const h = harness(options);
      await assert.rejects(h.api.runSetup(), /loaded|Could not confirm/);
      assert.equal(fs.existsSync(path.join(h.stateHome, 'config.json')), false);
    }
  });
  await test('a legacy occupied saved port is not treated as an offline hub', async () => {
    const h = harness({ existing: true, portBusy: true });
    const before = fs.readFileSync(path.join(h.stateHome, 'config.json'));
    await assert.rejects(h.api.runSetup(), /saved dashboard port is occupied/);
    assert.deepEqual(fs.readFileSync(path.join(h.stateHome, 'config.json')), before);
  });
  await test('fresh setup saves valid port and sharing through the full config validator', async () => {
    const h = harness({ answers: laterAnswers() });
    await h.api.runSetup();
    const cfg = h.config.load({ persist: false });
    assert.equal(cfg.port, 18771); assert.equal(cfg.lan, false); assert.equal(cfg.maxParallel, 4);
    assert.deepEqual(cfg.disabledProviders, ['claude', 'codex', 'grok', 'gemini', 'muse', 'local']);
    assert.equal(h.calls.some((c) => c.spawn || c.download), false);
    assert.match(h.output.join('\n'), /A Project Manager subscription still needs setup/);
  });
  await test('setup accepts unlimited agents and preserves it as the default on rerun', async () => {
    for (const existing of [false, true]) {
      const answers = laterAnswers(); answers[6] = existing ? '' : 'Unlimited';
      const h = harness({ existing, answers });
      if (existing) { const cfg = h.config.load({ persist: false }); cfg.maxParallel = null; h.config.save(cfg); }
      await h.api.runSetup();
      assert.equal(h.config.load({ persist: false }).maxParallel, null);
      assert.match(h.output.join('\n'), /Agents at once: Unlimited/);
    }
  });
  await test('the last provider can be selected and retained as the saved default', async () => {
    for (const existing of [false, true]) {
      const h = harness({ existing, answers: [existing ? '' : '6', 'no', '', ...laterAnswers().slice(1)] });
      if (existing) {
        const cfg = h.config.load({ persist: false });
        cfg.disabledProviders = ['claude', 'codex', 'grok', 'gemini', 'muse'];
        h.config.save(cfg);
      }
      await h.api.runSetup();
      assert.equal(h.config.load({ persist: false }).disabledProviders.includes('local'), false);
      assert.equal(h.output.some(line => line.includes('For example:')), false);
      assert.equal(h.calls.some(c => c.spawn || c.download), false);
    }
  });
  await test('cancelled final Save preserves existing settings, token, keys and connections', async () => {
    const answers = laterAnswers(); answers[answers.length - 2] = 'no'; answers.pop();
    const h = harness({ existing: true, answers });
    const file = path.join(h.stateHome, 'config.json');
    const before = fs.readFileSync(file);
    fs.writeFileSync(path.join(h.stateHome, 'keys.json'), '{"EXAMPLE_KEY":"synthetic"}');
    await h.api.runSetup();
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.readFileSync(path.join(h.stateHome, 'keys.json'), 'utf8'), '{"EXAMPLE_KEY":"synthetic"}');
  });
  await test('changed-on-disk config is refused at final Save', async () => {
    const h = harness({ existing: true, answers: laterAnswers() });
    const originalSave = h.config.save;
    h.config.save = (candidate, source) => {
      const file = path.join(h.stateHome, 'config.json');
      const data = JSON.parse(fs.readFileSync(file)); data.machineName = 'Changed elsewhere'; fs.writeFileSync(file, JSON.stringify(data));
      return originalSave(candidate, source);
    };
    await assert.rejects(h.api.runSetup(), /changed outside this window/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.stateHome, 'config.json'))).machineName, 'Changed elsewhere');
  });
  await test('existing project connection metadata and exact lead model survive a normal rerun', async () => {
    const h = harness({ existing: true, answers: ['2', 'no', ...laterAnswers().slice(1)] });
    const cfg = h.config.load({ persist: false });
    cfg.lead = { provider: 'codex', model: 'saved-model', effort: 'high' }; cfg.connections = [{ id: 'example', name: 'Example', kind: 'key', keyRef: '', account: '', machine: 'hub', provider: '', command: '', app: '', setup: '', enabled: false }]; h.config.save(cfg);
    h.catalog.codex = { installed: true, authed: true, bin: '/fake/codex' };
    await h.api.runSetup();
    const saved = h.config.load({ persist: false });
    assert.equal(saved.lead.model, 'saved-model'); assert.equal(saved.lead.effort, 'high'); assert.equal(saved.connections[0].id, 'example');
  });
  await test('provider installs and sign-ins require separate explicit answers', async () => {
    const h = harness({ answers: ['2', 'yes', ...laterAnswers().slice(1)] });
    await h.api.runSetup();
    assert.deepEqual(h.calls.filter((c) => c.download).map((c) => c.download), ['https://chatgpt.com/codex/install.sh']);
    assert.equal(h.calls.filter((c) => c.spawn).length, 1);
    assert.equal(h.calls.find((c) => c.spawn).spawn, '/bin/sh');
    assert.equal(h.calls.find((c) => c.spawn).env.SWITCHBOARD_HOME, path.resolve(h.stateHome));
    assert.equal(fs.readdirSync(temporary).some((name) => name.startsWith('switchboard-provider-')), false);
  });
  await test('provider login receives terminal ownership without a model prompt or API-key entry', async () => {
    const h = harness({ answers: ['1', 'yes', ...laterAnswers().slice(1)] });
    h.catalog.claude = { installed: true, authed: false, bin: '/fake/claude' };
    await h.api.runSetup();
    const login = h.calls.find((c) => c.spawn);
    assert.equal(login.spawn, '/fake/claude'); assert.deepEqual(login.args, ['auth', 'login', '--claudeai']);
    assert.equal(h.calls.some((c) => c.download), false);
  });
  await test('a failed login service is reported as failure while saved settings remain', async () => {
    const answers = laterAnswers(); answers[9] = 'yes'; answers.pop();
    const h = harness({ answers, spawnFails: true });
    await assert.rejects(h.api.runSetup(), /Settings are saved.*Retry:/s);
    assert.equal(h.config.load({ persist: false }).port, 18771);
  });
  await test('existing saved autostart is described as retained when not started here', async () => {
    const h = harness({ answers: laterAnswers() });
    const file = path.join(h.home, 'Library/LaunchAgents/com.switchboard.hub.plist');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'saved-service');
    await h.api.runSetup();
    assert.equal(fs.readFileSync(file, 'utf8'), 'saved-service');
    assert.match(h.output.join('\n'), /existing saved service kept unchanged/);
  });
  await test('stable installation excludes source state and pins Node with safe shell quoting', async () => {
    const h = harness();
    const destination = path.join(h.home, 'app with spaces'); const command = path.join(h.home, 'bin/switchboard');
    h.api.installFiles({ destination, command, node: "/runtime/has'apostrophe/node" });
    assert.equal(fs.existsSync(path.join(destination, '.git')), false); assert.equal(fs.existsSync(path.join(destination, 'test')), false);
    assert.equal(fs.existsSync(path.join(destination, 'src/setup.js')), true);
    assert.match(fs.readFileSync(command, 'utf8'), /Switchboard managed launcher/);
    assert.match(fs.readFileSync(command, 'utf8'), /export PATH/);
    assert.match(fs.readFileSync(command, 'utf8'), /has'\\''apostrophe/);
  });
  await test('reinstall preserves user-added old files and refuses an active install lock', async () => {
    const h = harness(); const destination = path.join(h.home, 'app'); const command = path.join(h.home, 'bin/switchboard');
    h.api.installFiles({ destination, command }); fs.writeFileSync(path.join(destination, 'user-added.txt'), 'keep');
    h.api.installFiles({ destination, command });
    assert.equal(fs.readFileSync(destination + '.previous-' + process.pid + '/user-added.txt', 'utf8'), 'keep');
    const lock = path.join(h.home, '.app-installing'); fs.mkdirSync(lock);
    assert.throws(() => h.api.installFiles({ destination, command }), /Another app installation/);
    assert.equal(fs.existsSync(path.join(destination, 'bin/switchboard.js')), true);
  });
  await test('an unrelated command or destination is never replaced', async () => {
    const h = harness(); const command = path.join(h.home, 'switchboard');
    fs.writeFileSync(command, 'another program');
    assert.throws(() => h.api.installFiles({ command, destination: path.join(h.home, 'app') }), /another installation/);
    assert.equal(fs.readFileSync(command, 'utf8'), 'another program');
    fs.unlinkSync(command); const destination = path.join(h.home, 'not-an-app'); fs.mkdirSync(destination); fs.writeFileSync(path.join(destination, 'keep'), 'safe');
    assert.throws(() => h.api.installFiles({ command, destination }), /not a recognized/);
    assert.equal(fs.readFileSync(path.join(destination, 'keep'), 'utf8'), 'safe');
  });
  await test('preview packaging refuses unsupported platforms before writing files', async () => {
    const context = { __dirname: path.join(root, 'scripts'), require, module: { exports: {} }, process: { platform: 'linux' }, console };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'scripts/package-macos.js'), 'utf8'), context);
    const output = path.join(temporary, 'unsupported.zip');
    assert.throws(() => context.module.exports.packageMac(output), /on a Mac/);
    assert.equal(fs.existsSync(output), false);
  });
  // ditto is macOS-only; all setup/service fixtures above remain portable.
  if (process.platform === 'darwin') {
  await test('local preview packaging includes executable installer and no private state', async () => {
    const { packageMac } = require('../scripts/package-macos');
    const output = path.join(temporary, 'preview.zip'); packageMac(output);
    const list = require('child_process').execFileSync('/usr/bin/unzip', ['-Z1', output], { encoding: 'utf8' });
    assert.match(list, /Switchboard\/LICENSE\n/); assert.match(list, /Switchboard\/Install Switchboard\.command/); assert.match(list, /Switchboard\/src\/setup.js/);
    assert.ok(fs.statSync(path.join(root, 'Install Switchboard.command')).mode & 0o111);
    assert.doesNotMatch(list, /\/\.git\/|\/\.switchboard\/|\/keys\.json|\/test\//);
    assert.match(fs.readFileSync(output + '.sha256', 'utf8'), /^[a-f0-9]{64}  preview.zip\n$/);
    assert.throws(() => packageMac(output), /checksum file already exists/);
  });
  await test('stale checksum sidecars do not publish a mismatched archive', async () => {
    const { packageMac } = require('../scripts/package-macos');
    const output = path.join(temporary, 'stale.zip'); fs.writeFileSync(output + '.sha256', 'old');
    assert.throws(() => packageMac(output), /checksum file already exists/);
    assert.equal(fs.existsSync(output), false); assert.equal(fs.readFileSync(output + '.sha256', 'utf8'), 'old');
  });
  }
  console.log(`\n${passed} guided setup checks passed.\n`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => fs.rmSync(temporary, { recursive: true, force: true }));
