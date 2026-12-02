'use strict';
// Shared connection metadata. A saved record is not proof of access: these
// local checks inspect files and known provider status. Explicit service tests
// make one read-only request and retain narrowly scoped verification separately.
const crypto = require('crypto');
const { which } = require('./providers');
const { TARGETS } = require('./handoff');

const FIELDS = ['id', 'name', 'kind', 'account', 'machine', 'provider', 'keyRef', 'command', 'app', 'setup', 'enabled', 'service'];
const PROVIDERS = ['claude', 'codex', 'grok', 'gemini', 'muse'];
const KEY_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const KEY_BLOCK = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|PWD|OLDPWD|LANG|TERM|ENV|BASH_ENV|IFS|ZDOTDIR|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|OPENAI_API_KEY|OPENAI_BASE_URL|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|XAI_API_KEY|META_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|AGY_ADC_AUTH)$|^(CLAUDE|CODEX|GROK|GEMINI|AGY|MUSE|SWITCHBOARD|DYLD|LD|XPC|NPM_CONFIG)_/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function requireValue(ok, message) { if (!ok) throw new Error(message); }
function text(value, max, empty = true, multiline = false) {
  requireValue(typeof value === 'string', 'Connection fields must be text');
  const out = value.trim();
  requireValue(out.length <= max && (empty || out.length > 0) && !(multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(out), `Use ${empty ? 'at most' : '1 to'} ${max} characters without control characters`);
  return out;
}
function validateKeyName(value) {
  const name = text(value, 64, false);
  requireValue(KEY_NAME.test(name), 'Use a name like ELEVENLABS_API_KEY: capital letters, digits and underscores');
  requireValue(!KEY_BLOCK.test(name), 'That key name is reserved: it would change how the agents themselves sign in or run');
  return name;
}
function validateCatalog(value) {
  requireValue(Array.isArray(value) && value.length <= 100, 'Save at most 100 connections');
  const seen = new Set();
  return value.map((raw) => {
    requireValue(object(raw) && Object.keys(raw).every((key) => FIELDS.includes(key)), 'Unknown connection field; keep credentials in Keys, not connection metadata');
    const row = {
      id: text(raw.id, 64, false), name: text(raw.name, 120, false), kind: raw.kind,
      account: text(raw.account ?? '', 160), machine: text(raw.machine ?? 'hub', 160, false),
      provider: text(raw.provider ?? '', 20), keyRef: text(raw.keyRef ?? '', 64),
      command: text(raw.command ?? '', 80), app: text(raw.app ?? '', 40),
      setup: text(raw.setup ?? '', 2000, true, true), enabled: raw.enabled ?? true,
      service: text(raw.service ?? '', 40),
    };
    requireValue(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.id) && !['__proto__', 'prototype', 'constructor'].includes(row.id), 'Use a unique connection ID with lowercase letters, digits, underscores or hyphens');
    requireValue(!seen.has(row.id), 'Each connection needs a unique ID'); seen.add(row.id);
    requireValue(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.machine), 'Choose the main computer or a valid computer ID');
    requireValue(['key', 'cli', 'plugin', 'app'].includes(row.kind), 'Choose key, cli, plugin or app');
    requireValue(['', 'elevenlabs', 'other'].includes(row.service), 'Choose ElevenLabs, another service, or no service');
    requireValue(typeof row.enabled === 'boolean', 'Connection enabled must be on or off');
    requireValue(!row.provider || PROVIDERS.includes(row.provider), 'Choose Claude, ChatGPT, Grok, Gemini or Muse Code as the provider');
    if (row.keyRef) validateKeyName(row.keyRef);
    requireValue(!row.command || /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(row.command), 'Enter a command name without a path, arguments or shell syntax');
    requireValue(!row.app || Object.hasOwn(TARGETS, row.app), 'Choose a supported app or Google web-app handoff');
    requireValue(row.kind === 'key' || !row.keyRef, 'Only key connections have a key reference');
    requireValue(row.kind === 'cli' || !row.command, 'Only CLI connections have a command');
    requireValue(row.kind === 'app' || !row.app, 'Only app connections have an app');
    requireValue(['cli', 'plugin'].includes(row.kind) || !row.provider, 'Only CLI or plugin connections have a provider');
    return row;
  });
}
function fingerprint(row) {
  // An omitted/empty service preserves fingerprints from before this field existed.
  const metadata = Object.fromEntries(FIELDS.map((key) => [key, key === 'service' ? row.service || undefined : row[key]]));
  return crypto.createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
}
function keyIdentity(value) {
  return typeof value === 'string' && value ? crypto.createHash('sha256').update(value).digest('hex') : null;
}
function status(row, cfg, ctx) {
  const proof = (ctx.checks || {})[row.id];
  const current = !!proof && proof.fingerprint === fingerprint(row);
  const checkedAt = current && Number.isFinite(proof.checkedAt) ? proof.checkedAt : null;
  const verification = current && row.kind === 'key' && !ctx.keyError && proof.keyIdentity && proof.keyIdentity === ctx.keyIdentities?.[row.keyRef] ? proof.verification || null : null;
  const result = (state, message) => ({ status: state, message, checkedAt, verification });
  if (!row.enabled) return result('needs-setup', 'Disabled. Enable this connection before a project can use it.');
  const machineId = row.machine === 'hub' ? ctx.hubId : row.machine;
  const machine = (ctx.machines || []).find((m) => m.id === machineId);
  if (!machine || !machine.online) return result('needs-attention', 'The selected computer is unavailable. Connect it or choose another computer.');
  const isHub = machineId === ctx.hubId;
  if (row.kind === 'key') {
    if (!isHub) return result('needs-setup', 'Saved keys are available on the main computer only. Choose it for this connection.');
    if (ctx.keyError) return result('needs-attention', 'Saved keys cannot be read. Repair keys.json on the main computer; existing keys have not been replaced.');
    if (!row.keyRef) return result('needs-setup', 'Enter the saved key name this connection uses, then save.');
    if (!(ctx.keys || []).includes(row.keyRef)) return result('needs-key', 'Add the key on the main computer. Its value stays outside connection metadata.');
    return result('ready', verification ? 'Key saved on the main computer. Account-details verification is shown separately; generation and other permissions have not been tested.' : 'Key saved on the main computer. Service access and account permissions have not been tested.');
  }
  if (row.kind === 'app') {
    if (!isHub) return result('needs-setup', 'App handoffs currently run on the main computer. Choose it for this connection.');
    if (!row.app) return result('needs-setup', 'Choose the app for this assisted handoff.');
    if (!ctx.handoffs?.[row.app]?.installed) return result('needs-setup', 'Install this app on the main computer, then check again.');
    return result('ready', ctx.handoffs[row.app].web ? 'Web app can be opened for an assisted handoff. Google account, feature access, quota and generation have not been verified.' : 'App installed for an assisted handoff. Sign-in and task completion need your supervision.');
  }
  if (row.kind === 'plugin' && !row.provider) return result('needs-setup', 'Choose the provider whose CLI has this plugin or MCP tool configured.');
  if (row.provider) {
    if ((cfg.disabledProviders || []).includes(row.provider) || (row.provider === 'muse' && !cfg.muse?.enabled)) return result('needs-attention', 'The selected provider is disabled in app settings.');
    const provider = machine.catalog?.[row.provider];
    if (!provider?.installed) return result('needs-setup', 'Install the selected provider CLI on this computer.');
    if (!provider.authed) return result('needs-login', 'Sign in to the selected provider CLI on this computer, then refresh providers.');
  }
  if (row.kind === 'cli') {
    if (!row.command) return result('needs-setup', 'Enter the command name for this connection.');
    // Remote nodes only advertise our known provider CLIs, not arbitrary tools.
    const known = row.provider && row.command === (row.provider === 'gemini' ? 'agy' : row.provider);
    if (!isHub && !known) return result('needs-setup', 'Generic command checks currently run on the main computer. Choose it for this connection.');
    if (isHub && !(ctx.hasCommand ? ctx.hasCommand(row.command) : which(row.command))) return result('needs-setup', 'This command was not found on the main computer. Install it, then check again.');
    if (known) return result('ready', 'Provider CLI is available and its sign-in check passed. Service-specific account permissions are not tested.');
    if (!current || !proof.confirmed) return result('needs-check', 'Command found. Confirm its account and login manually before using it; installation does not prove service access.');
    return result('ready', 'Command found; account and access were confirmed by you. This is not a live service test.');
  }
  if (!current || !proof.confirmed) return result('needs-check', 'Confirm this tool is configured in the selected provider CLI on this computer and uses the intended account. Past tool use does not prove current access.');
  return result('ready', 'Tool setup and account were confirmed by you. Provider sign-in is available; the tool itself has not been tested.');
}
function check(row, ctx, { confirmed = false } = {}) {
  return { fingerprint: fingerprint(row), checkedAt: Date.now(), confirmed: confirmed === true && ['cli', 'plugin'].includes(row.kind) };
}
async function testService(row, key, { fetch: request = globalThis.fetch, timeoutMs = 10000, maxBytes = 65536 } = {}) {
  requireValue(row.kind === 'key' && row.service === 'elevenlabs', 'A live account-details test is available only for ElevenLabs key connections');
  requireValue(typeof key === 'string' && key.length > 0, 'Save a key before testing this connection');
  const checked = 'Read ElevenLabs account details (GET /v1/user)';
  const result = (status, message, extra = {}) => ({ status, service: 'elevenlabs', checked, checkedAt: Date.now(), message, ...extra });
  const controller = new AbortController();
  let timer, reader, timedOut = false;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
  const run = async () => {
    // The URL is fixed; neither metadata nor the response can redirect the key.
    const response = await request('https://api.elevenlabs.io/v1/user', { method: 'GET', headers: { 'xi-api-key': key, Accept: 'application/json' }, redirect: 'manual', signal: controller.signal });
    if (response.status >= 300 && response.status < 400) return result('failed', 'ElevenLabs redirected the account-details check. The redirect was refused and the key was not forwarded.');
    if (response.status === 401) return result('failed', 'ElevenLabs did not accept this key (401). Replace the key and test again.');
    if (response.status === 403) return result('failed', 'ElevenLabs denied access to account details (403). This key may lack permission for this check; other service permissions have not been tested.');
    if (response.status === 429) return result('failed', 'ElevenLabs rate limited the account-details check (429). Try again later.');
    if (response.status !== 200) return result('failed', 'ElevenLabs could not complete the account-details check' + (Number.isInteger(response.status) ? ` (HTTP ${response.status})` : '') + '. Try again later.');
    if (Number(response.headers.get('content-length')) > maxBytes) return result('failed', 'ElevenLabs returned more account data than this check accepts. No account details were saved.');
    if (!response.body?.getReader) return result('failed', 'ElevenLabs returned an unreadable account response. No account details were saved.');
    reader = response.body.getReader();
    const chunks = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return result('failed', 'ElevenLabs returned more account data than this check accepts. No account details were saved.');
      chunks.push(Buffer.from(value));
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return result('failed', 'ElevenLabs returned an unexpected account response. No account details were saved.'); }
    const identifier = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value) && !value.includes(key);
    if (!object(data) || !identifier(data.user_id) || !identifier(data.workspace_id)) return result('failed', 'ElevenLabs returned an unexpected account response. No account details were saved.');
    return result('verified', 'ElevenLabs accepted the key and returned account details. Voice generation and other service permissions have not been tested.', { accountId: data.user_id, workspaceId: data.workspace_id });
  };
  try { return await Promise.race([run(), timeout]); }
  catch { return result('failed', timedOut ? 'The ElevenLabs account-details check timed out. Try again.' : 'The ElevenLabs account-details check could not connect. Try again.'); }
  finally {
    clearTimeout(timer); controller.abort();
    if (reader) void reader.cancel().catch(() => {});
  }
}
function discover(cfg, ctx) {
  const saved = cfg.connections || [];
  const out = [];
  const add = (raw, reason) => {
    const id = 'discovered-' + crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex').slice(0, 16);
    if (saved.some((row) => row.id === id)) return;
    try { out.push({ ...validateCatalog([{ id, ...raw }])[0], reason }); } catch {} // historical external names may be malformed
  };
  for (const key of ctx.keys || []) if (!saved.some((row) => row.kind === 'key' && row.keyRef === key)) add({ name: key, kind: 'key', keyRef: key }, 'Saved key has no connection record. Service access is unverified.');
  for (const [id, app] of Object.entries(ctx.handoffs || {})) if (app.installed && !saved.some((row) => row.kind === 'app' && row.app === id)) add({ name: app.name, kind: 'app', app: id, enabled: false }, app.web ? 'Google web-app handoff available. Review the account and quota, enable it and select it for a project. No generation or sign-in has been verified.' : 'Installed on the main computer for an assisted handoff. Sign-in is unverified.');
  for (const machine of ctx.machines || []) if (machine.online && machine.catalog?.gemini?.authed) {
    const target = machine.id === ctx.hubId ? 'hub' : machine.id;
    if (!saved.some(row=>row.kind==='plugin'&&row.provider==='gemini'&&row.name==='Nano Banana images'&&row.machine===target)) add({ name: 'Nano Banana images', kind: 'plugin', provider: 'gemini', machine: target, enabled: false, setup: 'Antigravity includes a native image generator. Confirm the intended Google account and available image allowance, enable this tool and select it for the project. Return the native generated image path so Switchboard can import it. No API key or extra-credit purchase is required by this connection.' }, 'Native Antigravity capability. Model sign-in is detected; image generation and quota are not verified by discovery.');
  }
  for (const [provider, tools] of Object.entries(ctx.apps || {})) for (const name of Array.isArray(tools) ? tools : []) {
    if (!saved.some((row) => row.kind === 'plugin' && row.provider === provider && row.name === name)) add({ name, kind: 'plugin', provider }, 'Seen in earlier provider work. Choose the correct computer and account, then confirm current setup.');
  }
  return out.slice(0, 100);
}
function view(cfg, ctx) {
  return {
    connections: (cfg.connections || []).map((row) => ({ ...row, fingerprint: fingerprint(row), ...status(row, cfg, ctx) })),
    discovered: discover(cfg, ctx),
  };
}
module.exports = { FIELDS, validateCatalog, validateKeyName, fingerprint, keyIdentity, status, check, testService, discover, view };
