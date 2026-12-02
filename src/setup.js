'use strict';
// Guided local setup. Provider credentials stay with the vendors' own CLIs.
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline/promises');
const config = require('./config');
const providers = require('./providers');

const SOURCE = path.resolve(__dirname, '..');
const APP = path.join(os.homedir(), '.local/share/switchboard/app');
const COMMAND = path.join(os.homedir(), '.local/bin/switchboard');
const TOOLS = [
  { id: 'claude', name: 'Claude Code', url: 'https://claude.ai/install.sh', shell: '/bin/bash', login: ['auth', 'login', '--claudeai'] },
  { id: 'codex', name: 'ChatGPT / Codex', url: 'https://chatgpt.com/codex/install.sh', shell: '/bin/sh', login: ['login'] },
  { id: 'grok', name: 'Grok Build', url: 'https://x.ai/cli/install.sh', shell: '/bin/bash', login: ['login', '--oauth'] },
  { id: 'gemini', command: 'agy', name: 'Gemini / Antigravity', url: 'https://antigravity.google/download', manual: true, login: ['--settings', '{"modelProvider":"","useG1Credits":false}'] },
  { id: 'muse', name: 'Muse Code (optional)', url: 'https://dev.meta.ai/install.sh', shell: '/bin/bash', login: [] },
  { id: 'local', name: 'Ollama local models (optional)' },
];
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const cleanText = (s, max) => !!s && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: os.homedir(), stdio: 'inherit', env: providers.childEnv({ SWITCHBOARD_HOME: path.resolve(config.HOME), PATH: path.dirname(process.execPath) + ':' + providers.childEnv().PATH }), ...options });
    child.once('error', () => reject(new Error('Could not start ' + path.basename(cmd) + '.')));
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(path.basename(cmd) + (signal ? ' was stopped.' : ' did not finish successfully.'))));
  });
}
async function ask(label, fallback = '') {
  // Release the terminal between prompts so a provider's login owns its input.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  rl.once('SIGINT', () => controller.abort());
  rl.once('close', () => controller.abort());
  try { return (await rl.question(label + (fallback !== '' ? ` [${fallback}]` : '') + ': ', { signal: controller.signal })).trim() || String(fallback); }
  catch (e) { if (e.name === 'AbortError') throw new Error('Setup cancelled. Any completed app/provider installations remain; unsaved settings were not replaced.'); throw e; }
  finally { rl.close(); }
}
async function yes(label, fallback = false) {
  for (;;) {
    const value = (await ask(label + ' (yes/no)', fallback ? 'yes' : 'no')).toLowerCase();
    if (['y', 'yes'].includes(value)) return true;
    if (['n', 'no'].includes(value)) return false;
    console.log('Enter yes or no.');
  }
}
async function text(label, fallback, validate) {
  for (;;) {
    const value = await ask(label, fallback);
    if (validate(value)) return value;
    console.log('That value is not valid. Please try again.');
  }
}
async function choose(label, values, fallback) {
  console.log('\n' + label);
  values.forEach(([value, name], i) => console.log(`  ${i + 1}. ${name}`));
  const current = Math.max(0, values.findIndex(([value]) => value === fallback));
  for (;;) {
    const answer = await ask('Choose a number', String(current + 1));
    if (/^\d+$/.test(answer) && values[Number(answer) - 1]) return values[Number(answer) - 1][0];
    console.log('Choose one of the listed numbers.');
  }
}
async function assertStopped(cfg) {
  if (config.readHubRuntime()) throw new Error('Switchboard is already running. Use its Settings for changes, or stop the hub before running setup. No installation or settings were replaced.');
  for (const mode of ['hub', 'node']) {
    const r = spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/com.switchboard.${mode}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
    if (r.status === 0) throw new Error(`The Switchboard ${mode} login service is loaded. Stop it before running setup so its files are not replaced while it runs. Use Settings to change a running hub.`);
    if (!/could not find (?:specified )?service|no such process/i.test(r.stderr || '')) throw new Error('Could not confirm that Switchboard login services are stopped. Check launchd before running setup. No application files were replaced.');
  }
  // Older hubs did not register their process. An occupied saved port must
  // not be treated as permission to replace that installation's settings.
  if (cfg && fs.existsSync(path.join(config.HOME, 'config.json')) && !await portAvailable(cfg.port, cfg.lan)) throw new Error('The saved dashboard port is occupied. Stop the existing hub or resolve that port before setup; existing settings were preserved.');
}
function commandOwned(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
      return target === path.join(SOURCE, 'bin/switchboard.js') || target === path.join(APP, 'bin/switchboard.js');
    }
    return stat.isFile() && fs.readFileSync(file, 'utf8').startsWith('#!/bin/sh\n# Switchboard managed launcher\n');
  } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
}
function installFiles({ source = SOURCE, destination = APP, command = COMMAND, node = process.execPath } = {}) {
  if (!commandOwned(command)) throw new Error('The switchboard command already belongs to another installation. Nothing was replaced. Rename that command or use its existing setup command.');
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(command), { recursive: true });
  const lock = path.join(path.dirname(destination), '.app-installing');
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') throw new Error('Another app installation is running, or an interrupted one left ' + lock + '. After confirming no installer is running, remove that empty folder and retry.'); throw e; }
  try {
  // Copy only application files, never .git, state, keys, logs or local settings.
  const entries = ['package.json', 'LICENSE', 'README.md', 'bin', 'src', 'web', 'docs/INSTALL.md'];
  const stage = fs.mkdtempSync(path.join(path.dirname(destination), '.app-stage-'));
  const previous = destination + '.previous-' + process.pid;
  const commandTmp = command + '.' + process.pid + '.tmp';
  let moved = false, installed = false;
  try {
    for (const entry of entries) {
      fs.mkdirSync(path.dirname(path.join(stage, entry)), { recursive: true });
      fs.cpSync(path.join(source, entry), path.join(stage, entry), { recursive: true, dereference: false, filter: (p) => {
      if (fs.lstatSync(p).isSymbolicLink()) throw new Error('The application contains a symbolic link. Use an unmodified release archive.');
      return true;
      } });
    }
    fs.writeFileSync(commandTmp, `#!/bin/sh\n# Switchboard managed launcher\nPATH=${quote(path.dirname(node))}:"$PATH"\nexport PATH\nexec ${quote(node)} ${quote(path.join(destination, 'bin/switchboard.js'))} "$@"\n`, { mode: 0o755, flag: 'wx' });
    if (fs.existsSync(destination)) {
      let recognized = false;
      try { recognized = !fs.lstatSync(destination).isSymbolicLink() && JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8')).name === 'switchboard' && fs.existsSync(path.join(destination, 'bin/switchboard.js')); } catch {}
      if (!recognized || fs.existsSync(previous)) throw new Error('The installation folder is not a recognized Switchboard app. Nothing was replaced.');
      fs.renameSync(destination, previous); moved = true;
    }
    fs.renameSync(stage, destination); installed = true;
    fs.renameSync(commandTmp, command);
  } catch (e) {
    if (moved) { if (installed) fs.rmSync(destination, { recursive: true }); fs.renameSync(previous, destination); }
    throw e;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(commandTmp, { force: true });
  }
  // Keep the prior copy: it may include files the user added. Removing it must
  // be a deliberate cleanup after they have reviewed the new installation.
  if (moved) console.log('Previous application copy preserved at ' + previous + '.');
  return path.join(destination, 'bin/switchboard.js');
  } finally { fs.rmdirSync(lock); }
}
async function inspect(id, cfg) {
  try { return await providers.ADAPTERS[id].detect(cfg); }
  catch { return { installed: false, authed: false, hint: 'Could not check this tool. Open its official setup instructions and try again.' }; }
}
async function installTool(tool) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-provider-'));
  fs.chmodSync(dir, 0o700);
  try {
    const response = await fetch(tool.url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok || !response.url.startsWith('https://')) throw new Error('The official installer could not be downloaded over HTTPS.');
    const body = await response.text();
    if (!body.trim() || Buffer.byteLength(body) > 2 * 1024 * 1024 || /^\s*(<!doctype|<html)/i.test(body)) throw new Error('The download was not the expected installer script.');
    const file = path.join(dir, 'install.sh');
    fs.writeFileSync(file, body, { mode: 0o600 });
    await run(tool.shell, [file]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function statusLine(tool, status) {
  if (!status.installed) return tool.name + ': not installed or unavailable';
  return tool.name + (status.authed ? ': CLI sign-in/setup detected; model access has not been tested' : ': installed; sign-in/setup still needed');
}
async function setupTool(tool, cfg) {
  console.log('\n--- ' + tool.name + ' ---');
  if (tool.id === 'local') {
    console.log('Ollama is optional and needs macOS 14 or newer. It handles easy worker steps; Claude, ChatGPT, Grok or Gemini is still needed as Project Manager.');
    console.log('Download: https://ollama.com/download/mac\nInstall/open Ollama yourself, then choose and download a model in Ollama. Model downloads can be large.');
    if (await yes('Open the official Ollama download page?')) await run('/usr/bin/open', ['https://ollama.com/download/mac']);
    await ask('Press Return after setup, or leave this for later');
    const current = await inspect(tool.id, cfg); console.log(statusLine(tool, current)); return current;
  }
  let current = await inspect(tool.id, cfg);
  console.log(statusLine(tool, current));
  if (!current.installed && tool.manual) {
    console.log('Install Antigravity CLI 1.5.9 or newer from ' + tool.url + '. Choose the CLI download; the desktop app alone is not enough.');
    if (await yes('Open the official Antigravity download page?')) await run('/usr/bin/open', [tool.url]);
    await ask('Press Return after installing the CLI, or leave this for later');
    current = await inspect(tool.id, cfg);
  } else if (!current.installed) {
    console.log('Official installer: ' + tool.url + '\nThis runs the vendor’s installer, which may update that tool and its shell configuration.');
    if (await yes('Download and run this installer now?')) {
      await assertStopped(cfg);
      try { await installTool(tool); }
      catch (e) { console.log(e.message + ' You can finish this provider later with switchboard setup.'); }
      current = await inspect(tool.id, cfg);
    }
  }
  if (current.installed) {
    if (tool.id === 'muse') console.log('Muse Code has its own plan/onboarding. In its setup, review Contributor mode and choose subscription/browser sign-in. Exit Muse after signing in to return here.');
    console.log('Use the provider’s browser sign-in with your own subscription. Switchboard does not collect passwords or model API keys.');
    if (await yes(current.authed ? 'Open sign-in again to choose a different account?' : 'Open the provider’s sign-in now?')) {
      await assertStopped(cfg);
      try { await run(current.bin || providers.which(tool.command || tool.id), tool.login, tool.id === 'gemini' ? { env: providers.childEnv(undefined, ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'AGY_ADC_AUTH']) } : {}); }
      catch (e) { console.log(e.message + ' Sign-in can be completed later.'); }
      current = await inspect(tool.id, cfg);
    }
  }
  console.log(statusLine(tool, current));
  if (!current.authed) console.log('Finish later: ' + (tool.command || tool.id) + ' ' + (tool.login.length ? tool.login.join(' ') : '(choose browser sign-in; /login in an existing session)'));
  return current;
}
async function portAvailable(port, lan) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
async function runSetup({ install = false } = {}) {
  if (process.platform !== 'darwin') throw new Error('This guided installer supports macOS. Other platforms are not packaged yet.');
  if (process.getuid() === 0) throw new Error('Install Switchboard as your normal macOS user, without sudo.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Setup needs an interactive Terminal. Double-click Install Switchboard.command or run switchboard setup in Terminal.');
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Switchboard needs Node 20 or newer. Run Install Switchboard.command to set up a supported runtime.');
  await assertStopped();
  const existing = fs.existsSync(path.join(config.HOME, 'config.json'));
  const cfg = config.load({ persist: false });
  await assertStopped(cfg);
  if (cfg.hubUrl || cfg.hubToken) throw new Error('This state folder is configured as a worker computer. Use switchboard join/service for that computer; this wizard configures a standalone hub. Existing settings were preserved.');
  console.log('\nSwitchboard setup\n\nThis creates a local hub for your own projects and provider accounts.\nYou can skip provider steps and return later. No model prompt is sent during setup.\nYour projects/settings live in ' + path.resolve(config.HOME) + '.');
  let cli = path.join(SOURCE, 'bin/switchboard.js');
  if (install) {
    const insideApp = (file) => { const relative = path.relative(APP, path.resolve(file)); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
    const workspace = cfg.workspaceRoot.startsWith('~/') ? path.join(os.homedir(), cfg.workspaceRoot.slice(2)) : cfg.workspaceRoot;
    if (insideApp(config.HOME) || insideApp(workspace)) throw new Error('The settings or workspace folder is inside the application folder. Move your data outside that folder before replacing the application; existing files were preserved.');
    console.log('\nApplication: ' + APP + '\nCommand: ' + COMMAND + '\nNode: ' + process.execPath);
    if (!await yes('Install this copy of Switchboard for your user account?', true)) return console.log('Cancelled. Existing application and settings were not replaced.');
    await assertStopped(cfg); cli = installFiles();
    console.log('Application installed. You can move or remove the downloaded installer folder.');
  }
  console.log('\n1. Choose your providers\nChoose only accounts you already have. Provider plans and usage limits belong to each vendor.');
  console.log('Checking installed tools and saved sign-ins…');
  const known = await providers.detectAll(cfg);
  TOOLS.forEach((tool, i) => console.log(`  ${i + 1}. ${statusLine(tool, known[tool.id] || {})}`));
  let selected;
  const defaults = TOOLS.map((t, i) => (existing || known[t.id]?.installed) && !cfg.disabledProviders.includes(t.id) && (t.id !== 'muse' || cfg.muse.enabled) ? i + 1 : null).filter(Boolean).join(',') || 'later';
  for (;;) {
    const answer = (await ask('Numbers separated by commas, or later', defaults)).toLowerCase();
    if (answer === 'later') { selected = []; break; }
    const values = answer.split(',').map((s) => s.trim());
    if (values.every((s) => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= TOOLS.length)) { selected = [...new Set(values.map((s) => TOOLS[Number(s) - 1].id))]; break; }
    console.log('For example: 1,2 for Claude and ChatGPT, or later.');
  }
  const keyEnv = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'META_API_KEY'].filter((k) => !!process.env[k]);
  if (keyEnv.length) console.log('Existing API credential environment variables detected: ' + keyEnv.join(', ') + '. Review the vendor’s selected sign-in/billing mode; detected CLI access does not prove subscription billing. Their values are not displayed or saved by setup.');
  const checks = {};
  for (const tool of TOOLS.filter((t) => selected.includes(t.id))) checks[tool.id] = await setupTool(tool, cfg);
  console.log('\n2. Set your defaults');
  const machineName = await text('Name for this computer', cfg.machineName, (s) => cleanText(s, 120));
  const workspaceRoot = await text('Folder for new projects', cfg.workspaceRoot, (s) => cleanText(s, 4096) && (path.isAbsolute(s) || s.startsWith('~/')));
  const quality = await choose('Default quality', [['economy', 'Economy — use smaller models where possible'], ['balanced', 'Balanced — match the model to the task'], ['max', 'Max quality — use larger models']], cfg.quality);
  const leadChoices = [['auto', 'Auto — choose from available subscriptions'], ...TOOLS.filter((t) => ['claude', 'codex', 'grok', 'gemini'].includes(t.id) && selected.includes(t.id)).map((t) => [t.id, t.name])];
  const leadProvider = await choose('Project Manager', leadChoices, selected.includes(cfg.lead.provider) ? cfg.lead.provider : 'auto');
  const access = await choose('Default permissions', [['read', 'Read only — ask before writing'], ['edit', 'Edit files — allow project edits; command access depends on the provider']], cfg.access);
  const parallelChoice = await text('Agents at once (1–12 or unlimited)', cfg.maxParallel === null ? 'unlimited' : cfg.maxParallel, (s) => /^unlimited$/i.test(s) || /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 12);
  const maxParallel = /^unlimited$/i.test(parallelChoice) ? null : Number(parallelChoice);
  const lan = await yes('Allow other devices on your network? The private access link lets them control your agents', cfg.lan);
  let port;
  for (;;) {
    port = Number(await text('Dashboard port (1–65535)', cfg.port || 7717, (s) => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 65535));
    if (await portAvailable(port, lan)) break;
    console.log('That port is unavailable. Choose another port.');
  }
  const loginPlist = path.join(os.homedir(), 'Library/LaunchAgents/com.switchboard.hub.plist');
  const hasLoginPlist = fs.existsSync(loginPlist);
  if (hasLoginPlist) console.log('An existing start-at-login file is saved. Choosing no below keeps it unchanged; use switchboard service uninstall hub to remove it deliberately.');
  const startAtLogin = await yes(hasLoginPlist ? 'Start/update that saved login service now?' : 'Start Switchboard automatically when you log in to this computer?', hasLoginPlist);
  const patch = { machineName, workspaceRoot, quality, access, maxParallel, port, lan, lead: { provider: leadProvider, model: cfg.lead.provider === leadProvider ? cfg.lead.model : '', effort: cfg.lead.provider === leadProvider ? cfg.lead.effort || '' : '' }, disabledProviders: TOOLS.filter((t) => !selected.includes(t.id)).map((t) => t.id), muse: { ...cfg.muse, enabled: selected.includes('muse') } };
  console.log('\n3. Review\n  Computer: ' + machineName + '\n  Project folder: ' + workspaceRoot + '\n  Providers: ' + (selected.join(', ') || 'none — finish setup later') + '\n  Project Manager: ' + leadProvider + '\n  Quality / access: ' + quality + ' / ' + access + '\n  Agents at once: ' + (maxParallel === null ? 'Unlimited' : maxParallel) + '\n  Dashboard: http://localhost:' + port + '\n  Network sharing: ' + (lan ? 'on' : 'off') + '\n  Start at login: ' + (startAtLogin ? 'install/start service' : hasLoginPlist ? 'existing saved service kept unchanged; not started here' : 'off'));
  if (!await yes('Save these settings?', true)) return console.log('Settings were not saved. Any app/provider installations already completed remain installed.');
  await assertStopped(cfg);
  // Port/sharing are deliberately not dashboard-editable. Full stopped-hub
  // saving uses the same validator, backup, ownership and stale-write checks.
  Object.assign(cfg, config.save({ ...cfg, ...patch }, cfg));
  console.log('\nSettings saved. Existing projects, service keys and connections are preserved.');
  if (!selected.some((id) => ['claude', 'codex', 'grok', 'gemini'].includes(id) && checks[id]?.authed)) console.log('A Project Manager subscription still needs setup. Use switchboard setup again before asking it to run work.');
  const terminalCommand = fs.existsSync(COMMAND) ? COMMAND : process.execPath + ' ' + cli;
  console.log('Return to setup: ' + terminalCommand + ' setup');
  if (startAtLogin) {
    try { await run(process.execPath, [cli, 'service', 'install', 'hub']); }
    catch (e) { throw new Error(e.message + '\nSettings are saved. Retry: ' + terminalCommand + ' service install hub'); }
    if (await yes('Open the dashboard now?', true)) await run('/usr/bin/open', ['http://localhost:' + port]);
  } else if (await yes('Start the dashboard now? Keep this Terminal open while it runs', true)) {
    await run(process.execPath, [cli, 'hub', '--open']);
  } else console.log('Start later: ' + terminalCommand + ' hub --open');
}

module.exports = { runSetup, installFiles, commandOwned, statusLine, portAvailable, TOOLS };
