'use strict';
// One adapter per subscription. Each drives the vendor's own official CLI in
// headless mode, so work is billed to the subscription you are signed in with:
//   claude -> Claude Code   (`claude -p`)
//   codex  -> ChatGPT Codex (`codex exec`)
//   grok   -> Grok Build    (`grok --prompt-file`)
//   gemini -> Antigravity   (`agy --input-format stream-json`)
//   muse   -> Muse Code     (`muse exec`), off until you switch it on
// An adapter knows how to find the CLI, check sign-in, list models, build the
// command line, and translate the CLI's event stream into Switchboard events.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const HOME = os.homedir();
const EXTRA_PATHS = [
  path.join(HOME, '.local/bin'), path.join(HOME, '.grok/bin'), path.join(HOME, '.claude/local'),
  path.join(HOME, '.npm-global/bin'), path.join(HOME, '.bun/bin'), '/opt/homebrew/bin', '/usr/local/bin',
];
const TIERS = ['fast', 'balanced', 'deep', 'frontier'];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const LABELS = { claude: 'Claude', codex: 'ChatGPT', grok: 'Grok', gemini: 'Gemini', muse: 'Muse', local: 'Local' };
const ORDER = ['read', 'edit', 'full'];
// The lowest access level at which each subscription's agent can do each thing
// (null: never). "shell" is running commands; "system" is reaching outside the
// thread's folder (installing a login item, say). ChatGPT always stays inside
// the folder; Muse Code has no strictly read-only mode.
const CAN = {
  claude: { files: 'edit', shell: 'edit', system: 'full', readOnly: true },
  codex: { files: 'edit', shell: 'edit', system: null, readOnly: true },
  grok: { files: 'edit', shell: 'full', system: 'full', readOnly: true },
  gemini: { files: 'edit', shell: 'full', system: 'full', readOnly: true },
  muse: { files: 'edit', shell: 'edit', system: 'full', readOnly: false },
  local: { files: null, shell: null, system: null, readOnly: true },
};
const can = (p, what, access) => { const at = CAN[p] && CAN[p][what]; return !!at && ORDER.indexOf(access) >= ORDER.indexOf(at); };

function envPath() {
  return [...new Set([...(process.env.PATH || '').split(':'), ...EXTRA_PATHS])].filter(Boolean).join(':');
}
function which(name) {
  for (const dir of envPath().split(':')) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}
// Environment for the CLIs. If Switchboard was itself started from inside a
// Claude session, drop that session's variables so the child signs in normally.
function childEnv(extra, omit = []) {
  const env = { ...process.env, PATH: envPath() };
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) {
    for (const k of Object.keys(env)) {
      if (k === 'CLAUDE_CODE_OAUTH_TOKEN') continue;
      if (/^CLAUDE(_|CODE)/.test(k) || k === 'ANTHROPIC_BASE_URL') delete env[k];
    }
  }
  for (const key of omit) delete env[key];
  if (extra) Object.assign(env, extra);       // keys you saved for workers that run commands
  return env;
}
function run(cmd, args, timeout = 20000, omitEnv = []) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env: childEnv(undefined, omitEnv), maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout || '') + String(stderr || '') });
    });
  });
}
function clip(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; }
function toolOutput(value) {
  const text = String(value ?? '');
  return { detail: text.length > 4000 ? text.slice(0, 1800) + '\n[output shortened]\n' + text.slice(-2100) : text, shortened: text.length > 4000 };
}
function pickTier(models, tier) {
  const order = {
    fast: ['fast', 'balanced', 'deep', 'frontier'],
    balanced: ['balanced', 'deep', 'fast', 'frontier'],
    deep: ['deep', 'frontier', 'balanced', 'fast'],
    frontier: ['frontier', 'deep', 'balanced', 'fast'],
  }[tier] || TIERS;
  for (const t of order) if (models[t]) return { tier: t, model: models[t] };
  return null;
}
// Highest supported effort that does not exceed the one asked for.
function clampEffort(wanted, supported) {
  if (!supported || !supported.length) return wanted;
  let i = EFFORTS.indexOf(wanted);
  for (; i >= 0; i--) if (supported.includes(EFFORTS[i])) return EFFORTS[i];
  return supported[0];
}
// A model-specific list (even an empty one) takes precedence over provider defaults.
function supportedEfforts(catalog, model) {
  const byModel = catalog.effortsByModel;
  return byModel && Object.hasOwn(byModel, model) ? byModel[model] : catalog.efforts;
}

