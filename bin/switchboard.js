#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const config = require('../src/config');

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv.shift() : 'hub';
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

const HELP = `
  Switchboard: one lead agent, all your AI subscriptions.

  switchboard setup [--install]                   Guided setup (--install also adds the command)
  switchboard hub [--lan] [--port 7717] [--open]   Run the hub and dashboard on this computer
  switchboard join <link>                          Make this computer a node of a hub (paste the hub's link)
  switchboard node                                 Reconnect to the hub joined earlier
  switchboard link [--new]                         Print the link other computers use to join and view (--new replaces it)
  switchboard config restore                      Restore the last good settings backup while the hub is stopped
  switchboard doctor                               Check which subscriptions are installed and signed in
  switchboard service install <hub|node>           Start automatically at login and keep running
  switchboard service uninstall <hub|node>
  switchboard restart [hub|node] [--confirm]       Review impact and restart (--confirm permits interrupted work)
  switchboard restart hub --force                 Recovery only: restart without inspecting work
  switchboard version
`;

// Only a refused connection means the hub is offline. A timeout, old hub, or
// another process on this port must not cause a competing config-file write.
async function runningHub(cfg, expected = false) {
  const base = `http://127.0.0.1:${cfg.port}`;
  let res;
  try { res = await fetch(`${base}/api/runtime`, { signal: AbortSignal.timeout(2500) }); }
  catch (e) {
    if (e.cause && e.cause.code === 'ECONNREFUSED' && !expected) return null;
    throw new Error('Could not confirm whether the hub is running. Stop it before changing its saved configuration.');
  }
  const identity = await res.json().catch(() => null);
  if (!res.ok || !identity || identity.kind !== 'switchboard-hub' || identity.home !== path.resolve(config.HOME)) {
    throw new Error('A different or older hub is using this port. Stop it before changing this configuration, or use that hub\'s dashboard.');
  }
  return async (method, endpoint, body) => {
    const response = await fetch(base + endpoint, {
      method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `The hub answered ${response.status}`);
    return data;
  };
}

// launchctl's diagnostic output may contain environment values. Inspect it in
// memory, never print it or include it in an error from the guided installer.
function serviceStatus(target) {
  let out;
  try { out = execFileSync('/bin/launchctl', ['print', target], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }); }
  catch (e) {
    if (/could not find (?:specified )?service|no such process/i.test(String(e.stderr || ''))) return null;
    throw new Error('Could not inspect the login service. Check launchd before trying again.');
  }
  return { pid: Number((/^\s*pid = (\d+)\s*$/m.exec(out) || [])[1]) || null };
}

