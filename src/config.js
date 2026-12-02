'use strict';
// Paths, settings, the access token, and the two small files that sit beside
// them: what the lead should always know about you (profile.md) and the keys
// you let workers use (keys.json). Everything lives under ~/.switchboard
// (override with SWITCHBOARD_HOME).
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const connections = require('./connections');

const HOME = process.env.SWITCHBOARD_HOME || path.join(os.homedir(), '.switchboard');
const CONFIG_FILE = path.join(HOME, 'config.json');
const BACKUP_FILE = CONFIG_FILE + '.bak';
const RUNTIME_FILE = path.join(HOME, 'hub-runtime.json');
const RUNTIME_CLAIM = RUNTIME_FILE + '.claim';
const diskVersions = new WeakMap();
const PROFILE_FILE = path.join(HOME, 'profile.md');
const KEYS_FILE = path.join(HOME, 'keys.json');
let VERSION = '0.0.0';
try { VERSION = require('../package.json').version; } catch {}

function scutil(key) {
  try { return require('child_process').execFileSync('scutil', ['--get', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}
// e.g. "Studio Mac" for display, "Studio-Mac.local" for links.
const COMPUTER_NAME = scutil('ComputerName') || os.hostname().replace(/\.local$/, '');
const LOCAL_HOST = (scutil('LocalHostName') || os.hostname().replace(/\.local$/, '')) + '.local';

const DEFAULTS = {
  port: 7717,
  lan: false,                 // listen on the local network (needed for a second Mac)
  machineName: COMPUTER_NAME,
  quality: 'balanced',        // economy | balanced | max
  lead: { provider: 'auto', model: '', effort: '' }, // empty effort follows the model's automatic choice
  access: 'edit',             // read | edit. Full auto is granted per thread, never as the default.
  editPolicy: 'single',        // single writer per folder | parallel writers | manager applies worker proposals
  defaultMachine: '',         // id of the Mac that runs tasks unless a thread says otherwise ('' = the hub)
  maxParallel: 4,             // worker agents running at once
  taskTimeoutMin: 45,
  lean: true,                 // skip your personal MCP servers/plugins in workers to save tokens
  decisions: { ...require('./decisions').DEFAULTS }, // optional metered judgments; CLI agents stay on subscriptions
  workspaceRoot: path.join(os.homedir(), 'switchboard-workspaces'),
  disabledProviders: [],
  connections: [],            // shared service metadata; credentials stay in keys.json
  // How well each subscription suits each kind of work (0-10). Edit in Settings.
  // Your thumbs up and down on answers nudge these over time.
  strengths: {
    plan:     { claude: 9, codex: 8, grok: 7, gemini: 7 },
    code:     { claude: 9, codex: 9, grok: 6, gemini: 7, muse: 7 },
    review:   { codex: 9, claude: 8, grok: 6, gemini: 7, muse: 7 },
    research: { grok: 9, codex: 8, claude: 8, gemini: 7, muse: 6 },
    writing:  { claude: 9, codex: 7, grok: 7, gemini: 7, muse: 6 },
    analysis: { codex: 9, claude: 8, grok: 7, gemini: 7, muse: 6 },
    data:     { codex: 9, claude: 8, grok: 6, gemini: 7, muse: 6 },
    creative: { claude: 9, grok: 8, codex: 7, gemini: 8, muse: 6 },
    quick:    { grok: 8, codex: 8, claude: 8, gemini: 7, muse: 7 },
  },
  // A local model served by Ollama: free, private, no tools. It takes only easy,
  // tool-free tasks, so the subscriptions keep their allowance for real work.
  local: {
    host: 'http://127.0.0.1:11434',
    model: '',                 // '' = pick the largest pulled model that fits comfortably in memory
    maxDifficulty: 2,          // hardest task (1-5) the local model may take
    kinds: ['quick', 'writing', 'analysis', 'data', 'creative'],
  },
  // Claude model per tier. Codex and Grok models are discovered from their CLIs.
  claudeModels: {
    fast: 'claude-haiku-5-5',
    balanced: 'claude-sonnet-5-5',
    deep: 'claude-opus-5-5',
    frontier: 'claude-fable-5-2',
  },
  // Meta's Muse Code (the `muse` command). Off until you switch it on, because it
  // is a separate sign-in and plan from the Muse app.
  muse: { enabled: false, model: '' },
  // How you hear that a run finished or needs you.
  notify: { mac: true, ntfy: '' },
};

function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  for (const d of ['tasks', 'threads']) fs.mkdirSync(path.join(HOME, d), { recursive: true });
}

// Settings the dashboard may read and change. Tokens stay private.
const PUBLIC_KEYS = ['connections', 'defaultMachine', 'quality', 'lead', 'access', 'editPolicy', 'maxParallel', 'taskTimeoutMin', 'lean', 'decisions', 'strengths', 'disabledProviders', 'claudeModels', 'local', 'muse', 'notify', 'machineName', 'workspaceRoot'];
const PROVIDERS = ['claude', 'codex', 'grok', 'gemini', 'muse', 'local'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function invalid(fields) {
  return Object.assign(new Error(Object.values(fields).join('; ')), { status: 400, fields });
}
function requireValue(ok, message) { if (!ok) throw new Error(message); }
function string(v, max = 200, empty = false) {
  requireValue(typeof v === 'string', 'Enter text');
  const s = v.trim();
  requireValue((empty || s.length > 0) && s.length <= max && !/[\x00-\x1f\x7f]/.test(s), `Enter ${empty ? 'at most' : '1 to'} ${max} characters without control characters`);
  return s;
}
const bool = (v) => { requireValue(typeof v === 'boolean', 'Choose on or off'); return v; };
const integer = (lo, hi, label) => (v) => { requireValue(Number.isInteger(v) && v >= lo && v <= hi, `${label} must be a whole number from ${lo} to ${hi}`); return v; };
const unlimitedOr = (validate) => (v) => v === null ? null : validate(v);
const choice = (values) => (v) => { requireValue(values.includes(v), `Choose one of: ${values.join(', ')}`); return v; };
const list = (validate) => (v) => { requireValue(Array.isArray(v), 'Enter a list'); return [...new Set(v.map(validate))]; };
function validateLead(value) {
  requireValue(object(value), 'Choose a Project Manager provider, optional model and reasoning effort');
  requireValue(Object.keys(value).every((key) => ['provider', 'model', 'effort', 'advisor'].includes(key)), 'Unknown Project Manager setting');
  const provider = choice(['auto', 'claude', 'codex', 'grok', 'gemini'])(value.provider);
  const model = value.model === undefined ? '' : string(value.model, 200, true);
  const effort = value.effort === undefined ? '' : choice(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])(value.effort);
  requireValue(provider !== 'auto' || !model, 'Choose a provider before choosing an exact Project Manager model');
  const advisor = value.advisor === undefined ? '' : string(value.advisor, 200, true);
  requireValue(!advisor || provider === 'claude', 'Native advisors are currently supported only for Claude Project Managers');
  requireValue(!advisor || /^(off|fable|opus|sonnet|haiku|claude-[a-z0-9-]+)$/.test(advisor), 'Choose a Claude advisor model, Off, or the Claude Code default');
  return { provider, model, effort, ...(advisor ? { advisor } : {}) };
}
function httpUrl(v) {
  const s = string(v, 2048);
  let u; try { u = new URL(s); } catch {}
  requireValue(u && ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password, 'Enter an http:// or https:// address without a username or password');
  return s;
}
const RULES = {
  port: integer(0, 65535, 'Port'), lan: bool, machineName: (v) => string(v, 120),
  quality: choice(['economy', 'balanced', 'max']), access: choice(['read', 'edit']),
  editPolicy: choice(['single', 'parallel', 'manager']),
  lead: validateLead,
  connections: connections.validateCatalog,
  defaultMachine: (v) => string(v, 160, true),
  maxParallel: unlimitedOr(integer(1, 12, 'Agents at once')), taskTimeoutMin: unlimitedOr(integer(1, 600, 'Time limit')), lean: bool,
  decisions: { enabled: bool, keyRef: connections.validateKeyName, maxCalls: integer(1, 40, 'Decision calls per run'), maxRepairs: integer(0, 2, 'Automatic corrections'), timeoutSeconds: integer(1, 30, 'Decision timeout') },
  workspaceRoot: (v) => { const s = string(v, 4096); requireValue(path.isAbsolute(s) || s.startsWith('~/'), 'Enter a full folder path, such as ~/switchboard-workspaces'); return s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s; },
  disabledProviders: list(choice(PROVIDERS)),
  strengths: Object.fromEntries(Object.keys(DEFAULTS.strengths).map((kind) => [kind, Object.fromEntries(PROVIDERS.map((p) => [p, (v) => { requireValue(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10, 'Scores must be numbers from 0 to 10'); return v; }]))])),
  local: { host: httpUrl, model: (v) => string(v, 200, true), maxDifficulty: integer(1, 3, 'Local model difficulty'), kinds: list(choice(Object.keys(DEFAULTS.strengths))) },
  claudeModels: Object.fromEntries(Object.keys(DEFAULTS.claudeModels).map((t) => [t, (v) => string(v, 200)])),
  muse: { enabled: bool, model: (v) => string(v, 200, true) },
  notify: { mac: bool, ntfy: (v) => { const s = string(v, 128, true).replace(/^https?:\/\/ntfy\.sh\//, ''); requireValue(/^[\w-]{0,64}$/.test(s), 'Use a topic name of at most 64 letters, numbers, underscores or hyphens'); return s; } },
  token: (v) => string(v, 4096), hubToken: (v) => string(v, 4096), hubUrl: httpUrl,
  allowedHosts: list((v) => { const s = string(v, 253); requireValue(/^[a-zA-Z0-9.:[\]-]+$/.test(s), 'Enter a hostname or IP address without a URL or path'); return s; }),
  migrateFull: bool,
};
function validate(raw, rules = RULES, prefix = '', fields = {}) {
  if (!object(raw)) { fields[prefix || 'config'] = 'Settings must be an object'; }
  const out = {};
  if (object(raw)) for (const [key, value] of Object.entries(raw)) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(rules, key)) { fields[field] = `Unknown setting: ${field}`; continue; }
    try { out[key] = typeof rules[key] === 'function' ? rules[key](value) : validate(value, rules[key], field, fields); }
    catch (e) { fields[field] = e.message; }
  }
  if (!prefix && Object.keys(fields).length) throw invalid(fields);
  return out;
}
function merge(base, patch) {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) result[key] = key !== 'lead' && object(value) && object(result[key]) ? merge(result[key], value) : structuredClone(value);
  return result;
}
function fromDisk(saved) {
  // Only the old on-disk Full auto default is migrated; new edits must use a thread.
  if (object(saved) && saved.access === 'full') saved = { ...saved, access: 'edit', migrateFull: true };
  return merge(DEFAULTS, validate(saved));
}
function readConfig(file, missing = false) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (missing && e.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${path.basename(file)} (${e.code || 'read failed'}). Nothing was replaced. Check file permissions or use switchboard config restore.`);
  }
  let saved;
  try { saved = JSON.parse(text); }
  catch { throw new Error(`Cannot read ${path.basename(file)}: invalid JSON. Nothing was replaced. Repair the file or use switchboard config restore.`); }
  try { return { text, config: fromDisk(saved), migrated: object(saved) && saved.access === 'full' }; }
  catch (e) { e.message = `Invalid ${path.basename(file)}: ${e.message}. Nothing was replaced. Repair the file or use switchboard config restore.`; throw e; }
}
function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}
function requirePrimaryOrEmptyHome(saved) {
  if (saved) return;
  try { fs.lstatSync(BACKUP_FILE); }
  catch (e) {
    if (e.code === 'ENOENT') return;
    throw new Error(`Cannot inspect config.json.bak (${e.code || 'read failed'}). Nothing was replaced. Check permissions or use switchboard config restore.`);
  }
  throw new Error('config.json is missing but config.json.bak exists. Nothing was replaced. Stop the hub and use switchboard config restore to recover your settings and access link.');
}
function load({ persist = true } = {}) {
  ensureHome();
  const saved = readConfig(CONFIG_FILE, true);
  requirePrimaryOrEmptyHome(saved);
  const cfg = saved ? saved.config : structuredClone(DEFAULTS);
  diskVersions.set(cfg, saved ? saved.text : null);
  const needsToken = !Object.hasOwn(cfg, 'token');
  if (needsToken) cfg.token = crypto.randomBytes(24).toString('base64url');
  if (persist && (!saved || saved.migrated || needsToken)) save(cfg);
  return cfg;
}
function runtimeRecord() {
  let text;
  try { text = fs.readFileSync(RUNTIME_FILE, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`Cannot read hub-runtime.json (${e.code || 'read failed'}). Stop the hub and repair this file before changing settings.`);
  }
  let record;
  try { record = JSON.parse(text); } catch {}
  if (!object(record) || !Number.isSafeInteger(record.pid) || record.pid <= 0 || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 || typeof record.instance !== 'string' || !/^[a-f0-9]{32}$/.test(record.instance) || (record.startedAt !== undefined && !validProcessStart(record.startedAt))) {
    throw new Error('Invalid hub-runtime.json. Stop the hub and repair this file before changing settings.');
  }
  return { pid: record.pid, port: record.port, instance: record.instance, ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }) };
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if (e.code === 'ESRCH') return false;
    // A reused PID can now belong to another user. EPERM establishes that the
    // process exists; its start time still determines whether it is our hub.
    if (e.code === 'EPERM') return true;
    throw new Error(`Cannot confirm whether the registered hub is running (${e.code || 'process check failed'}). Stop the hub before changing settings.`);
  }
}
const validProcessStart = (value) => typeof value === 'string' && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
function processStart(pid) {
  let startedAt;
  try {
    startedAt = require('child_process').execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim().replace(/\s+/g, ' ');
  } catch {
    // The process may have ended between the PID check and ps.
    if (!processAlive(pid)) return null;
    throw new Error('Cannot confirm the registered hub process start time. Stop the hub before changing settings.');
  }
  if (!validProcessStart(startedAt)) throw new Error('Cannot confirm the registered hub process start time. Stop the hub before changing settings.');
  return startedAt;
}
function runtimeAlive(record) {
  if (!processAlive(record.pid)) return false;
  // A PID can belong to a different process after a crash or reboot.
  if (!record.startedAt) throw new Error('Cannot confirm the registered hub: hub-runtime.json has no process start time. Stop the hub and remove this old runtime record before trying again.');
  return processStart(record.pid) === record.startedAt;
}
function runtimeClaimError() {
  return Object.assign(new Error('Hub registration or settings are being changed, or an interrupted change left hub-runtime.json.claim. Try again; if it persists, stop all Switchboard hub processes and remove that empty claim folder before restarting.'), { status: 409 });
}
function withRuntimeClaim(fn) {
  try { fs.mkdirSync(RUNTIME_CLAIM, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') throw runtimeClaimError(); throw e; }
  try { return fn(); }
  finally { fs.rmdirSync(RUNTIME_CLAIM); }
}
function readHubRuntime() {
  // Do not interpret the gap between removing a stale record and publishing its
  // replacement as permission for another process to write configuration.
  try { fs.lstatSync(RUNTIME_CLAIM); throw runtimeClaimError(); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const record = runtimeRecord();
  return record && runtimeAlive(record) ? record : null;
}
function clearHubRuntime(descriptor) {
  // Shutdown may run after a temporary home was removed. There is nothing to
  // claim or clean in that case; any actual deletion still rechecks ownership
  // while holding the claim below.
  if (!descriptor || !runtimeRecord()) return false;
  return withRuntimeClaim(() => {
    const record = runtimeRecord();
    if (!record || !descriptor || record.instance !== descriptor.instance || record.pid !== descriptor.pid || record.startedAt !== descriptor.startedAt) return false;
    fs.unlinkSync(RUNTIME_FILE);
    return true;
  });
}
function registerHubRuntime(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The running hub needs a port from 1 to 65535');
  ensureHome();
  return withRuntimeClaim(() => {
    const current = runtimeRecord();
    if (current) {
      if (runtimeAlive(current)) throw new Error('A hub is already registered for this configuration. Stop it before starting another hub.');
      fs.unlinkSync(RUNTIME_FILE);
    }
    const record = { pid: process.pid, port, instance: crypto.randomBytes(16).toString('hex'), startedAt: processStart(process.pid) };
    const tmp = `${RUNTIME_FILE}.${record.instance}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
      // The claim covers stale cleanup and publication; the link also refuses
      // to replace a record written by an older version without that claim.
      fs.linkSync(tmp, RUNTIME_FILE);
    } catch (e) {
      if (e.code === 'EEXIST') throw new Error('Another hub registered while this one was starting. Stop it before starting another hub.');
      throw e;
    } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    return record;
  });
}
function save(cfg, source = cfg) {
  const candidate = merge(DEFAULTS, validate(cfg));
  ensureHome();
  // The same claim serializes offline writes and hub registration. An earlier
  // asynchronous CLI probe is not enough: a hub may have started since then.
  return withRuntimeClaim(() => {
    const runtime = runtimeRecord();
    if (runtime && runtimeAlive(runtime) && runtime.pid !== process.pid) {
      throw Object.assign(new Error('The hub is now running in another process. Nothing was replaced. Retry the command so it can use the running hub.'), { status: 409 });
    }
    // Never replace an unreadable configuration, including one changed externally.
    const previous = readConfig(CONFIG_FILE, true);
    if (diskVersions.has(source) && diskVersions.get(source) !== (previous ? previous.text : null)) {
      throw Object.assign(new Error('The saved configuration changed outside this window. Nothing was replaced. Reload the configuration before saving again; stop the hub before editing config.json directly.'), { status: 409 });
    }
    requirePrimaryOrEmptyHome(previous);
    // A link read or an ordinary restart must not erase the previous settings.
    // Preserve the exact bytes too, so callers keep the correct disk baseline.
    if (previous && !previous.migrated && JSON.stringify(stable(previous.config)) === JSON.stringify(stable(candidate))) {
      for (const value of [cfg, source, candidate]) diskVersions.set(value, previous.text);
      return candidate;
    }
    const text = JSON.stringify(candidate, null, 2) + '\n';
    atomicWrite(BACKUP_FILE, previous ? previous.text : text);
    atomicWrite(CONFIG_FILE, text);
    for (const value of [cfg, source, candidate]) diskVersions.set(value, text);
    return candidate;
  });
}
function loadBackup() { return readConfig(BACKUP_FILE).config; }
function restoreBackup() {
  ensureHome();
  return withRuntimeClaim(() => {
    const runtime = runtimeRecord();
    if (runtime && runtimeAlive(runtime)) throw Object.assign(new Error('Stop the hub before restoring settings. Nothing was replaced.'), { status: 409 });
    const saved = readConfig(BACKUP_FILE);
    let current = null;
    try { current = fs.readFileSync(CONFIG_FILE, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot preserve the current config.json (${e.code || 'read failed'}); nothing was restored`); }
    const preservedPath = current === null ? null : `${CONFIG_FILE}.before-restore-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    if (preservedPath) atomicWrite(preservedPath, current);
    // Keep the last-good backup untouched, even if the current file is damaged.
    atomicWrite(CONFIG_FILE, saved.text);
    diskVersions.set(saved.config, saved.text);
    return { config: saved.config, preservedPath };
  });
}
function rotateToken(cfg) {
  const candidate = save({ ...cfg, token: crypto.randomBytes(24).toString('base64url') }, cfg);
  Object.assign(cfg, candidate);
  return cfg.token;
}
function publicSettings(cfg) { return Object.fromEntries(PUBLIC_KEYS.map((key) => [key, structuredClone(cfg[key])])); }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  return object(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
}
function revision(cfg) { return crypto.createHash('sha256').update(JSON.stringify(stable(publicSettings(cfg)))).digest('hex'); }
function publicView(cfg) { return { ...publicSettings(cfg), _revision: revision(cfg) }; }
function applyPatch(cfg, patch) {
  const changes = validate(patch, Object.fromEntries(PUBLIC_KEYS.map((key) => [key, RULES[key]])));
  const candidate = save(merge(cfg, changes), cfg);
  Object.assign(cfg, candidate);
  return cfg;
}

// ---- what the lead should always know about you ----
function loadProfile() {
  try { return fs.readFileSync(PROFILE_FILE, 'utf8').trim(); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw new Error(`Cannot read profile.md (${e.code || 'read failed'})`); }
}
function saveProfile(text, expectedText) {
  if (typeof text !== 'string' || text.trim().length > 6000) throw invalid({ text: 'Shared context must be text of at most 6,000 characters' });
  if (expectedText !== undefined && (typeof expectedText !== 'string' || expectedText.trim() !== loadProfile())) {
    throw Object.assign(new Error('Shared context changed since you opened it. Reload it before saving.'), { status: 409, fields: { text: 'A newer version is already saved' } });
  }
  ensureHome();
  atomicWrite(PROFILE_FILE, text.trim() + '\n');
}
function appendProfile(line) {
  line = String(line || '').replace(/\s+/g, ' ').trim().replace(/^[-*]\s*/, '');
  if (!line) return false;
  const cur = loadProfile();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (norm(cur).includes(norm(line)) || cur.length > 5000) return false;
  const next = `${cur ? cur + '\n' : ''}- ${line}`;
  if (next.length > 6000) return false;
  saveProfile(next, cur);
  return true;
}

// ---- keys you let workers use (API keys for your own pipelines) ----
// Names that would change how the agents themselves sign in or run are refused:
// a stored OPENAI_API_KEY, for one, would move ChatGPT work onto metered billing.
const validateKeyName = connections.validateKeyName;
function loadKeys() {
  let raw;
  try { raw = fs.readFileSync(KEYS_FILE, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('Cannot read keys.json. Nothing was replaced. Check its permissions on the hub.');
  }
  let keys;
  try { keys = JSON.parse(raw); }
  catch { throw new Error('Cannot read keys.json: invalid JSON. Nothing was replaced. Repair the file on the hub.'); }
  try {
    requireValue(object(keys), 'Expected an object');
    for (const [name, value] of Object.entries(keys)) {
      requireValue(validateKeyName(name) === name, 'Invalid key name');
      requireValue(typeof value === 'string' && value.length > 0 && value.length <= 8000 && !value.includes('\0'), 'Invalid key value');
    }
  } catch { throw new Error('Invalid keys.json. Nothing was replaced. Repair the key names and values on the hub.'); }
  return keys;
}
function readKeyStatus() {
  try {
    const values = loadKeys();
    // Private invalidation evidence only; callers publish names, never these digests.
    return { keys: Object.keys(values).sort(), keyIdentities: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, connections.keyIdentity(value)])) };
  }
  catch (e) { return { keys: [], keyIdentities: {}, error: e.message }; }
}
function setKey(name, value) {
  name = validateKeyName(name);
  requireValue(typeof value === 'string' && value.length <= 8000 && !value.includes('\0'), 'Enter a key of at most 8000 characters, or an empty value to remove it');
  const keys = loadKeys(); // fail closed: a damaged store must never be silently discarded
  if (value) keys[name] = value; else delete keys[name];
  ensureHome();
  atomicWrite(KEYS_FILE, JSON.stringify(keys, null, 2));
  return Object.keys(keys).sort();
}