// ---------------------------------------------------------------- Claude ---
function findClaude() {
  const onPath = which('claude');
  if (onPath) return onPath;
  // Fall back to the copy bundled with the Claude desktop app.
  const root = path.join(HOME, 'Library/Application Support/Claude/claude-code');
  try {
    const versions = fs.readdirSync(root).filter((v) => /^\d+\./.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      for (const sub of fs.readdirSync(path.join(root, v))) {
        const p = path.join(root, v, sub, 'claude.app/Contents/MacOS/claude');
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  return null;
}
const READ_TOOLS = 'Read,Glob,Grep,WebSearch,WebFetch';

// Native advisor ordering from Claude Code's documented compatibility table.
// Unknown models are not promised support. Claude still checks account access.
function claudeAdvisorRank(model) {
  const alias = { haiku: 3, sonnet: 5, opus: 6, fable: 9 };
  if (alias[model]) return alias[model];
  const id = String(model || '').replace(/-\d{8}$/, '');
  return ({ 'claude-haiku-4-5': 1, 'claude-sonnet-4-6': 1, 'claude-opus-4-6': 2,
    'claude-sonnet-5': 3, 'claude-haiku-5-5': 3, 'claude-opus-4-7': 4, 'claude-opus-4-8': 4,
    'claude-sonnet-5-5': 5, 'claude-opus-5': 6, 'claude-opus-5-5': 6,
    'claude-fable-5': 7, 'claude-fable-5-1': 8, 'claude-fable-5-2': 9 })[id] || 0;
}
function claudeAdvisorModels(models, version) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  if (!v || Number(v[1]) < 2 || (Number(v[1]) === 2 && Number(v[2]) === 1 && Number(v[3]) < 321) || (Number(v[1]) === 2 && Number(v[2]) < 1)) return {};
  const names = [...new Set(Object.values(models || {}).flat().filter(Boolean))];
  return Object.fromEntries(names.map((main) => [main, names.filter((advisor) =>
    claudeAdvisorRank(main) && claudeAdvisorRank(advisor) >= claudeAdvisorRank(main) && !/^claude-haiku-4-5(?:-|$)/.test(advisor))]));
}
const claude = {
  id: 'claude',
  async detect(cfg) {
    const bin = findClaude();
    if (!bin) return { installed: false, hint: 'Install Claude Code: curl -fsSL https://claude.ai/install.sh | bash' };
    const [r, version] = await Promise.all([run(bin, ['auth', 'status']), run(bin, ['--version'])]);
    let authed = false;
    try { authed = !!JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1)).loggedIn; } catch {}
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) authed = true;
    const quoted = /\s/.test(bin) ? `"${bin}"` : bin;
    return {
      installed: true, bin, authed,
      hint: authed ? '' : `Sign in once in Terminal: ${quoted} auth login`,
      models: { ...cfg.claudeModels },
      advisorModels: claudeAdvisorModels(cfg.claudeModels, version.out.trim()),
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    };
  },
  command(job, info) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', job.model, '--effort', job.effort];
    const settings = job.advisor === 'off' ? { env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } } : {};
    if (job.system) args.push('--system-prompt', job.system);
    if (job.advisor && job.advisor !== 'off') args.push('--advisor', job.advisor);
    if (job.lean) args.push('--strict-mcp-config');
    if (job.ephemeral) args.push('--no-session-persistence');
    if (job.resume) args.push('--resume', job.resume);
    if (job.access === 'none') args.push('--tools', '');
    else if (job.access === 'read') args.push('--tools', READ_TOOLS, '--allowedTools', READ_TOOLS);
    else if (job.access === 'full') args.push('--permission-mode', 'bypassPermissions');
    // Edit files: edits are accepted, and commands run inside Claude Code's own
    // sandbox (writes only in this folder, no network), so nothing waits for an
    // approval nobody is there to give.
    else {
      args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'WebSearch,WebFetch');
      settings.sandbox = { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false };
    }
    if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));
    return { cmd: info.bin, args, stdin: job.prompt,
      ...(job.advisor === 'off' ? { env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } } : {}) };
  },
  parse: parseClaudeLike,
};