async function waitForService(mode, target) {
  const until = Date.now() + 30000;
  let nodePid;
  while (Date.now() < until) {
    try {
      const status = serviceStatus(target);
      if (status?.pid) {
        if (mode === 'node') {
          if (nodePid === status.pid) return;
          nodePid = status.pid;
        } else {
          const record = config.readHubRuntime();
          if (record && record.pid === status.pid && await runningHub(record, true)) {
            const after = config.readHubRuntime();
            if (after?.instance === record.instance && serviceStatus(target)?.pid === record.pid) return;
          }
        }
      } else nodePid = null;
    } catch { /* registration and HTTP can briefly be unavailable during startup */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(mode === 'hub' ? 'The expected hub did not become reachable in 30 seconds.' : 'launchd did not keep a node process running long enough to verify its start.');
}

async function installService(mode, cfg) {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Switchboard needs Node 20 or newer.');
  const uid = process.getuid();
  if (uid === 0) throw new Error('Install Switchboard as your normal macOS user, without sudo.');
  if (mode === 'node' && (!cfg.hubUrl || !cfg.hubToken)) throw new Error('Join a hub before installing its node login service.');
  fs.accessSync(process.execPath, fs.constants.X_OK);
  const script = fs.realpathSync(__filename);
  const stateHome = path.resolve(config.HOME);
  fs.accessSync(stateHome, fs.constants.R_OK | fs.constants.W_OK);
  const label = `com.switchboard.${mode}`;
  const target = `gui/${uid}/${label}`;
  const agents = path.join(os.homedir(), 'Library/LaunchAgents');
  const plist = path.join(agents, `${label}.plist`);
  const lock = path.join(agents, 'com.switchboard.installing');
  const suffix = `${process.pid}-${require('crypto').randomBytes(6).toString('hex')}`;
  const staged = `${plist}.${suffix}.tmp`;
  const backup = `${plist}.${suffix}.previous`;
  const log = path.join(stateHome, `${mode}.log`);
  const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const commonPaths = [
    ...['.local/bin', '.grok/bin', '.claude/local', '.npm-global/bin', '.bun/bin'].map((p) => path.join(os.homedir(), p)),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ];
  const servicePath = [...new Set([path.dirname(process.execPath), ...commonPaths])].join(':');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${esc(process.execPath)}</string><string>${esc(script)}</string><string>${mode}</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>SWITCHBOARD_HOME</key><string>${esc(stateHome)}</string>
    <key>PATH</key><string>${esc(servicePath)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict></plist>
`;
  fs.mkdirSync(agents, { recursive: true });
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') throw new Error(`Another service installation is in progress, or an interrupted installation left ${lock}. After confirming that no installer is running, remove that empty folder and retry.`); throw e; }
  let previous = null;
  let previousMode = 0o600;
  let preserveBackup = false;
  try {
    try {
      const stat = fs.lstatSync(plist);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid) throw new Error('The existing login-service file is not owned by this user. It was not replaced.');
      previous = fs.readFileSync(plist);
      previousMode = stat.mode & 0o777;
      let saved;
      try { saved = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })); }
      catch { throw new Error('The existing login-service file could not be read. It was not replaced.'); }
      const args = saved?.ProgramArguments;
      let packageName;
      try { packageName = JSON.parse(fs.readFileSync(path.join(path.dirname(args?.[1] || ''), '..', 'package.json'), 'utf8')).name; } catch {}
      const env = saved?.EnvironmentVariables || {};
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || typeof env !== 'object' || Array.isArray(env) || (env.SWITCHBOARD_HOME !== undefined && typeof env.SWITCHBOARD_HOME !== 'string')) throw new Error('The existing login-service file has unsupported contents. It was not replaced.');
      const oldHome = path.resolve(env.SWITCHBOARD_HOME || path.join(os.homedir(), '.switchboard'));
      if (saved.Label !== label || !Array.isArray(args) || args.length !== 3 || args.some((arg) => typeof arg !== 'string') || args[2] !== mode || path.basename(args[1]) !== 'switchboard.js' || path.basename(path.dirname(args[1])) !== 'bin' || packageName !== 'switchboard' || oldHome !== stateHome) {
        throw new Error('This login-service file belongs to another application or Switchboard data folder. It was not replaced.');
      }
      const allowed = ['Label', 'ProgramArguments', 'EnvironmentVariables', 'RunAtLoad', 'KeepAlive', 'ThrottleInterval', 'StandardOutPath', 'StandardErrorPath'];
      const oldServicePath = [...new Set([path.dirname(args[0]), ...commonPaths])].join(':');
      if (Object.keys(saved).some((key) => !allowed.includes(key)) || Object.keys(env).some((key) => !['PATH', 'SWITCHBOARD_HOME'].includes(key)) || (env.PATH !== undefined && env.PATH !== oldServicePath) || saved.RunAtLoad !== true || saved.KeepAlive !== true || saved.ThrottleInterval !== 10 || saved.StandardOutPath !== log || saved.StandardErrorPath !== log) {
        throw new Error('The existing login service has custom settings. They were preserved; review them before replacing the service through guided setup.');
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const loaded = serviceStatus(target);
    if (loaded && !previous) throw new Error('A service with this name is already loaded without its expected file. It was not stopped.');
    const otherLabel = `com.switchboard.${mode === 'hub' ? 'node' : 'hub'}`;
    const other = serviceStatus(`gui/${uid}/${otherLabel}`);
    let otherFile = false;
    try { fs.lstatSync(path.join(agents, `${otherLabel}.plist`)); otherFile = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (other || otherFile) throw new Error('This computer already has the other Switchboard role installed. Stop and remove that login service before changing roles.');
    // A no-op rerun must not interrupt an already healthy service.
    if (loaded && previous?.equals(Buffer.from(xml))) {
      await waitForService(mode, target);
      console.log(`\n  Switchboard ${mode} is already installed and running.\n  Log: ${log}\n`);
      return;
    }
    if (mode === 'node' && loaded?.pid) throw new Error('The node service is running and may have jobs. Stop it deliberately before replacing its login service.');
    fs.writeFileSync(staged, xml, { mode: 0o600, flag: 'wx' });
    execFileSync('/usr/bin/plutil', ['-lint', staged], { stdio: 'ignore', timeout: 5000 });
    if (previous) fs.writeFileSync(backup, previous, { mode: 0o600, flag: 'wx' });
    // Recheck immediately before touching launchd; an earlier probe is not a
    // restart approval. The API freezes scheduling only if this revision holds.
    const record = config.readHubRuntime();
    const hub = await runningHub(record || cfg, !!record);
    let approvedPid = null;
    if (hub) {
      if (mode !== 'hub' || !loaded?.pid || !record || record.pid !== loaded.pid) throw new Error('A hub is running outside this login service. Stop it in its Terminal before installing a service.');
      const impact = await hub('GET', '/api/restart');
      if (impact.running || impact.waiting || impact.interruptedRuns?.length || typeof impact.revision !== 'string') throw new Error('Switchboard still has active work or a waiting plan. Finish or cancel it in the dashboard before replacing the login service.');
      await hub('POST', '/api/restart', { confirm: false, impactRevision: impact.revision });
      approvedPid = record.pid;
    } else if (loaded?.pid && mode === 'hub') {
      throw new Error('The existing hub service could not be inspected safely. It was not stopped; use the recovery instructions first.');
    }
    let stopped = false;
    let stopRequested = false;
    let replaced = false;
    try {
      const current = serviceStatus(target);
      if ((!loaded && current) || (current?.pid && current.pid !== approvedPid)) throw new Error('The service changed after its review. It was not stopped.');
      const unchanged = previous ? fs.readFileSync(plist).equals(previous) : !fs.existsSync(plist);
      if (!unchanged) throw new Error('The service file changed after its review. It was not replaced.');
      if (current) {
        stopRequested = true;
        execFileSync('/bin/launchctl', ['bootout', target], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000 });
        stopped = true;
      }
      fs.renameSync(staged, plist);
      replaced = true;
      execFileSync('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000 });
    } catch (error) {
      if (stopRequested && !stopped) {
        try { stopped = !serviceStatus(target); }
        catch {
          preserveBackup = !!previous;
          throw new Error(`The stop request failed and the service state is uncertain. Its existing file was preserved. Review ${log}${previous ? `; a backup is at ${backup}` : ''}.`);
        }
      }
      if (!stopped && !replaced) throw new Error(`The login service was not replaced. ${error.message}`);
      // A nonzero bootstrap can still leave a job registered. Do not kill that
      // process or claim rollback while its actual state is uncertain.
      if (replaced) preserveBackup = !!previous;
      let registered = null;
      if (replaced) {
        try { registered = serviceStatus(target); }
        catch { throw new Error(`Service installation failed and its launch state could not be inspected. The new service file remains installed. Review ${log}${previous ? `; the previous file is preserved at ${backup}` : ''}.`); }
      }
      if (registered) {
        throw new Error(`The new service was registered but its launch result is uncertain. It was left in place. Review ${log}${previous ? `; the previous file is preserved at ${backup}` : ''}.`);
      }
      try {
        if (replaced) {
          if (previous) { fs.renameSync(backup, plist); fs.chmodSync(plist, previousMode); }
          else fs.unlinkSync(plist);
        }
        if (stopped && previous) execFileSync('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000 });
      } catch {
        preserveBackup = !!previous;
        throw new Error(`Service installation failed and automatic recovery could not finish. Review ${plist} and ${log}${fs.existsSync(backup) ? `; previous settings are preserved at ${backup}` : ''}.`);
      }
      preserveBackup = false;
      throw new Error(previous
        ? 'Service installation failed. The previous login-service file was restored; any previously loaded service was asked to start again.'
        : 'Service installation failed. The new login-service file was removed.');
    }
    try { await waitForService(mode, target); }
    catch (e) {
      preserveBackup = !!previous;
      throw new Error(`${e.message} The service file remains installed; inspect ${log}${previous ? `; the previous file is preserved at ${backup}` : ''}.`);
    }
    console.log(mode === 'hub'
      ? `\n  Switchboard hub is reachable and now starts at login.\n  Data: ${stateHome}\n  Log: ${log}\n`
      : `\n  The Switchboard node login process started. This does not yet prove its connection or provider sign-ins; check the hub dashboard.\n  Log: ${log}\n`);
  } finally {
    try {
      try { fs.unlinkSync(staged); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (!preserveBackup) { try { fs.unlinkSync(backup); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    } finally { fs.rmdirSync(lock); }
  }
}

async function main() {
  if (cmd === 'help' || flag('help')) return console.log(HELP);
  if (cmd === 'version' || flag('version')) return console.log(config.VERSION);
  if (cmd === 'setup') return await require('../src/setup').runSetup({ install: flag('install') });
  if (cmd === 'service' && (process.platform !== 'darwin' || typeof process.getuid !== 'function')) throw new Error('Login services are supported on macOS. Run switchboard hub directly on this system.');
  if (cmd === 'service' && (!['install', 'uninstall'].includes(argv[0]) || !['hub', 'node'].includes(argv[1]))) throw new Error('Use switchboard service install <hub|node> or switchboard service uninstall <hub|node>.');
  // Recovery commands must still work when settings or runtime metadata are damaged.
  if (cmd === 'restart') {
    const mode = ['hub', 'node'].includes(argv[0]) ? argv[0] : 'hub';
    if (mode === 'hub' && !flag('force')) {
      let hub;
      try {
        const record = config.readHubRuntime();
        hub = await runningHub(record || config.load({ persist: false }), !!record);
      } catch (e) {
        throw new Error(`${e.message}\nIf the hub is damaged or unresponsive, switchboard restart hub --force restarts it without checking work. Running work and waiting plans may be interrupted.`);
      }
      if (hub) {
        let impact;
        try { impact = await hub('GET', '/api/restart'); }
        catch (e) { throw new Error(`${e.message}\nCould not review restart impact. Use the dashboard, or switchboard restart hub --force for recovery only.`); }
        console.log(`\n  Restart impact: ${impact.running} running agent(s), ${impact.waiting} waiting plan(s).`);
        for (const run of impact.interruptedRuns) console.log(`  - ${run.title} (${run.status}) will be interrupted`);
        console.log(`  ${impact.handoffs} app hand-off(s) will remain available.`);
        if ((impact.running || impact.interruptedRuns.length) && !flag('confirm')) throw new Error('Work is still active. Run switchboard restart hub --confirm only when you want to interrupt the work listed above.');
        await hub('POST', '/api/restart', { confirm: true, impactRevision: impact.revision });
        console.log('\n  Restart requested. The dashboard will reconnect when the hub is ready.\n');
        return;
      }
    }
    try { execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/com.switchboard.${mode}`], { stdio: 'inherit' }); console.log(`\n  Restarted the Switchboard ${mode}.\n`); }
    catch { console.error(`\n  The ${mode} is not installed as a login service. Stop it where it is running and start it again, or run: switchboard service install ${mode}\n`); process.exit(1); }
    return;
  }

  if (cmd === 'service' && argv[0] === 'uninstall' && ['hub', 'node'].includes(argv[1])) {
    const label = `com.switchboard.${argv[1]}`;
    try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' }); } catch {}
    fs.rmSync(path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`), { force: true });
    console.log(`\n  Removed ${label}.\n`);
    return;
  }
  const runtime = config.readHubRuntime();
  const liveHub = runtime ? await runningHub(runtime, true) : null;
  if (cmd === 'config' && argv[0] === 'restore') {
    // Loading the damaged primary file must not prevent explicit recovery.
    const backup = config.loadBackup();
    if (liveHub) throw new Error('Stop the hub before restoring settings. The running hub would otherwise keep its current settings.');
    // Also recognize pre-registry versions whose current port differs from the
    // backup. Inspect only: recovery must never write through load().
    let current;
    try { current = JSON.parse(fs.readFileSync(path.join(config.HOME, 'config.json'), 'utf8')); } catch {}
    const ports = new Set([backup.port]);
    if (current && Number.isInteger(current.port) && current.port > 0 && current.port <= 65535) ports.add(current.port);
    for (const port of ports) if (await runningHub({ port })) throw new Error('Stop the hub before restoring settings. The running hub would otherwise keep its current settings.');
    const restored = config.restoreBackup();
    console.log(`\n  Restored the last good settings backup.${restored.preservedPath ? `\n  Previous file preserved at ${restored.preservedPath}` : ''}\n  Start the hub again. Restoring also restores the backup\'s access link; use switchboard link to see it.\n`);
    return;
  }
  if (cmd === 'hub' && liveHub) throw new Error('Switchboard is already running. Stop the hub before changing its startup options, or open its dashboard.');
  const cfg = config.load({ persist: false });

  if (cmd === 'hub') {
    if (await runningHub(cfg)) throw new Error('Switchboard is already running. Stop the hub before changing its startup options, or open its dashboard.');
    if (flag('lan')) cfg.lan = true;
    if (flag('local')) cfg.lan = false;
    if (opt('port')) cfg.port = Number(opt('port'));
    const { startHub } = require('../src/server');
    try {
      const { orch } = await startHub(cfg, { persistConfig: true });
      for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { orch.shutdown(); process.exit(0); });
    }
    catch (e) {
      if (e.code === 'EADDRINUSE') { console.error(`\n  Port ${cfg.port} is in use. Switchboard may already be running: http://localhost:${cfg.port}\n`); process.exit(1); }
      throw e;
    }
    if (flag('open')) spawn('open', [`http://localhost:${cfg.port}`], { stdio: 'ignore', detached: true }).unref();
    return;
  }

  if (cmd === 'join' || cmd === 'node') {
    if (cmd === 'join') {
      const link = argv.find((a) => /^https?:\/\//.test(a));
      if (!link) { console.error('\n  Usage: switchboard join "http://<hub>.local:7717/#token=…"   (get the link from `switchboard link` on the hub)\n'); process.exit(1); }
      const u = new URL(link);
      const token = new URLSearchParams(u.hash.replace(/^#/, '')).get('token') || opt('token');
      if (!token) { console.error('\n  That link has no token in it.\n'); process.exit(1); }
      if (liveHub || await runningHub(cfg)) throw new Error('This computer is running a hub. Stop it before changing this configuration to join another hub.');
      cfg.hubUrl = u.origin; cfg.hubToken = token;
      config.save(cfg);
    }
    if (!cfg.hubUrl || !cfg.hubToken) { console.error('\n  This computer has not joined a hub yet. Run: switchboard join "<link>"\n'); process.exit(1); }
    const { startNode } = require('../src/node');
    try { await startNode(cfg, { hub: cfg.hubUrl, token: cfg.hubToken }); }
    catch (e) { console.error(`\n  ${e.message}\n`); process.exit(1); }
    return;
  }

  if (cmd === 'link') {
    const hub = liveHub || await runningHub(cfg);
    let url;
    if (flag('new')) {
      if (hub) url = (await hub('POST', '/api/token', {})).url;
      else config.rotateToken(cfg);
      console.log(hub ? '\n  New link made. The old one has stopped working.' : '\n  New link saved. It will be used when the hub starts.');
      console.log('  Other computers then need this new link, and nodes need to join again with it.');
    }
    else if (!hub) config.save(cfg); // first use of a link must persist its token
    const share = hub && !url ? await hub('GET', '/api/share') : null;
    console.log(`\n  ${url || (share && share.url) || `http://${config.LOCAL_HOST}:${cfg.port}/#token=${cfg.token}`}\n`);
    console.log('  Treat this link like a password: anyone who has it can use your agents.');
    if (!(share ? share.lan : cfg.lan)) console.log('  The hub is not shared on your network yet. Start it with: switchboard hub --lan');
    console.log('');
    return;
  }


  if (cmd === 'doctor') {
    const { detectAll } = require('../src/providers');
    const cat = await detectAll(cfg);
    console.log(`\n  ${cfg.machineName}\n`);
    for (const [k, c] of Object.entries(cat)) {
      console.log(`  ${c.label.padEnd(8)} ${!c.installed ? 'not installed' : c.authed ? 'ready' : 'needs sign-in'}${k === 'muse' && c.installed && !(cfg.muse && cfg.muse.enabled) ? ' (switched off in Settings)' : ''}`);
      if (c.installed) console.log(`           models: ${Object.entries(c.models || {}).map(([t, m]) => `${t}=${[].concat(m)[0]}`).join(', ') || '(CLI default)'}`);
      if (c.hint) console.log(`           ${c.hint}`);
    }
    console.log('');
    return;
  }

  if (cmd === 'service') {
    if (argv[0] !== 'install' || !['hub', 'node'].includes(argv[1])) throw new Error('Use switchboard service install <hub|node> or switchboard service uninstall <hub|node>.');
    await installService(argv[1], cfg);
    return;
  }

  console.log(HELP);
}

main().catch((e) => { console.error(e); process.exit(1); });
