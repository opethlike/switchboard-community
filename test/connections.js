'use strict';
// Offline, isolated checks. No service request, login, or external command runs.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-connections-'));
process.env.SWITCHBOARD_HOME = home;
process.env.SWITCHBOARD_FAKE = '1';
const config = require('../src/config');
const connections = require('../src/connections');
const file = path.join(home, 'keys.json');
const row = (patch = {}) => connections.validateCatalog([{ id: 'service', name: 'Example service', kind: 'key', ...patch }])[0];
const cfg = { connections: [], disabledProviders: [], muse: { enabled: false } };
const context = () => ({ hubId: 'hub-test', machines: [{ id: 'hub-test', online: true, catalog: { codex: { installed: true, authed: true } } }, { id: 'remote-test', online: true, catalog: { codex: { installed: true, authed: true } } }], keys: [], checks: {}, apps: {}, handoffs: { 'muse-app': { name: 'Muse', installed: true } }, hasCommand: () => true });
const status = (r, ctx = context(), c = cfg) => connections.status(r, c, ctx);
let n = 0;
function test(name, fn) {
  fs.rmSync(file, { force: true }); fn(); n++; console.log(`  ok  ${name}`);
}
(async () => { try {
  test('legacy settings default to an empty shared catalog', () => {
    const c = config.load();
    assert.deepStrictEqual(c.connections, []);
    assert.deepStrictEqual(config.publicView(c).connections, []);
  });
  test('connection metadata is normalized with pending setup allowed', () => {
    const r = row({ name: ' Example ', account: ' Work ' });
    assert.strictEqual(r.name, 'Example'); assert.strictEqual(r.account, 'Work');
    assert.strictEqual(r.machine, 'hub'); assert.strictEqual(r.enabled, true);
    assert.strictEqual(r.service, '');
    assert.strictEqual(row({ service: 'elevenlabs' }).service, 'elevenlabs');
    assert.strictEqual(row({ service: 'other' }).service, 'other');
    assert.throws(() => row({ service: 'arbitrary-url' }), /Choose ElevenLabs/);
    assert.strictEqual(row({ setup: 'Step one\nStep two' }).setup, 'Step one\nStep two');
    for (const kind of ['key', 'cli', 'plugin', 'app']) assert.strictEqual(row({ kind }).kind, kind);
  });
  test('unknown fields, duplicate IDs, and oversized catalogs are rejected', () => {
    assert.throws(() => row({ token: 'never-store-this' }), /Unknown connection field/);
    assert.throws(() => connections.validateCatalog([row(), row()]), /unique ID/);
    assert.throws(() => connections.validateCatalog(Array(101).fill(row())), /100/);
    for (const id of ['Bad ID', '__proto__', 'constructor']) assert.throws(() => row({ id }));
  });
  test('connection fields reject shell syntax, wrong types and mixed kinds', () => {
    for (const command of ['gh auth status', '/bin/gh', 'gh;echo', '$(touch file)']) assert.throws(() => row({ kind: 'cli', command }));
    assert.throws(() => row({ machine: '../other' }));
    assert.throws(() => row({ enabled: 'yes' }));
    assert.throws(() => row({ provider: 'codex' }));
    assert.throws(() => row({ kind: 'app', app: 'any-app' }));
    assert.throws(() => row({ kind: 'plugin', keyRef: 'SERVICE_API_KEY' }));
    assert.throws(() => row({ kind: 'plugin', provider: 'local' }));
  });
  test('key references reject provider billing and process control variables', () => {
    for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'AGY_ADC_AUTH', 'PATH', 'NODE_OPTIONS', 'BASH_ENV', 'CODEX_HOME', 'DYLD_INSERT_LIBRARIES']) assert.throws(() => row({ keyRef: name }), /reserved/);
    assert.strictEqual(row({ keyRef: 'SERVICE_API_KEY' }).keyRef, 'SERVICE_API_KEY');
  });
  test('config patches save all catalog metadata atomically without credentials', () => {
    const c = config.load();
    config.applyPatch(c, { connections: [row({ keyRef: 'SERVICE_API_KEY' })] });
    const saved = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    const before = config.publicView(c);
    assert.throws(() => config.applyPatch(c, { connections: [row(), row()], quality: 'max' }));
    assert.deepStrictEqual(config.publicView(c), before);
    assert.strictEqual(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), saved);
  });
  test('missing keys are pending and present keys never claim service verification', () => {
    const r = row({ keyRef: 'SERVICE_API_KEY' });
    assert.strictEqual(status(row()).status, 'needs-setup');
    assert.strictEqual(status(r).status, 'needs-key');
    const ctx = context(); ctx.keys = ['SERVICE_API_KEY'];
    assert.strictEqual(status(r, ctx).status, 'ready');
    assert.match(status(r, ctx).message, /not been tested/);
    ctx.keyError = 'storage failure'; assert.strictEqual(status(r, ctx).status, 'needs-attention');
  });
  test('saved keys and GUI handoffs are unavailable on remote Macs', () => {
    for (const r of [row({ keyRef: 'SERVICE_API_KEY', machine: 'remote-test' }), row({ kind: 'app', app: 'muse-app', machine: 'remote-test' })]) assert.strictEqual(status(r).status, 'needs-setup');
    assert.strictEqual(status(row({ machine: 'missing-mac' })).status, 'needs-attention');
    assert.strictEqual(status(row({ enabled: false })).status, 'needs-setup');
  });
  test('installed GUI apps are described as assisted handoffs', () => {
    const r = row({ kind: 'app', app: 'muse-app' });
    assert.strictEqual(status(r).status, 'ready'); assert.match(status(r).message, /supervision/);
    const ctx = context(); ctx.handoffs = {}; assert.strictEqual(status(r, ctx).status, 'needs-setup');
  });
  test('Google web handoffs describe availability without claiming sign-in or generation', () => {
    for (const app of ['flow-app', 'gemini-app']) {
      const r = row({ kind: 'app', app });
      const ctx = context(); ctx.handoffs[app] = { name: app, installed: true, web: true };
      assert.equal(status(r, ctx).status, 'ready'); assert.match(status(r, ctx).message, /have not been verified/);
      assert.equal(status({ ...r, machine: 'remote-test' }, ctx).status, 'needs-setup');
      assert.equal(status({ ...r, enabled: false }, ctx).status, 'needs-setup');
      const proposed = connections.discover(cfg, ctx).find(c=>c.app===app);
      assert.equal(proposed.enabled, false); assert.equal(proposed.kind, 'app');
    }
  });
  test('Gemini connections recognize agy on a signed-in node and never substitute the retired CLI', () => {
    const ctx = context(); ctx.machines[1].catalog.gemini = { installed: true, authed: true };
    const r = row({ kind: 'cli', command: 'agy', provider: 'gemini', machine: 'remote-test' });
    assert.equal(status(r, ctx).status, 'ready');
    const image = connections.discover(cfg, ctx).find(c=>c.name==='Nano Banana images');
    assert.equal(image.provider, 'gemini'); assert.equal(image.machine, 'remote-test'); assert.equal(image.enabled, false);
    assert.equal(status(image, ctx).status, 'needs-setup');
    assert.equal(status({ ...r, command: 'gemini' }, ctx).status, 'needs-setup');
    ctx.machines[1].catalog.gemini.authed = false;
    assert.equal(status(r, ctx).status, 'needs-login');
  });
  test('historical tools never establish current plugin readiness', () => {
    const r = row({ kind: 'plugin', provider: 'codex' });
    const ctx = context(); ctx.apps = { codex: [r.name] };
    assert.strictEqual(status(r, ctx).status, 'needs-check');
    ctx.checks[r.id] = connections.check(r, ctx, { confirmed: true });
    assert.strictEqual(status(r, ctx).status, 'ready');
    assert.match(status(r, ctx).message, /confirmed by you/);
  });
  test('every descriptor edit invalidates the displayed manual confirmation', () => {
    const r = row({ kind: 'plugin', provider: 'codex' });
    const ctx = context(); ctx.checks[r.id] = connections.check(r, ctx, { confirmed: true });
    for (const patch of [{ account: 'Another account' }, { name: 'Another name' }, { machine: 'remote-test' }, { setup: 'Changed instructions' }]) {
      const edited = row({ ...r, ...patch });
      assert.strictEqual(status(edited, ctx).status, 'needs-check');
      assert.strictEqual(status(edited, ctx).checkedAt, null);
    }
  });
  test('plugin confirmation does not bypass provider auth or disabled providers', () => {
    const r = row({ kind: 'plugin', provider: 'codex' });
    const ctx = context(); ctx.checks[r.id] = connections.check(r, ctx, { confirmed: true });
    ctx.machines[0].catalog.codex.authed = false;
    assert.strictEqual(status(r, ctx).status, 'needs-login');
    ctx.machines[0].catalog.codex.installed = false;
    assert.strictEqual(status(r, ctx).status, 'needs-setup');
    assert.strictEqual(status(r, context(), { ...cfg, disabledProviders: ['codex'] }).status, 'needs-attention');
  });
  test('generic CLI executable discovery needs separate account confirmation', () => {
    const r = row({ kind: 'cli', command: 'gh' }); const ctx = context();
    assert.strictEqual(status(r, ctx).status, 'needs-check');
    ctx.checks[r.id] = connections.check(r, ctx); assert.strictEqual(status(r, ctx).status, 'needs-check');
    ctx.checks[r.id] = connections.check(r, ctx, { confirmed: true }); assert.strictEqual(status(r, ctx).status, 'ready');
    ctx.hasCommand = () => false; assert.strictEqual(status(r, ctx).status, 'needs-setup');
    assert.strictEqual(status(row({ ...r, machine: 'remote-test' })).status, 'needs-setup');
  });
  test('known provider CLI uses advertised sign-in and supports remote Macs', () => {
    const r = row({ kind: 'cli', command: 'codex', provider: 'codex', machine: 'remote-test' });
    assert.strictEqual(status(r).status, 'ready');
    const ctx = context(); ctx.machines[1].catalog.codex.authed = false;
    assert.strictEqual(status(r, ctx).status, 'needs-login');
  });
  test('discovery suggestions are stable, pending and never mutate saved config', () => {
    const ctx = context(); ctx.keys = ['SERVICE_API_KEY']; ctx.apps = { codex: ['tool-example'] };
    const c = { ...cfg, connections: [] }; const first = connections.view(c, ctx);
    assert.strictEqual(first.discovered.length, 3); assert.deepStrictEqual(c.connections, []);
    assert.deepStrictEqual(first.discovered, connections.view(c, ctx).discovered);
    assert.ok(first.discovered.every((r) => !('status' in r) && r.reason));
    const { reason, ...registered } = first.discovered[0]; c.connections.push(registered);
    assert.strictEqual(connections.discover(c, ctx).length, 2);
  });
  test('missing credential file is empty and atomic writes protect key values', () => {
    assert.deepStrictEqual(config.readKeyStatus(), { keys: [], keyIdentities: {} });
    assert.deepStrictEqual(config.setKey('SERVICE_API_KEY', 'not-a-real-secret'), ['SERVICE_API_KEY']);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(config.readKeyStatus(), { keys: ['SERVICE_API_KEY'], keyIdentities: { SERVICE_API_KEY: connections.keyIdentity('not-a-real-secret') } });
    assert.ok(!JSON.stringify(config.readKeyStatus()).includes('not-a-real-secret'));
    assert.deepStrictEqual(config.setKey('SERVICE_API_KEY', ''), []);
  });
  test('malformed credential JSON fails closed and preserves every byte', () => {
    fs.writeFileSync(file, '{"SERVICE_API_KEY":"private-value"'); const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => config.loadKeys(), /invalid JSON/);
    assert.throws(() => config.setKey('NEW_SERVICE_KEY', 'another'), /Nothing was replaced/);
    const result = config.readKeyStatus(); assert.deepStrictEqual(result.keys, []); assert.ok(result.error);
    assert.ok(!result.error.includes('private-value')); assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  });
  test('malformed or reserved stored values are never passed to a worker', () => {
    for (const value of [[], { PATH: 'private-value' }, { SERVICE_API_KEY: 13 }, { SERVICE_API_KEY: null }, { SERVICE_API_KEY: 'x\0y' }, { SERVICE_API_KEY: '' }]) {
      fs.writeFileSync(file, JSON.stringify(value));
      assert.throws(() => config.loadKeys(), /Invalid keys.json/);
      assert.throws(() => config.setKey('NEW_SERVICE_KEY', 'ok'), /Invalid keys.json/);
    }
  });
  test('unreadable credential store cannot be silently overwritten', () => {
    fs.mkdirSync(file);
    try { assert.throws(() => config.loadKeys(), /Cannot read keys.json/); assert.throws(() => config.setKey('NEW_SERVICE_KEY', 'ok'), /Nothing was replaced/); }
    finally { fs.rmdirSync(file); }
  });
  test('invalid key writes are rejected without truncating or deleting values', () => {
    config.setKey('SERVICE_API_KEY', 'keep-me'); const before = fs.readFileSync(file, 'utf8');
    for (const value of [undefined, null, 123, 'x'.repeat(8001), 'x\0y']) assert.throws(() => config.setKey('SERVICE_API_KEY', value));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  });
  test('credential rename failure leaves the previous store and removes temporary files', () => {
    config.setKey('SERVICE_API_KEY', 'keep-me'); const before = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (to === file) throw new Error('Synthetic write failure'); return rename(from, to); };
    try { assert.throws(() => config.setKey('OTHER_SERVICE_KEY', 'new'), /Synthetic write failure/); }
    finally { fs.renameSync = rename; }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.ok(!fs.readdirSync(home).some((name) => name.startsWith('keys.json.')));
  });
  test('empty service preserves legacy fingerprints and service changes revoke them', () => {
    const current = row(); const old = { ...current }; delete old.service;
    const legacy = require('crypto').createHash('sha256').update(JSON.stringify(Object.fromEntries(connections.FIELDS.filter((k) => k !== 'service').map((k) => [k, old[k]])))).digest('hex');
    assert.strictEqual(connections.fingerprint(current), legacy);
    assert.notStrictEqual(connections.fingerprint(row({ service: 'elevenlabs' })), legacy);
  });
  test('live evidence is separate from readiness and requires the current private key identity', () => {
    const r = row({ service: 'elevenlabs', keyRef: 'ELEVENLABS_API_KEY' }), ctx = context();
    const identity = connections.keyIdentity('synthetic-secret');
    ctx.keys = [r.keyRef]; ctx.keyIdentities = { [r.keyRef]: identity };
    ctx.checks[r.id] = { ...connections.check(r, ctx), keyIdentity: identity, verification: { status: 'verified', accountId: 'account-1', workspaceId: 'workspace-1' } };
    assert.strictEqual(status(r, ctx).status, 'ready'); assert.strictEqual(status(r, ctx).verification.accountId, 'account-1');
    assert.ok(!JSON.stringify(connections.view({ ...cfg, connections: [r] }, ctx)).includes(identity));
    ctx.keyIdentities[r.keyRef] = connections.keyIdentity('replacement');
    assert.strictEqual(status(r, ctx).status, 'ready'); assert.strictEqual(status(r, ctx).verification, null);
    ctx.keyError = 'unreadable'; assert.strictEqual(status(r, ctx).verification, null);
  });
  const serviceTest = async (name, fn) => { await fn(); n++; console.log(`  ok  ${name}`); };
  const service = row({ service: 'elevenlabs', keyRef: 'ELEVENLABS_API_KEY' });
  await serviceTest('ElevenLabs live verification uses one fixed read-only request and returns only account evidence', async () => {
    let calls = 0;
    const proof = await connections.testService(service, 'synthetic-secret', { fetch: async (url, options) => {
      calls++; assert.strictEqual(url, 'https://api.elevenlabs.io/v1/user'); assert.strictEqual(options.method, 'GET');
      assert.strictEqual(options.redirect, 'manual'); assert.strictEqual(options.headers['xi-api-key'], 'synthetic-secret');
      return new Response(JSON.stringify({ user_id: 'account-1', workspace_id: 'workspace-1', xi_api_key_preview: 'synthetic-secret', subscription: { private: 'ignored' } }));
    } });
    assert.strictEqual(calls, 1); assert.strictEqual(proof.status, 'verified');
    assert.deepStrictEqual([proof.accountId, proof.workspaceId], ['account-1', 'workspace-1']);
    assert.match(proof.checked, /GET \/v1\/user/); assert.match(proof.message, /permissions have not been tested/);
    assert.ok(!JSON.stringify(proof).includes('synthetic-secret')); assert.ok(!JSON.stringify(proof).includes('subscription'));
  });
  await serviceTest('service HTTP failures and redirects never echo response bodies or forward keys', async () => {
    for (const code of [301, 302, 307, 308, 401, 403, 429, 500]) {
      let calls = 0;
      const proof = await connections.testService(service, 'synthetic-secret', { fetch: async () => { calls++; return new Response('secret response synthetic-secret', { status: code, headers: { Location: 'https://untrusted.invalid' } }); } });
      assert.strictEqual(calls, 1); assert.strictEqual(proof.status, 'failed'); assert.ok(!JSON.stringify(proof).includes('synthetic-secret'));
      if (code === 403) assert.match(proof.message, /account details.*403.*permission/);
      if (code < 400) assert.match(proof.message, /redirect.*refused/i);
    }
  });
  await serviceTest('service responses are bounded, parsed cautiously, and never return key-shaped account data', async () => {
    for (const response of [
      new Response('synthetic-secret'), new Response(JSON.stringify({ user_id: 'synthetic-secret', workspace_id: 'workspace-1' })),
      new Response(JSON.stringify({ user_id: 'account-1' })), new Response('x'.repeat(100), { headers: { 'content-length': '100' } }),
      new Response('x'.repeat(100)),
    ]) {
      const proof = await connections.testService(service, 'synthetic-secret', { maxBytes: 80, fetch: async () => response });
      assert.strictEqual(proof.status, 'failed'); assert.ok(!JSON.stringify(proof).includes('synthetic-secret'));
    }
  });
  await serviceTest('service timeouts bound both the request and response body without exposing transport errors', async () => {
    const pending = new Promise(() => {});
    for (const fetch of [async () => pending, async () => new Response(new ReadableStream({ start() {} }))]) {
      const start = Date.now(); const proof = await connections.testService(service, 'synthetic-secret', { timeoutMs: 10, fetch });
      assert.strictEqual(proof.status, 'failed'); assert.match(proof.message, /timed out/); assert.ok(Date.now() - start < 1000);
    }
    const failure = await connections.testService(service, 'synthetic-secret', { fetch: async () => { throw new Error('xi-api-key: synthetic-secret'); } });
    assert.strictEqual(failure.status, 'failed'); assert.ok(!JSON.stringify(failure).includes('synthetic-secret'));
    await assert.rejects(() => connections.testService(row({ service: 'other' }), 'synthetic-secret', { fetch: () => assert.fail('No generic service request') }), /only for ElevenLabs/);
  });
  console.log(`\n  ${n} connection checks passed\n`);
} finally { fs.rmSync(home, { recursive: true, force: true }); } })().catch((error) => { console.error(error); process.exitCode = 1; });