// Claude Code's stream-json, which Grok's `streaming-messages-json` mirrors.
function toolDetail(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.description ?? input.prompt;
  return clip(v != null ? v : JSON.stringify(input), 300);
}
function parseClaudeLike(o, st, emit) {
  if (o.type === 'system' && o.subtype === 'init') {
    if (o.session_id) emit({ t: 'session', id: o.session_id });
    return;
  }
  if (o.type === 'assistant' && o.message) {
    for (const b of o.message.content || []) {
      if (b.type === 'text' && b.text && b.text.trim()) { st.lastText = b.text; emit({ t: 'text', text: b.text }); }
      else if (b.type === 'thinking' && b.thinking) emit({ t: 'thinking', text: b.thinking });
      else if (b.type === 'tool_use') {
        const meta = { name: b.name, command: clip(b.input?.command, 1200), path: clip(b.input?.file_path ?? b.input?.path, 600), metadataShortened: String(b.input?.command || '').length > 1200 || String(b.input?.file_path ?? b.input?.path ?? '').length > 600 };
        if (b.id) {
          st.toolUses ||= new Map();
          st.toolUses.set(b.id, meta);
          if (st.toolUses.size > 128) st.toolUses.delete(st.toolUses.keys().next().value);
        }
        emit({ t: 'tool', name: b.name, detail: toolDetail(b.input) });
      }
    }
    return;
  }
  if (o.type === 'user' && o.message && Array.isArray(o.message.content)) {
    for (const b of o.message.content) {
      if (b.type !== 'tool_result') continue;
      const txt = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content : []).map((c) => c.text || '').join(' ');
      const meta = st.toolUses?.get(b.tool_use_id) || {};
      st.toolUses?.delete(b.tool_use_id);
      if (b.is_error) emit({ t: 'tool-error', callId: b.tool_use_id, ...meta, detail: clip(txt, 300) });
      emit({ t: 'tool-result', callId: b.tool_use_id, ...meta, isError: b.is_error === true, ...toolOutput(txt) });
    }
    return;
  }
  if (o.type === 'result') {
    const u = o.usage || {};
    st.usage = {
      input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0),
      cached: u.cache_read_input_tokens || 0,
      output: u.output_tokens || 0,
      cost: o.total_cost_usd || 0,
    };
    // Fresh-call ledgers include advisor and helper usage that .usage omits.
    // On resume the ledger also includes earlier session spend; keep the
    // existing per-turn fallback rather than counting that history twice.
    const models = !st.resumed && o.modelUsage && !Array.isArray(o.modelUsage) ? Object.values(o.modelUsage) : [];
    const fields = ['inputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'outputTokens'];
    if (models.length && models.every((m) => m && fields.every((k) => Number.isFinite(m[k]) && m[k] >= 0))) {
      st.usage.input = models.reduce((sum, m) => sum + m.inputTokens + m.cacheCreationInputTokens, 0);
      st.usage.cached = models.reduce((sum, m) => sum + m.cacheReadInputTokens, 0);
      st.usage.output = models.reduce((sum, m) => sum + m.outputTokens, 0);
    }
    if (o.is_error) st.error = (Array.isArray(o.errors) && o.errors.join('\n')) || o.result || o.subtype || 'failed';
    else st.result = typeof o.result === 'string' && o.result ? o.result : st.lastText;
  }
}

// ----------------------------------------------------------------- Codex ---
function codexModels() {
  const home = process.env.CODEX_HOME || path.join(HOME, '.codex');
  const out = { models: {}, effortsByModel: {} };
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    for (const m of cache.models || []) {
      if (m.visibility !== 'list' || !m.slug) continue;
      const s = m.slug.toLowerCase();
      const tier = /luna|mini|nano/.test(s) ? 'fast' : /terra/.test(s) ? 'balanced' : /astra/.test(s) ? 'frontier' : /sol/.test(s) ? 'deep' : 'balanced';
      (out.models[tier] = out.models[tier] || []).push(m.slug);   // newest first; later ones are fallbacks
      out.effortsByModel[m.slug] = (m.supported_reasoning_levels || []).map((e) => e.effort || e).filter(Boolean);
    }
  } catch {}
  return out;
}
const codex = {
  id: 'codex',
  async detect() {
    const bin = which('codex');
    if (!bin) return { installed: false, hint: 'Install the Codex CLI: npm install -g @openai/codex' };
    const r = await run(bin, ['login', 'status']);
    const authed = /logged in/i.test(r.out) && !/not logged in/i.test(r.out);
    const { models, effortsByModel } = codexModels();
    return {
      installed: true, bin, authed,
      hint: authed ? '' : 'Sign in once in Terminal: codex login',
      models, effortsByModel,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    };
  },
  command(job, info) {
    const args = ['exec', '--json', '--skip-git-repo-check', '--color', 'never'];
    if (job.model) args.push('-m', job.model);
    args.push('-c', `model_reasoning_effort="${job.effort}"`);
    // ChatGPT always works inside its sandbox. Full auto adds network access for
    // the commands it runs; it never gets to write outside the folder.
    args.push('-s', job.access === 'none' || job.access === 'read' ? 'read-only' : 'workspace-write');
    if (job.access === 'full') args.push('-c', 'sandbox_workspace_write.network_access=true');
    if (job.lean) args.push('--ignore-user-config');
    if (job.ephemeral) args.push('--ephemeral');
    args.push('-C', job.cwd);
    const prompt = job.system ? `${job.system}\n\n---\n\n${job.prompt}` : job.prompt;
    if (job.resume) { args.push('resume', job.resume, prompt); return { cmd: info.bin, args, stdin: '' }; }
    args.push('-');
    return { cmd: info.bin, args, stdin: prompt };
  },
  parse(o, st, emit) {
    if (o.type === 'thread.started') { if (o.thread_id) emit({ t: 'session', id: o.thread_id }); return; }
    if (o.type === 'turn.completed') {
      const u = o.usage || {};
      const cached = u.cached_input_tokens || 0;
      st.usage = { input: Math.max(0, (u.input_tokens || 0) - cached), cached, output: u.output_tokens || 0, cost: 0 };
      st.result = st.lastText;
      return;
    }
    if (o.type === 'error' || o.type === 'turn.failed') {
      let msg = o.message || (o.error && o.error.message) || 'failed';
      try { const inner = JSON.parse(msg); msg = (inner.error && inner.error.message) || inner.message || msg; } catch {}
      st.error = msg;
      return;
    }
    const it = o.item;
    if (!it) return;
    const done = o.type === 'item.completed';
    if (it.type === 'agent_message' && done && it.text) { st.lastText = it.text; emit({ t: 'text', text: it.text }); }
    else if (it.type === 'reasoning' && done && it.text) emit({ t: 'thinking', text: it.text });
    else if (it.type === 'command_execution') {
      if (o.type === 'item.started') emit({ t: 'tool', name: 'shell', detail: clip(it.command, 300) });
      else if (done) {
        const meta = { callId: it.id, command: clip(it.command, 1200), exitCode: it.exit_code, metadataShortened: String(it.command || '').length > 1200 };
        if (it.exit_code) emit({ t: 'tool-error', ...meta, detail: clip(`exit ${it.exit_code}: ${String(it.aggregated_output || '').slice(-240)}`, 300) });
        emit({ t: 'tool-result', name: 'shell', ...meta, ...toolOutput(it.aggregated_output) });
      }
    }
    else if (it.type === 'file_change' && done) for (const c of it.changes || []) emit({ t: 'file', path: c.path, kind: c.kind });
    else if (it.type === 'web_search' && done) emit({ t: 'tool', name: 'web_search', detail: clip(it.query || '', 300) });
    else if (it.type === 'mcp_tool_call' && o.type === 'item.started') emit({ t: 'tool', name: `${it.server || 'mcp'}.${it.tool || ''}`, detail: '' });
    else if (it.type === 'error' && done) emit({ t: 'note', text: clip(it.message, 400) });
  },
};