// Secure setup can write the application's ignored .env.local. Read only the
// dedicated credential here; never load that file into the CLI environment.
function readDecisionCredential(name = DEFAULTS.decisions.keyRef, envFile = path.join(__dirname, '..', '.env.local')) {
  const stored = loadKeys()[name];
  if (stored) return { value: stored, source: 'protected key storage' };
  if (process.env[name]) return { value: process.env[name], source: 'hub environment' };
  if (name !== DEFAULTS.decisions.keyRef) return { value: '', source: '' };
  let stat;
  try { stat = fs.lstatSync(envFile); }
  catch (e) { if (e.code === 'ENOENT') return { value: '', source: '' }; throw new Error('Cannot inspect the Decisions credential file.'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error('The Decisions credential file must be a regular private env file of at most 64 KB.');
  let text;
  try { text = fs.readFileSync(envFile, 'utf8'); } catch { throw new Error('Cannot read the Decisions credential file.'); }
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?(DECISIONS_API_KEY|OPENAI_API_KEY)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^#\r\n]+))\s*$/.exec(line);
    if (match) values[match[1]] = (match[2] ?? match[3] ?? match[4]).trim();
  }
  const value = values.DECISIONS_API_KEY || values.OPENAI_API_KEY || '';
  return { value, source: value ? 'application .env.local' : '' };
}

module.exports = { HOME, LOCAL_HOST, DEFAULTS, VERSION, validateLead, load, save, rotateToken, publicView, revision, applyPatch, loadBackup, restoreBackup, readHubRuntime, registerHubRuntime, clearHubRuntime, ensureHome, loadProfile, saveProfile, appendProfile, loadKeys, readKeyStatus, validateKeyName, setKey, readDecisionCredential };
