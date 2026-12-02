'use strict';
// Offline configuration checks. Never reads or writes the owner's state.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-config-'));
process.env.SWITCHBOARD_HOME = home;
const config = require('../src/config');
const file = path.join(home, 'config.json');
const backup = file + '.bak';
const runtime = path.join(home, 'hub-runtime.json');
const runtimeClaim = runtime + '.claim';
const profile = path.join(home, 'profile.md');
const read = (p = file) => fs.readFileSync(p, 'utf8');
const write = (value) => fs.writeFileSync(file, JSON.stringify(value));
const clean = () => { fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home, { mode: 0o700 }); };
let count = 0;
function test(name, fn) { clean(); fn(); count++; console.log(`  ✓ ${name}`); }
function bad(fn, field, status = 400) {
  assert.throws(fn, (e) => e.status === status && e.fields && typeof e.fields[field] === 'string');
}
function failing(method, predicate, run) {
  const original = fs[method];
  fs[method] = (...args) => { if (predicate(...args)) throw Object.assign(new Error('Synthetic disk failure'), { code: 'EACCES' }); return original(...args); };
  try { run(); } finally { fs[method] = original; }
}

try {
  test('first launch creates defaults, a token and a protected backup', () => {
    const cfg = config.load();
    assert.strictEqual(cfg.maxParallel, 4);
    assert.deepStrictEqual(cfg.lead, { provider: 'auto', model: '', effort: '' });
    assert.strictEqual(cfg.editPolicy, 'single');
    assert.ok(cfg.token.length > 20);
    assert.strictEqual(read(), read(backup));
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(backup).mode & 0o777, 0o600);
    assert.strictEqual(config.load().token, cfg.token);
  });
  test('legacy partial defaults and Full auto migration remain compatible', () => {
    write({ access: 'full', token: 'legacy-token', port: 0, local: { model: 'small' }, notify: { mac: false } });
    const before = read();
    const cfg = config.load();
    assert.strictEqual(cfg.access, 'edit');
    assert.strictEqual(cfg.migrateFull, true);
    assert.strictEqual(cfg.port, 0);
    assert.strictEqual(cfg.local.host, config.DEFAULTS.local.host);
    assert.strictEqual(cfg.notify.ntfy, '');
    assert.strictEqual(cfg.notify.mac, false);
    assert.deepStrictEqual(cfg.lead, { provider: 'auto', model: '', effort: '' });
    assert.strictEqual(read(backup), before);
  });
  test('lead choices normalize and replace provider/model together in config patches', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { lead: { provider: 'codex', model: '  exact-model  ' } });
    assert.deepStrictEqual(cfg.lead, { provider: 'codex', model: 'exact-model', effort: '' });
    assert.deepStrictEqual(config.publicView(cfg).lead, cfg.lead);
    config.applyPatch(cfg, { lead: { provider: 'grok' } });
    assert.deepStrictEqual(cfg.lead, { provider: 'grok', model: '', effort: '' }, 'changing provider cannot inherit the previous provider model');
    config.applyPatch(cfg, { lead: { provider: 'gemini', model: 'gemini-4-argon-medium', effort: 'medium' } });
    assert.deepStrictEqual(config.load().lead, { provider: 'gemini', model: 'gemini-4-argon-medium', effort: 'medium' });
    config.applyPatch(cfg, { lead: { provider: 'auto' } });
    assert.deepStrictEqual(config.load().lead, { provider: 'auto', model: '', effort: '' });
  });
  test('manager effort replaces atomically and legacy choices reset it to automatic', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { lead: { provider: 'codex', model: 'model', effort: 'ultra' } });
    assert.deepStrictEqual(config.load().lead, { provider: 'codex', model: 'model', effort: 'ultra' });
    config.applyPatch(cfg, { lead: { provider: 'auto', effort: 'high' } });
    assert.deepStrictEqual(cfg.lead, { provider: 'auto', model: '', effort: 'high' });
    config.applyPatch(cfg, { lead: { provider: 'claude', model: 'another' } });
    assert.strictEqual(cfg.lead.effort, '');
    for (const effort of ['none', 'minimal']) {
      config.applyPatch(cfg, { lead: { provider: 'codex', effort } });
      assert.strictEqual(config.load().lead.effort, effort);
    }
    for (const effort of [null, 0, 'automatic', 'HIGH', 'unsupported']) bad(() => config.applyPatch(cfg, { lead: { provider: 'auto', effort } }), 'lead');
  });
  test('native PM advisor choices roundtrip atomically and reject unsupported providers', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { lead: { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', advisor: 'claude-fable-5-2' } });
    assert.deepStrictEqual(config.load().lead, cfg.lead);
    config.applyPatch(cfg, { lead: { provider: 'claude', advisor: 'off' } });
    assert.equal(config.load().lead.advisor, 'off');
    const before = read();
    for (const lead of [{ provider: 'auto', advisor: 'fable' }, { provider: 'codex', advisor: 'off' }, { provider: 'grok', advisor: 'opus' }, { provider: 'gemini', advisor: 'off' }, { provider: 'claude', advisor: null }, { provider: 'claude', advisor: 'bad\nmodel' }]) {
      bad(() => config.applyPatch(cfg, { lead }), 'lead'); assert.equal(read(), before);
    }
    config.applyPatch(cfg, { lead: { provider: 'claude', advisor: '' } });
    assert.equal(cfg.lead.advisor, undefined, 'empty preserves the native CLI default and the legacy shape');
    config.applyPatch(cfg, { lead: { provider: 'codex' } });
    assert.equal(config.load().lead.advisor, undefined, 'provider changes cannot retain a hidden advisor');
  });
  test('unlimited execution limits and editing policy persist without changing finite defaults', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { maxParallel: null, taskTimeoutMin: null, editPolicy: 'manager' });
    assert.deepStrictEqual([config.load().maxParallel, config.load().taskTimeoutMin, config.publicView(cfg).editPolicy], [null, null, 'manager']);
    for (const policy of ['single', 'parallel', 'manager']) config.applyPatch(cfg, { editPolicy: policy });
    for (const editPolicy of [null, false, 'all', '']) bad(() => config.applyPatch(cfg, { editPolicy }), 'editPolicy');
    for (const field of ['maxParallel', 'taskTimeoutMin']) for (const value of [0, -1, '', 'unlimited', Infinity]) bad(() => config.applyPatch(cfg, { [field]: value }), field);
    assert.deepStrictEqual([config.DEFAULTS.maxParallel, config.DEFAULTS.taskTimeoutMin, config.DEFAULTS.editPolicy], [4, 45, 'single']);
  });
  test('invalid lead choices refuse the entire config patch and disk config', () => {
    const cfg = config.load(), before = read();
    for (const lead of [null, [], {}, { model: 'only-model' }, { provider: 'muse' }, { provider: 'local' }, { provider: 'unknown' }, { provider: 'auto', model: 'exact' }, { provider: 'claude', model: 4 }, { provider: 'claude', model: 'x'.repeat(201) }, { provider: 'claude', model: 'bad\nmodel' }, { provider: 'codex', extra: true }]) {
      bad(() => config.applyPatch(cfg, { quality: 'max', lead }), 'lead');
      assert.strictEqual(cfg.quality, 'balanced');
      assert.strictEqual(read(), before);
      write({ token: cfg.token, lead });
      assert.throws(() => config.load({ persist: false }), /Invalid config/);
      fs.writeFileSync(file, before);
    }
    config.applyPatch(cfg, { lead: { provider: 'claude', model: 'x'.repeat(200) } });
    assert.strictEqual(cfg.lead.model.length, 200);
  });
  test('read-only loading never writes defaults, tokens or legacy migrations', () => {
    const fresh = config.load({ persist: false });
    assert.ok(fresh.token);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(fs.existsSync(backup), false);
    write({ access: 'full', token: 'legacy-token' });
    const before = read();
    const legacy = config.load({ persist: false });
    assert.strictEqual(legacy.access, 'edit');
    assert.strictEqual(legacy.migrateFull, true);
    assert.strictEqual(read(), before);
    assert.strictEqual(fs.existsSync(backup), false);
  });
  test('runtime registration records the live process and protects ownership', () => {
    assert.strictEqual(config.readHubRuntime(), null);
    const record = config.registerHubRuntime(43210);
    assert.deepStrictEqual(config.readHubRuntime(), record);
    assert.strictEqual(record.pid, process.pid);
    assert.match(record.startedAt, /\d{2}:\d{2}:\d{2} \d{4}$/);
    assert.strictEqual(fs.statSync(runtime).mode & 0o777, 0o600);
    assert.throws(() => config.registerHubRuntime(43211), /already registered/);
    assert.strictEqual(config.clearHubRuntime({ ...record, instance: '0'.repeat(32) }), false);
    assert.deepStrictEqual(config.readHubRuntime(), record);
    assert.strictEqual(config.clearHubRuntime(record), true);
    assert.strictEqual(config.readHubRuntime(), null);
    assert.strictEqual(fs.existsSync(runtimeClaim), false);
  });
  test('dead runtime registrations can be replaced without trusting a stale port', () => {
    const old = { pid: 987654321, port: 43210, instance: 'a'.repeat(32) };
    fs.writeFileSync(runtime, JSON.stringify(old));
    const kill = process.kill;
    process.kill = (pid, signal) => { if (pid === old.pid) throw Object.assign(new Error('Synthetic dead process'), { code: 'ESRCH' }); return kill(pid, signal); };
    try {
      assert.strictEqual(config.readHubRuntime(), null);
      const current = config.registerHubRuntime(43211);
      assert.notStrictEqual(current.instance, old.instance);
      assert.strictEqual(config.clearHubRuntime(old), false);
      assert.deepStrictEqual(config.readHubRuntime(), current);
      config.clearHubRuntime(current);
    } finally { process.kill = kill; }
  });
  test('unreadable, malformed or inaccessible runtime identity fails closed', () => {
    fs.writeFileSync(runtime, '{broken');
    assert.throws(() => config.readHubRuntime(), /Invalid hub-runtime/);
    assert.throws(() => config.registerHubRuntime(43210), /Invalid hub-runtime/);
    assert.strictEqual(read(runtime), '{broken');
    fs.unlinkSync(runtime);
    const record = config.registerHubRuntime(43210);
    failing('readFileSync', (p) => p === runtime, () => assert.throws(() => config.readHubRuntime(), /Cannot read hub-runtime/));
    const kill = process.kill, cp = require('child_process'), exec = cp.execFileSync;
    process.kill = () => { throw Object.assign(new Error('Synthetic permission failure'), { code: 'EPERM' }); };
    try {
      assert.deepStrictEqual(config.readHubRuntime(), record, 'EPERM with the same identity still protects the live hub');
      assert.throws(() => config.registerHubRuntime(43211), /already registered/);
      cp.execFileSync = () => { throw new Error('Synthetic unreadable process identity'); };
      assert.throws(() => config.readHubRuntime(), /Cannot confirm.*start time/);
      assert.throws(() => config.registerHubRuntime(43211), /Cannot confirm.*start time/);
      assert.strictEqual(JSON.parse(read(runtime)).instance, record.instance);
    } finally { process.kill = kill; cp.execFileSync = exec; }
    assert.deepStrictEqual(config.readHubRuntime(), record);
    config.clearHubRuntime(record);
  });
  test('a reused PID with a different start time does not block a new hub', () => {
    const old = config.registerHubRuntime(43210);
    old.startedAt = 'Thu Jan 1 00:00:00 1970';
    fs.writeFileSync(runtime, JSON.stringify(old));
    const kill = process.kill;
    process.kill = () => { throw Object.assign(new Error('Synthetic PID now owned by another user'), { code: 'EPERM' }); };
    let current;
    try {
      assert.strictEqual(config.readHubRuntime(), null, 'a PID owned by another user has a different process identity');
      current = config.registerHubRuntime(43211);
    } finally { process.kill = kill; }
    assert.notStrictEqual(current.instance, old.instance);
    assert.notStrictEqual(current.startedAt, old.startedAt);
    assert.strictEqual(config.clearHubRuntime(old), false);
    assert.deepStrictEqual(config.readHubRuntime(), current);
    config.clearHubRuntime(current);
  });
  test('process identity checks use fixed locale and timezone and fail closed', () => {
    const record = config.registerHubRuntime(43210);
    const cp = require('child_process'), exec = cp.execFileSync;
    try {
      cp.execFileSync = (command, args, options) => {
        assert.strictEqual(command, 'ps');
        assert.deepStrictEqual(args, ['-p', String(process.pid), '-o', 'lstart=']);
        assert.strictEqual(options.env.LC_ALL, 'C');
        assert.strictEqual(options.env.TZ, 'UTC');
        throw new Error('Synthetic ps failure');
      };
      assert.throws(() => config.readHubRuntime(), /Cannot confirm.*start time/);
      cp.execFileSync = () => 'unrecognized process output';
      assert.throws(() => config.readHubRuntime(), /Cannot confirm.*start time/);
      assert.strictEqual(JSON.parse(read(runtime)).instance, record.instance);
    } finally { cp.execFileSync = exec; }
    const legacy = { ...record }; delete legacy.startedAt;
    fs.writeFileSync(runtime, JSON.stringify(legacy));
    assert.throws(() => config.readHubRuntime(), /no process start time/);
    fs.writeFileSync(runtime, JSON.stringify(record));
    config.clearHubRuntime(record);
  });
  test('stale cleanup excludes another process until its replacement is published', () => {
    const old = { pid: 987654321, port: 43210, instance: 'a'.repeat(32) };
    fs.writeFileSync(runtime, JSON.stringify(old));
    const unlink = fs.unlinkSync, kill = process.kill;
    let contested = false;
    process.kill = (pid, signal) => { if (pid === old.pid) throw Object.assign(new Error('Synthetic dead process'), { code: 'ESRCH' }); return kill(pid, signal); };
    fs.unlinkSync = (target) => {
      if (target === runtime) {
        contested = true;
        assert.strictEqual(fs.statSync(runtimeClaim).mode & 0o777, 0o700);
        const code = `const config=require(${JSON.stringify(require.resolve('../src/config'))});try{config.registerHubRuntime(43212);process.exitCode=1;}catch(e){console.log(e.message);}`;
        const result = require('child_process').execFileSync(process.execPath, ['-e', code], { env: process.env, encoding: 'utf8', timeout: 5000 });
        assert.match(result, /hub-runtime\.json\.claim/);
        assert.deepStrictEqual(JSON.parse(read(runtime)), old, 'the competing process must not delete the old record');
      }
      return unlink(target);
    };
    let current;
    try { current = config.registerHubRuntime(43211); }
    finally { fs.unlinkSync = unlink; process.kill = kill; }
    assert.strictEqual(contested, true);
    assert.deepStrictEqual(config.readHubRuntime(), current);
    assert.strictEqual(fs.existsSync(runtimeClaim), false);
    config.clearHubRuntime(current);
  });
  test('an interrupted registry claim fails closed and gives recovery guidance', () => {
    const record = config.registerHubRuntime(43210), before = read(runtime);
    fs.mkdirSync(runtimeClaim, { mode: 0o700 });
    for (const operation of [() => config.readHubRuntime(), () => config.registerHubRuntime(43211), () => config.clearHubRuntime(record)]) {
      assert.throws(operation, /stop all Switchboard hub processes.*remove that empty claim folder/);
      assert.strictEqual(read(runtime), before);
      assert.strictEqual(fs.existsSync(runtimeClaim), true);
    }
    fs.rmdirSync(runtimeClaim);
    assert.deepStrictEqual(config.readHubRuntime(), record);
    config.clearHubRuntime(record);
  });
  test('runtime cleanup is harmless after its home has been removed', () => {
    const record = config.registerHubRuntime(43210);
    fs.rmSync(home, { recursive: true, force: true });
    assert.strictEqual(config.clearHubRuntime(record), false);
    assert.strictEqual(fs.existsSync(home), false, 'cleanup must not recreate the removed home');
    assert.strictEqual(config.readHubRuntime(), null);
  });
  test('a registered hub excludes offline writers and restoration in every process', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { quality: 'max' });
    const record = config.registerHubRuntime(43210);
    const before = read(), beforeBackup = read(backup);
    const code = `
      const config=require(${JSON.stringify(require.resolve('../src/config'))});
      const cfg=config.load({persist:false});
      const results=[];
      for(const change of [()=>config.save(cfg),()=>config.applyPatch(cfg,{lean:false}),()=>config.rotateToken(cfg),()=>config.restoreBackup()]) {
        try { change(); results.push({unexpectedSuccess:true}); }
        catch(e) { results.push({status:e.status,message:e.message}); }
      }
      console.log(JSON.stringify(results));
    `;
    const results = JSON.parse(require('child_process').execFileSync(process.execPath, ['-e', code], { env: process.env, encoding: 'utf8', timeout: 5000 }));
    assert.strictEqual(results.length, 4);
    for (const result of results) assert.strictEqual(result.status, 409);
    assert.match(results[0].message, /Retry the command.*running hub/);
    assert.match(results[3].message, /Stop the hub/);
    assert.strictEqual(read(), before);
    assert.strictEqual(read(backup), beforeBackup);
    assert.throws(() => config.restoreBackup(), (e) => e.status === 409, 'even the owner cannot restore while running');
    config.applyPatch(cfg, { lean: false });
    assert.strictEqual(config.load().lean, false, 'the registered owner can still save');
    assert.strictEqual(fs.existsSync(runtimeClaim), false);
    config.clearHubRuntime(record);
  });
  test('malformed JSON is preserved instead of replaced with defaults', () => {
    config.load();
    const oldBackup = read(backup);
    fs.writeFileSync(file, '{broken');
    assert.throws(() => config.load(), /invalid JSON.*Nothing was replaced/);
    assert.strictEqual(read(), '{broken');
    assert.strictEqual(read(backup), oldBackup);
  });
  test('unreadable configuration is not treated as a first launch', () => {
    config.load();
    const before = read();
    failing('readFileSync', (p) => p === file, () => assert.throws(() => config.load(), /Cannot read config.json/));
    assert.strictEqual(read(), before);
  });
  test('a missing primary preserves its backup and requires explicit recovery', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { quality: 'max' });
    const previous = read(backup);
    fs.unlinkSync(file);
    for (const operation of [() => config.load(), () => config.load({ persist: false }), () => config.save(structuredClone(cfg))]) {
      assert.throws(operation, /config\.json is missing.*config restore/);
      assert.strictEqual(fs.existsSync(file), false);
      assert.strictEqual(read(backup), previous);
    }
    const restored = config.restoreBackup();
    assert.strictEqual(restored.config.quality, 'balanced');
    assert.strictEqual(read(), previous);
  });
  test('a missing primary never overwrites an invalid or inaccessible backup', () => {
    fs.writeFileSync(backup, '{broken backup');
    assert.throws(() => config.load(), /config\.json is missing.*config restore/);
    assert.strictEqual(read(backup), '{broken backup');
    failing('lstatSync', (target) => target === backup, () => assert.throws(() => config.load(), /Cannot inspect config\.json\.bak/));
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(read(backup), '{broken backup');
  });
  test('invalid disk values fail without changing the original file', () => {
    for (const [value, field] of [[null, 'config'], [[], 'config'], [{ maxParallel: 1.5 }, 'maxParallel'], [{ lean: 'false' }, 'lean'], [{ local: null }, 'local'], [{ notify: { surprise: true } }, 'notify.surprise'], [{ token: '' }, 'token']]) {
      write(value);
      const before = read();
      bad(() => config.load(), field);
      assert.strictEqual(read(), before);
    }
  });
  test('known private connection fields remain valid and unknown fields fail clearly', () => {
    write({ token: 'synthetic-token', hubToken: 'synthetic-node-token', hubUrl: 'http://example.invalid:7717', allowedHosts: ['example.invalid', '[::1]'], local: { host: 'http://127.0.0.1:11434' } });
    const cfg = config.load();
    assert.strictEqual(cfg.hubToken, 'synthetic-node-token');
    assert.deepStrictEqual(cfg.allowedHosts, ['example.invalid', '[::1]']);
    write({ token: 'secret-value-must-not-appear', mysterySetting: 'private-value' });
    assert.throws(() => config.load(), (e) => e.status === 400 && e.fields.mysterySetting && !e.message.includes('private-value') && !e.message.includes('secret-value'));
  });
  test('patch validation rejects invalid fields without partial changes', () => {
    const cfg = config.load();
    const original = structuredClone(cfg), bytes = read();
    const cases = [
      [{ maxParallel: 0 }, 'maxParallel'], [{ taskTimeoutMin: 2.5 }, 'taskTimeoutMin'], [{ lean: 'false' }, 'lean'],
      [{ access: 'full' }, 'access'], [{ quality: 'ultra' }, 'quality'], [{ disabledProviders: ['unknown'] }, 'disabledProviders'],
      [{ strengths: { surprise: { codex: 2 } } }, 'strengths.surprise'], [{ strengths: { code: { codex: 11 } } }, 'strengths.code.codex'],
      [{ claudeModels: { deep: '' } }, 'claudeModels.deep'], [{ local: { maxDifficulty: 5 } }, 'local.maxDifficulty'],
      [{ notify: { ntfy: 'my topic?' } }, 'notify.ntfy'], [{ workspaceRoot: 'relative/path' }, 'workspaceRoot'],
      [{ token: 'no-secret-edits' }, 'token'], [{ _revision: 'metadata-is-not-a-setting' }, '_revision'],
    ];
    for (const [patch, field] of cases) {
      bad(() => config.applyPatch(cfg, { quality: 'max', ...patch }), field);
      assert.deepStrictEqual(cfg, original);
      assert.strictEqual(read(), bytes);
    }
    bad(() => config.applyPatch(cfg, JSON.parse('{"strengths":{"__proto__":{"codex":10}}}')), 'strengths.__proto__');
    assert.strictEqual(Object.prototype.codex, undefined);
  });
  test('valid partial patches preserve other settings and defaults', () => {
    const cfg = config.load();
    const previous = read();
    config.applyPatch(cfg, { maxParallel: 2, strengths: { code: { claude: 7.5 } }, notify: { mac: false }, local: { maxDifficulty: 3 } });
    assert.strictEqual(cfg.maxParallel, 2);
    assert.strictEqual(cfg.strengths.code.claude, 7.5);
    assert.strictEqual(cfg.strengths.code.codex, 9);
    assert.strictEqual(cfg.notify.ntfy, '');
    assert.strictEqual(cfg.local.host, config.DEFAULTS.local.host);
    assert.strictEqual(config.DEFAULTS.strengths.code.claude, 9);
    assert.strictEqual(read(backup), previous);
    assert.deepStrictEqual(config.load(), cfg);
  });
  test('unchanged saves preserve backup and exact disk bytes without skipping conflicts', () => {
    const cfg = config.load();
    config.applyPatch(cfg, { quality: 'max' });
    const previous = read(backup), current = read();
    config.save(cfg);
    config.applyPatch(cfg, {});
    assert.strictEqual(read(backup), previous);
    assert.strictEqual(read(), current);
    // Semantically unchanged files retain their original formatting and baseline.
    const reformatted = JSON.stringify(JSON.parse(current));
    fs.writeFileSync(file, reformatted);
    assert.throws(() => config.save(cfg), (e) => e.status === 409);
    const fresh = config.load({ persist: false });
    const candidate = config.save(fresh);
    assert.strictEqual(read(), reformatted);
    assert.strictEqual(read(backup), previous);
    config.applyPatch(candidate, { lean: false });
    assert.strictEqual(config.load().lean, false);
    assert.strictEqual(read(backup), reformatted);
  });
  test('failed configuration persistence leaves live values and disk unchanged', () => {
    const cfg = config.load();
    const original = structuredClone(cfg), bytes = read();
    failing('renameSync', (_, destination) => destination === file, () => {
      assert.throws(() => config.applyPatch(cfg, { quality: 'max' }), /Synthetic disk failure/);
      assert.deepStrictEqual(cfg, original);
      assert.strictEqual(read(), bytes);
      assert.throws(() => config.rotateToken(cfg), /Synthetic disk failure/);
      assert.deepStrictEqual(cfg, original);
      assert.strictEqual(read(), bytes);
    });
    assert.ok(!fs.readdirSync(home).some((name) => name.endsWith('.tmp')));
  });
  test('a damaged external config blocks later saves rather than being overwritten', () => {
    const cfg = config.load(), original = structuredClone(cfg), lastGood = read(backup);
    fs.writeFileSync(file, 'damaged externally');
    assert.throws(() => config.applyPatch(cfg, { quality: 'max' }), /invalid JSON/);
    assert.deepStrictEqual(cfg, original);
    assert.strictEqual(read(), 'damaged externally');
    assert.strictEqual(read(backup), lastGood);
  });
  test('valid external edits and deleted config files block stale saves', () => {
    const cfg = config.load(), original = structuredClone(cfg), oldBackup = read(backup);
    const external = { ...JSON.parse(read()), quality: 'max' };
    write(external);
    const externalBytes = read();
    assert.throws(() => config.applyPatch(cfg, { lean: false }), (e) => e.status === 409);
    assert.throws(() => config.rotateToken(cfg), (e) => e.status === 409);
    assert.deepStrictEqual(cfg, original);
    assert.strictEqual(read(), externalBytes);
    assert.strictEqual(read(backup), oldBackup);
    const fresh = config.load();
    config.applyPatch(fresh, { lean: false });
    assert.strictEqual(fresh.quality, 'max');
    assert.strictEqual(fresh.lean, false);
    const lastBackup = read(backup);
    fs.unlinkSync(file);
    assert.throws(() => config.applyPatch(fresh, { maxParallel: 2 }), (e) => e.status === 409);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(read(backup), lastBackup);
  });
  test('read-only loads and returned save candidates retain their disk baseline', () => {
    const first = config.load({ persist: false });
    const saved = config.save(first);
    config.applyPatch(saved, { maxParallel: 3 });
    assert.throws(() => config.applyPatch(first, { lean: false }), (e) => e.status === 409);
    const fresh = config.load({ persist: false });
    config.applyPatch(fresh, { lean: false });
    config.applyPatch(fresh, { maxParallel: 2 });
    assert.strictEqual(config.load().maxParallel, 2);
  });
  test('backup failure prevents the new configuration from being applied', () => {
    const cfg = config.load(), original = structuredClone(cfg), bytes = read();
    failing('renameSync', (_, destination) => destination === backup, () => assert.throws(() => config.applyPatch(cfg, { quality: 'max' }), /Synthetic disk failure/));
    assert.deepStrictEqual(cfg, original);
    assert.strictEqual(read(), bytes);
    assert.strictEqual(read(backup), bytes);
  });
  test('token rotation persists before changing the live token', () => {
    const cfg = config.load(), oldToken = cfg.token;
    const token = config.rotateToken(cfg);
    assert.notStrictEqual(token, oldToken);
    assert.strictEqual(config.load().token, token);
    assert.strictEqual(JSON.parse(read(backup)).token, oldToken);
  });
  test('revisions describe public settings without exposing secrets', () => {
    const cfg = config.load(), rev = config.revision(cfg);
    const view = config.publicView(cfg);
    assert.strictEqual(view._revision, rev);
    assert.ok(!JSON.stringify(view).includes(cfg.token));
    assert.strictEqual(config.revision({ ...cfg, token: 'different', hubToken: 'private' }), rev);
    assert.notStrictEqual(config.revision({ ...cfg, maxParallel: 2 }), rev);
    const reordered = { ...cfg, local: Object.fromEntries(Object.entries(cfg.local).reverse()) };
    assert.strictEqual(config.revision(reordered), rev);
    view.local.model = 'external mutation';
    assert.strictEqual(cfg.local.model, '');
    assert.strictEqual(config.publicView(config.DEFAULTS).maxParallel, 4);
  });
  test('explicit recovery validates backup and preserves the damaged original', () => {
    const cfg = config.load();
    const good = read(backup);
    fs.writeFileSync(file, '{damaged original');
    assert.deepStrictEqual(config.loadBackup(), cfg);
    assert.strictEqual(read(), '{damaged original');
    const restored = config.restoreBackup();
    assert.deepStrictEqual(restored.config, cfg);
    assert.strictEqual(read(), good);
    assert.strictEqual(read(backup), good);
    assert.strictEqual(read(restored.preservedPath), '{damaged original');
    assert.strictEqual(fs.statSync(restored.preservedPath).mode & 0o777, 0o600);
  });
  test('invalid backup recovery leaves the current config intact', () => {
    config.load();
    const before = read();
    fs.writeFileSync(backup, 'broken backup');
    assert.throws(() => config.restoreBackup(), /invalid JSON/);
    assert.strictEqual(read(), before);
  });
  test('profile rejects oversized and stale edits without truncation', () => {
    config.saveProfile('Original');
    bad(() => config.saveProfile('x'.repeat(6001)), 'text');
    assert.strictEqual(config.loadProfile(), 'Original');
    config.saveProfile('New version', 'Original');
    bad(() => config.saveProfile('Stale edit', 'Original'), 'text', 409);
    assert.strictEqual(config.loadProfile(), 'New version');
    config.saveProfile('x'.repeat(6000), 'New version');
    assert.strictEqual(config.loadProfile().length, 6000);
    assert.strictEqual(config.appendProfile('Too long to append'), false);
  });
  test('profile read or write errors preserve the saved text', () => {
    config.saveProfile('Keep this');
    failing('renameSync', (_, destination) => destination === profile, () => assert.throws(() => config.saveProfile('New text', 'Keep this'), /Synthetic disk failure/));
    assert.strictEqual(config.loadProfile(), 'Keep this');
    failing('readFileSync', (p) => p === profile, () => assert.throws(() => config.saveProfile('New text', 'Keep this'), /Cannot read profile.md/));
    assert.strictEqual(config.loadProfile(), 'Keep this');
    assert.ok(!fs.readdirSync(home).some((name) => name.endsWith('.tmp')));
  });
  console.log(`\n${count} configuration checks passed.\n`);
} finally { fs.rmSync(home, { recursive: true, force: true }); }