// ------------------------------------------------------------------ Grok ---
const grok = {
  id: 'grok',
  async detect() {
    const bin = which('grok');
    if (!bin) return { installed: false, hint: 'Install Grok Build from x.ai, then run: grok login --oauth' };
    const r = await run(bin, ['models']);
    const authFailed = /not authenticated|not signed in|not logged in|authentication required/i.test(r.out);
    const models = {};
    let def = null;
    const list = r.out.split(/Available models:?/i)[1] || '';
    for (const line of list.split('\n')) {
      const m = line.match(/^\s*[*\-•]?\s*([a-z0-9][\w.\-]*)(\s*\(default\))?/i);
      if (!m) continue;
      const s = m[1].toLowerCase();
      if (m[2]) def = m[1];
      const tier = /fast|mini|lite/.test(s) ? 'fast' : /heavy|max/.test(s) ? 'frontier' : 'main';
      (models[tier] = models[tier] || []).push(m[1]);
    }
    // The default model does balanced and deep work; other full-size models are fallbacks.
    const main = models.main || [];
    delete models.main;
    if (def && main.includes(def)) { main.splice(main.indexOf(def), 1); main.unshift(def); }
    if (main.length) { models.balanced = main; models.deep = main; }
    // A key being present does not prove it works. Keep inherited credentials,
    // but require a successful model listing before reporting readiness.
    const authed = r.code === 0 && !authFailed && Object.keys(models).length > 0;
    return {
      installed: true, bin, authed,
      hint: authed ? '' : authFailed ? 'Sign in once in Terminal: grok login --oauth'
        : 'Grok is installed, but its model check failed. Run grok models in Terminal, then try again.',
      models,
      efforts: ['low', 'medium', 'high'],
    };
  },
  command(job, info) {
    const args = ['--output-format', 'streaming-messages-json', '--cwd', job.cwd, '--effort', job.effort];
    if (job.model) args.push('-m', job.model);
    if (job.system) args.push('--system-prompt-override', job.system);
    if (job.resume) args.push('--resume', job.resume);
    // A headless Grok run is cancelled outright when a tool needs approval, so
    // each mode allows what it may use by rule and removes the tools it may not.
    // Sub-agents need an approval too, so they are off below Full auto.
    const WEB = ['--allow', 'WebFetch', '--allow', 'WebSearch'];
    if (job.access === 'none') args.push('--disable-web-search', '--no-subagents', '--permission-mode', 'default', '--disallowed-tools', 'run_terminal_command,write,search_replace');
    else if (job.access === 'read') args.push('--no-subagents', '--permission-mode', 'default', ...WEB, '--disallowed-tools', 'run_terminal_command,write,search_replace');
    else if (job.access === 'full') args.push('--always-approve');
    else args.push('--no-subagents', '--permission-mode', 'acceptEdits', '--allow', 'Write', '--allow', 'Edit', ...WEB, '--disallowed-tools', 'run_terminal_command');
    return { cmd: info.bin, args, promptFileFlag: '--prompt-file', prompt: job.prompt };
  },
  parse: parseClaudeLike,
};

// --------------------------------------------------------------- Gemini ---
// Personal Google subscriptions now use Antigravity, not the retired Gemini
// Code Assist personal-account route. Never inherit API/Vertex authentication
// or silently fall back to AI credits after the subscription quota runs out.
const GOOGLE_AUTH_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'AGY_ADC_AUTH'];
const GOOGLE_SUBSCRIPTION = { modelProvider: '', useG1Credits: false };
const gemini = {
  id: 'gemini',
  async detect() {
    const bin = which('agy');
    if (!bin) return { installed: false, hint: 'Install Antigravity CLI from https://antigravity.google/download, then run agy to sign in.' };
    const version = await run(bin, ['--version'], 20000, GOOGLE_AUTH_ENV);
    const v = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version.out);
    const current = v && (Number(v[1]) > 1 || (Number(v[1]) === 1 && (Number(v[2]) > 5 || (Number(v[2]) === 5 && Number(v[3]) >= 9))));
    if (version.code !== 0 || !current) return { installed: true, bin, authed: false, models: {}, hint: 'Update Antigravity CLI to 1.5.9 or newer: agy update' };
    const r = await run(bin, ['--settings', JSON.stringify(GOOGLE_SUBSCRIPTION), 'models'], 20000, GOOGLE_AUTH_ENV);
    const models = {}, effortsByModel = {};
    // Use only advertised Gemini slugs with an explicit reasoning level. The
    // CLI also lists other vendors and orchestrators; those are separate lanes.
    for (const line of r.out.split('\n')) {
      const m = /^(gemini-[a-z0-9][a-z0-9.-]*-(low|medium|high|xhigh|max))\s+\S/i.exec(line.trim());
      if (!m || effortsByModel[m[1]]) continue;
      const tier = /flash|lite/.test(m[1]) ? 'fast' : ['xhigh', 'max'].includes(m[2]) ? 'frontier' : m[2] === 'high' ? 'deep' : 'balanced';
      (models[tier] ||= []).push(m[1]);
      effortsByModel[m[1]] = [m[2]];
    }
    for (const [tier, list] of Object.entries(models)) list.sort((a, b) => {
      const wanted = tier === 'fast' ? 'low' : 'medium';
      return Number(b.endsWith('-' + wanted)) - Number(a.endsWith('-' + wanted)); // otherwise retain the vendor's order
    });
    const authFailed = /please sign in|not signed in|not authenticated|authentication required|unauthorized/i.test(r.out);
    const authed = r.code === 0 && !authFailed && Object.keys(models).length > 0;
    return { installed: true, bin, authed, models, effortsByModel,
      hint: authed ? '' : authFailed ? 'Sign in once with your Google account in Terminal: agy'
        : 'Antigravity model check failed. Run agy models in Terminal, then Recheck. This does not test generation or prove a paid plan.',
      efforts: [...new Set(Object.values(effortsByModel).flat())] };
  },
  command(job, info) {
    const full = job.access === 'full', read = ['none', 'read'].includes(job.access);
    let cwd = job.cwd;
    try { cwd = fs.realpathSync(cwd); } catch {} // macOS /var and /tmp aliases must match native permission targets
    const deny = full ? [] : ['command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)'];
    if (read) deny.push('write_file(*)');
    if (job.access === 'none') deny.push('read_file(*)', 'read_url(*)');
    if (job.lean && !deny.includes('mcp(*)')) deny.push('mcp(*)');
    const allow = job.access === 'none' ? [] : [`read_file(${cwd})`, 'read_url(*)'];
    if (!read) allow.push(`write_file(${cwd})`);
    const settings = { ...GOOGLE_SUBSCRIPTION, allowNonWorkspaceAccess: full,
      // CLI 1.5.9 strict mode also denies workspace reads. Readers use explicit
      // write/command deny rules with scoped read grants; no-tools PM calls
      // keep strict mode and deny every file/web/command namespace.
      toolPermission: job.access === 'none' ? 'strict' : full ? 'always-proceed' : 'request-review',
      permissions: { deny, allow } };
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--mode', read ? 'plan' : 'accept-edits', '--settings', JSON.stringify(settings)];
    if (job.model) args.push('--model', job.model);
    if (job.effort) args.push('--effort', job.effort);
    if (job.resume) args.push('--conversation', job.resume);
    const prompt = job.system ? `${job.system}\n\n---\n\n${job.prompt}` : job.prompt;
    return { cmd: info.bin, args, omitEnv: GOOGLE_AUTH_ENV,
      stdin: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' };
  },
  parse(o, st, emit) {
    if (o.event === 'init') {
      if (o.conversation_id) { st.geminiConversation = o.conversation_id; emit({ t: 'session', id: o.conversation_id }); }
      return;
    }
    if (o.event === 'step_update' && o.step_update) {
      const s = o.step_update, key = s.step_index;
      st.geminiSteps ||= new Map();
      const step = st.geminiSteps.get(key) || { text: '', done: false, started: false };
      st.geminiSteps.set(key, step);
      if (step.done) return;
      if (s.step_type === 'agent_response') {
        step.text += typeof s.text_delta === 'string' ? s.text_delta : '';
        if (s.state === 'DONE' && step.text) {
          st.geminiText = (st.geminiText || '') + step.text;
          emit({ t: 'text', text: step.text });
        }
      }
      if (s.step_type === 'tool') {
        const tool = s.tool_info || {}, input = tool.parameters || {};
        const meta = { callId: String(key), name: tool.name || s.tool_name || 'tool',
          command: clip(input.CommandLine, 1200), path: clip(input.Path || input.TargetFile || input.AbsolutePath || input.FilePath, 600) };
        if (!step.started) { step.started = true; emit({ t: 'tool', name: meta.name, detail: clip(meta.command || meta.path, 300) }); }
        if (s.state === 'DONE' || s.state === 'ERROR') {
          const error = tool.error ? tool.error.message || tool.error.type || 'Tool failed' : s.state === 'ERROR' ? 'Tool failed' : '';
          const output = typeof tool.output === 'string' ? tool.output : tool.output ? JSON.stringify(tool.output) : error || '';
          if (error) emit({ t: 'tool-error', ...meta, detail: clip(error, 300) });
          emit({ t: 'tool-result', ...meta, isError: !!error, ...toolOutput(output) });
          if (!error && /^(write_file|write_to_file|replace_file_content|multi_replace_file_content)$/.test(meta.name) && meta.path) emit({ t: 'file', path: meta.path, kind: 'edit' });
        }
      }
      if (s.state === 'DONE' || s.state === 'ERROR') { step.done = true; if (s.usage) step.usage = s.usage; }
      return;
    }
    if (o.event !== 'result' || !o.result) return;
    const r = o.result;
    let u = r.usage || {};
    // Native result counters include previous turns on resume. Only sum this
    // invocation's completed steps there, never charge old history twice.
    if (st.resumed) {
      u = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
      for (const s of st.geminiSteps?.values() || []) if (s.usage) for (const k of Object.keys(u)) u[k] += Number(s.usage[k]) || 0;
    }
    const cached = Number(u.cache_read_tokens) || 0;
    st.usage = { input: Number(u.input_tokens) || 0, cached, output: Number(u.output_tokens) || 0, cost: 0 };
    if (r.status !== 'SUCCESS') st.error = r.error || `Antigravity ended the run: ${r.status || 'unknown status'}`;
    else st.result = typeof r.response === 'string' && r.response ? r.response : st.geminiText || null;
    // Partial step text never populates lastText: an absent terminal result is
    // a failed protocol, even when the child exits zero.
  },
  collect(job, st, emit) {
    // Native images live in the current conversation's vendor artifact folder.
    // Import only bounded, real image files from there; no shell/system grant
    // is needed just to deliver an image into the approved working folder.
    if (!['edit', 'full'].includes(job.access) || !/^[a-f0-9-]{36}$/i.test(st.geminiConversation || '')) return 0;
    const root = path.join(HOME, '.gemini/antigravity-cli/brain');
    const base = path.join(root, st.geminiConversation);
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let text = st.result || '';
    try { text = decodeURI(text); } catch {}
    const sources = [...new Set(text.match(new RegExp(escaped + '/[A-Za-z0-9_.-]+\\.(?:png|jpe?g|webp)\\b', 'gi')) || [])];
    if (sources.length > 8) throw new Error('Too many generated images to import in one result.');
    const saved = [];
    for (const source of sources) {
      if (fs.realpathSync(base) !== path.join(fs.realpathSync(root), st.geminiConversation)) throw new Error('The native image folder is an unexpected symbolic link.');
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20 * 1024 * 1024 || path.dirname(fs.realpathSync(source)) !== fs.realpathSync(base)) throw new Error('The generated image is not a supported local artifact.');
      // Pin the inspected file and bound the read even if another process
      // replaces or grows the native artifact between inspection and copying.
      const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let data;
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error('The generated image changed before import.');
        const bounded = Buffer.alloc(opened.size + 1);
        let bytes = 0, count;
        while (bytes < bounded.length && (count = fs.readSync(fd, bounded, bytes, bounded.length - bytes, null))) bytes += count;
        if (bytes !== opened.size || fs.fstatSync(fd).size !== opened.size) throw new Error('The generated image changed during import.');
        data = bounded.subarray(0, bytes);
      } finally { fs.closeSync(fd); }
      const image = data[0] === 255 && data[1] === 216 || data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP';
      if (!image || data.length > 20 * 1024 * 1024) throw new Error('The generated file did not contain a supported image.');
      const name = require('./files').uniqueName(job.cwd, 'gemini-' + path.basename(source));
      fs.writeFileSync(path.join(job.cwd, name), data, { flag: 'wx', mode: 0o600 });
      emit({ t: 'file', path: name, kind: 'create' }); saved.push(name);
      text = text.replaceAll('file://' + source, name).replaceAll(source, name);
    }
    if (saved.length) st.result = text + '\n\nSwitchboard saved generated image' + (saved.length > 1 ? 's' : '') + ': ' + saved.join(', ');
    return saved.length;
  },
};

// ------------------------------------------------------------------ Muse ---
// Meta's Muse Code, the `muse` command. It is a separate install, sign-in and
// plan from the Muse app (which has no command line). Written from Meta's
// documentation for `muse exec --json`; the event reader is deliberately
// tolerant because that stream is still changing between releases.
const muse = {
  id: 'muse',
  async detect(cfg) {
    const bin = which('muse');
    if (!bin) return { installed: false, hint: 'Install Muse Code (dev.meta.ai/docs/muse-code), then run muse and choose browser sign-in.', models: {} };
    const cfgHome = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
    const authed = fs.existsSync(path.join(cfgHome, 'muse', 'auth.json')) || !!process.env.META_API_KEY;
    const m = cfg.muse && cfg.muse.model;
    return {
      installed: true, bin, authed,
      hint: authed ? '' : 'Run muse in Terminal and choose browser sign-in (or /login in an existing Muse session).',
      models: m ? { fast: m, balanced: m, deep: m, frontier: m } : {},     // empty: Muse Code's own default model
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    };
  },
  command(job, info) {
    const args = ['exec', '--json', '--workspace', job.cwd, '--reasoning-effort', job.effort];
    if (job.model) args.push('--model', job.model);
    if (job.resume) args.push('--session-id', job.resume);
    // No one can answer an approval prompt here. Below Full auto the sandbox
    // stays on and contains what runs; Full auto turns both off.
    args.push(job.access === 'full' ? '--yolo' : '--disable-approval');
    const prompt = job.system ? `${job.system}\n\n---\n\n${job.prompt}` : job.prompt;
    return { cmd: info.bin, args, promptFileFlag: '--prompt-file', prompt };
  },
  parse(o, st, emit) {
    const p = o.payload && typeof o.payload === 'object' ? o.payload : o;
    const type = String(o.payload_type || o.type || p.kind || o.kind || '');
    const flush = () => { const t = (st.buf || '').trim(); st.buf = ''; if (t) emit({ t: 'text', text: t }); };
    const sid = p.session_id || o.session_id;
    if (sid && !st.session) { st.session = sid; emit({ t: 'session', id: sid }); }
    if (/output\.delta/.test(type)) {
      const text = typeof p.text === 'string' ? p.text : typeof p.delta === 'string' ? p.delta : '';
      st.buf = (st.buf || '') + text;
      st.lastText = (st.lastText || '') + text;
      if (st.buf.length > 500 && /\n\s*\n\s*$/.test(st.buf)) flush();
      return;
    }
    if (/^tool\./.test(type)) {
      flush();
      const f = p.correlation_facts || {};
      const name = f.tool_name || p.tool_name || p.name || 'tool';
      emit({ t: 'tool', name: String(name), detail: clip(f.outcome || p.outcome || '', 300) });
      if (/fail|error|denied|blocked/i.test(String(f.outcome || p.outcome || ''))) emit({ t: 'tool-error', detail: clip(p.text || f.outcome || '', 300) });
      return;
    }
    if (/usage/.test(type)) {
      const u = { input: 0, cached: 0, output: 0, cost: 0 };
      const walk = (v, key) => {
        if (typeof v === 'number') { if (/cach/i.test(key)) u.cached += v; else if (/input|prompt/i.test(key)) u.input += v; else if (/output|completion/i.test(key)) u.output += v; }
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
      };
      walk(p.models ?? p, '');
      st.usage = u;
      return;
    }
    if (/terminal/.test(type)) {
      flush();
      const state = String(p.terminal || type.split('.').pop() || 'completed');
      if (state !== 'completed' && state !== 'terminal' && state !== 'run_terminal') st.error = clip(p.reason || `Muse ended the run: ${state}`, 600);
      else st.result = (typeof p.text === 'string' && p.text.trim()) || (st.lastText || '').trim() || null;
    }
  },
};

// ----------------------------------------------------------------- Local ---
// Ollama, over its own HTTP API on this machine. No CLI, no tools, no web: the
// prompt goes in and text comes out, so it is only handed easy, tool-free tasks.
const local = {
  id: 'local',
  async detect(cfg) {
    const host = (cfg.local && cfg.local.host) || 'http://127.0.0.1:11434';
    const bin = which('ollama');
    let tags = null;
    try {
      const r = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) tags = (await r.json()).models || [];
    } catch {}
    if (!tags) {
      return bin || fs.existsSync('/Applications/Ollama.app')
        ? { installed: true, authed: false, hint: 'Start Ollama: open -a Ollama', models: {}, efforts: ['low'] }
        : { installed: false, hint: 'Install Ollama from ollama.com, then pull a model' };
    }
    const chat = tags.filter((m) => m.name && !/embed|bge-|minilm/i.test(m.name));
    // Leave room for macOS and the agents themselves: a model may use about half the memory.
    const budget = os.totalmem() * 0.55;
    const fits = chat.filter((m) => (m.size || 0) <= budget).sort((a, b) => (b.size || 0) - (a.size || 0));
    const wanted = cfg.local && cfg.local.model;
    const model = wanted ? chat.find((m) => m.name === wanted || m.name === `${wanted}:latest`) || null : fits[0] || null;
    return {
      installed: true, bin, host,
      authed: !!model,
      hint: model ? '' : wanted ? `The selected model (${wanted}) is not pulled on this computer. Pull it in Ollama or choose another model in Settings.` : chat.length ? 'The pulled models are too large for this computer. Pull a smaller one.' : 'Pull a model first, for example: ollama pull <model>',
      models: model ? { fast: model.name, balanced: model.name } : {},
      available: chat.map((m) => ({ name: m.name, gb: Math.round((m.size || 0) / 1e8) / 10 })),
      efforts: ['low'],
    };
  },
  // Runs in-process instead of spawning a CLI. Same contract as runner.runJob.
  run(job, info, emit) {
    const ctl = new AbortController();
    let cancelled = false;
    const done = (async () => {
      const usage = { input: 0, cached: 0, output: 0, cost: 0 };
      const messages = [];
      if (job.system) messages.push({ role: 'system', content: job.system });
      messages.push({ role: 'user', content: job.prompt });
      const body = { model: job.model, messages, stream: true, think: false, keep_alive: '10m', options: { num_ctx: 16384 } };
      try {
        let res = await fetch(`${info.host}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
        if (res.status === 400) {      // models without a thinking switch reject the field
          delete body.think;
          res = await fetch(`${info.host}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
        }
        if (!res.ok) {
          const msg = await res.text().catch(() => '');
          let err = msg; try { err = JSON.parse(msg).error || msg; } catch {}
          return { ok: false, error: `Ollama: ${clip(err || res.statusText, 400)}`, errorKind: /not found|pull/i.test(err) ? 'model' : 'other', usage };
        }
        let text = '';
        let thinking = '';
        let buf = '';
        let lastBeat = 0;
        const dec = new TextDecoder();
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            let o; try { o = JSON.parse(line); } catch { continue; }
            if (o.error) return { ok: false, error: `Ollama: ${clip(o.error, 400)}`, errorKind: 'other', usage };
            if (o.message) { text += o.message.content || ''; thinking += o.message.thinking || ''; }
            if (o.done) { usage.input = o.prompt_eval_count || 0; usage.output = o.eval_count || 0; }
            if (Date.now() - lastBeat > 4000 && text) { lastBeat = Date.now(); emit({ t: 'note', text: `Writing… ${text.length} characters so far`, ts: Date.now() }); }
          }
        }
        text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (thinking.trim()) emit({ t: 'thinking', text: clip(thinking.trim(), 20000), ts: Date.now() });
        if (!text) return { ok: false, error: 'The local model returned nothing', errorKind: 'other', usage };
        emit({ t: 'text', text: clip(text, 20000), ts: Date.now() });
        return { ok: true, text, usage };
      } catch (e) {
        if (cancelled) return { ok: false, cancelled: true, error: 'Stopped', usage };
        const down = /fetch failed|ECONNREFUSED/i.test(String(e && e.message));
        return { ok: false, error: down ? 'Ollama is not running on this computer' : `Ollama: ${e.message}`, errorKind: down ? 'auth' : 'other', usage };
      }
    })();
    return { done, cancel() { cancelled = true; ctl.abort(); } };
  },
};

const ADAPTERS = { claude, codex, grok, gemini, muse, local };
// Scripted stand-ins for the subscriptions, for the offline tests.
if (process.env.SWITCHBOARD_FAKE === '1') require('../test/fake').install(ADAPTERS);

// What this machine can run right now: { claude: {installed, authed, models…}, … }
async function detectAll(cfg) {
  const found = {};
  await Promise.all(Object.values(ADAPTERS).map(async (a) => {
    try { found[a.id] = await a.detect(cfg); }
    catch (e) { found[a.id] = { installed: false, hint: String(e.message || e) }; }
    found[a.id].label = LABELS[a.id];
  }));
  const out = {};
  for (const id of Object.keys(LABELS)) out[id] = found[id];   // always in the same order
  return out;
}

module.exports = { ADAPTERS, LABELS, TIERS, EFFORTS, CAN, ORDER, can, detectAll, childEnv, pickTier, clampEffort, supportedEfforts, claudeAdvisorModels, clip, which };
