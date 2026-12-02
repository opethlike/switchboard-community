'use strict';
// Runs one job (one agent, one prompt) on this machine and reports what it does.
// Used by the hub for its own work and by nodes for work the hub sends them.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { ADAPTERS, childEnv, clip } = require('./providers');
const config = require('./config');
const EXECUTION_CAPABILITIES = Object.freeze({ editPolicy: 1, unlimitedTimeout: true, pmAdvisor: true });
const writers = new Map();

function classify(msg) {
  const m = String(msg || '').toLowerCase();
  if (/overloaded|\b529\b|server is busy|temporarily unavailable/.test(m)) return 'busy';
  if (/rate.?limit|usage limit|hit your [\w-]+ limit|quota|\b429\b|too many requests|limit reached|out of (credits|usage)/.test(m)) return 'rate_limit';
  if (/not signed in|not logged in|not authenticated|please run \/login|\b401\b|unauthorized|invalid api key|authentication/.test(m)) return 'auth';
  if (/model[^.]{0,80}(not (found|supported|available)|does not exist)|model_not_found|unknown model|invalid model/.test(m)) return 'model';
  return 'other';
}

// When a usage limit lifts, read from the message the CLI printed: "resets 2am",
// "resets 11:20pm (America/New_York)", "resets Nov 14, 9am", "try again in 3h 20m".
// Returns a time in ms, or null when the message does not say.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function resetTime(msg, now = Date.now()) {
  const m = String(msg || '').toLowerCase();
  const cap = (t) => (t > now + 30000 && t < now + 8 * 86400000 ? t : null);
  let x = /\bin\s+(?:about\s+)?(\d+)\s*d(?:ays?)?\b/.exec(m);
  let rel = x ? Number(x[1]) * 86400000 : 0;
  x = /\bin\s+(?:about\s+)?(?:\d+\s*d(?:ays?)?,?\s*)?(\d+)\s*h(?:ours?|rs?)?\b(?:,?\s*(?:and\s*)?(\d+)\s*m(?:in(?:ute)?s?)?\b)?/.exec(m);
  if (x) rel += Number(x[1]) * 3600000 + (Number(x[2]) || 0) * 60000;
  else if ((x = /\bin\s+(?:about\s+)?(\d+)\s*m(?:in(?:ute)?s?)?\b/.exec(m))) rel += Number(x[1]) * 60000;
  else if (!rel && (x = /\bin\s+(?:about\s+)?(\d+)\s*s(?:ec(?:ond)?s?)?\b/.exec(m))) rel += Number(x[1]) * 1000 + 30000;
  if (rel) return cap(now + rel + 60000);
  x = /reset(?:s|ting)?(?:\s+(?:at|on))?\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?/.exec(m);
  if (!x || (!x[5] && !x[4])) return null;
  let h = Number(x[3]);
  if (x[5] === 'pm' && h < 12) h += 12;
  if (x[5] === 'am' && h === 12) h = 0;
  const d = new Date(now);
  if (x[1]) { d.setMonth(MONTHS.indexOf(x[1]), Number(x[2])); if (d.getTime() < now - 86400000) d.setFullYear(d.getFullYear() + 1); }
  d.setHours(h, Number(x[4]) || 0, 0, 0);
  if (!x[1] && d.getTime() <= now) d.setDate(d.getDate() + 1);
  return cap(d.getTime() + 60000);
}

// Where a job works. An explicit folder wins; otherwise each thread gets its own
// folder under the workspace root of whichever machine runs the job. Lead
// (planning) jobs touch no files and get an empty scratch folder.
function resolveCwd(job, cfg) {
  if (job.scratch) return path.join(os.tmpdir(), 'switchboard-lead');
  if (job.cwd) return job.cwd.replace(/^~(?=\/|$)/, os.homedir());
  return path.join(cfg.workspaceRoot, job.threadId || 'general');
}

// Resolve aliases on the computer doing the work, including paths whose final
// directories do not exist yet. The runner resolves again after creating them.
function canonicalFolder(folder) {
  let current = path.resolve(folder);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...tail); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      tail.unshift(path.basename(current)); current = parent;
    }
  }
}

// Every writer participates, even one that permits parallel editing. A strict
// writer must wait for earlier writers and prevents later ones overtaking it.
// Readers do not acquire a writer reservation. This also covers aliases used
// by different projects sent to the same execution process.
function runJob(job, info, emit) {
  if (['none', 'read'].includes(job.access)) return runUnlockedJob(job, info, emit);
  let key;
  try { fs.mkdirSync(job.cwd, { recursive: true }); key = canonicalFolder(job.cwd); }
  catch (err) { return { done: Promise.resolve({ ok: false, error: `Could not open working folder: ${err.message}`, errorKind: 'other' }), cancel() {} }; }
  let group = writers.get(key);
  if (!group) writers.set(key, group = { active: new Set(), waiting: [] });
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const entry = { strict: job.editPolicy !== 'parallel', handle: null, cancelled: false, waiting: false };
  const drain = () => {
    while (group.waiting.length && ![...group.active].some((item) => item.strict)) {
      const next = group.waiting[0];
      if (next.strict && group.active.size) break;
      group.waiting.shift(); group.active.add(next); next.start();
      if (next.strict) break;
    }
    if (!group.active.size && !group.waiting.length) writers.delete(key);
  };
  entry.start = () => {
    if (entry.waiting) emit({ t: 'editor-start', ts: Date.now() });
    try { entry.handle = runUnlockedJob(job, info, emit); }
    catch (err) { entry.handle = { done: Promise.resolve({ ok: false, error: `Could not start: ${err.message}`, errorKind: 'other' }), cancel() {} }; }
    entry.handle.done.then(finish, (err) => finish({ ok: false, error: String(err.message || err), errorKind: 'other' }))
      .finally(() => { group.active.delete(entry); drain(); });
    if (entry.cancelled) entry.handle.cancel();
  };
  group.waiting.push(entry);
  drain();
  if (!entry.handle) {
    entry.waiting = true;
    emit({ t: 'editor-wait', text: 'Waiting for another editing agent in this folder.', ts: Date.now() });
  }
  return { done, cancel() {
    if (entry.cancelled) return;
    entry.cancelled = true;
    if (entry.handle) return entry.handle.cancel();
    const index = group.waiting.indexOf(entry);
    if (index >= 0) group.waiting.splice(index, 1);
    finish({ ok: false, cancelled: true, error: 'Stopped' }); drain();
  } };
}

// job: { provider, model, effort, access, cwd, prompt, system, lean, ephemeral, resume, env, timeoutMs }
// info: the detected provider entry for this machine (has .bin)
// Returns { cancel(), done: Promise<{ ok, text, error, errorKind, usage }> }
function runUnlockedJob(job, info, emit) {
  const adapter = ADAPTERS[job.provider];
  // Null deliberately removes Switchboard's duration limit. Missing values
  // retain the legacy default; zero must not accidentally mean Unlimited.
  const timeoutMs = job.timeoutMs === null ? null : job.timeoutMs || 45 * 60000;
  if (adapter && adapter.run && info) {          // in-process adapters (the local model)
    const h = adapter.run(job, info, emit);
    let timedOut = false;
    const t = timeoutMs === null ? null : setTimeout(() => { timedOut = true; h.cancel(); }, timeoutMs);
    const done = h.done.then((res) => timedOut
      ? { ...res, ok: false, cancelled: false, error: `Timed out after ${timeoutMs / 60000} minutes`, errorKind: 'other' }
      : res).finally(() => clearTimeout(t));
    return { done, cancel() { clearTimeout(t); timedOut = false; h.cancel(); } };
  }
  let child = null;
  let cancelled = false;
  let timer = null;
  let killTimer = null;
  let promptFile = null;

  const done = new Promise((resolve) => {
    let finished = false;
    const finish = (res) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (promptFile) fs.rm(path.dirname(promptFile), { recursive: true, force: true }, () => {});
      resolve(res);
    };
    if (!adapter || !info || !info.bin) return finish({ ok: false, error: `${job.provider} is not installed on this machine`, errorKind: 'auth' });

    let spec;
    try {
      fs.mkdirSync(job.cwd, { recursive: true });
      spec = adapter.command(job, info);
      if (spec.promptFileFlag) {
        promptFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-')), 'prompt.md');
        fs.writeFileSync(promptFile, spec.prompt, { mode: 0o600 });
        spec.args.push(spec.promptFileFlag, promptFile);
      }
    } catch (e) {
      return finish({ ok: false, error: `Could not start: ${e.message}`, errorKind: 'other' });
    }

    const st = { lastText: '', result: null, error: null, usage: null, resumed: !!job.resume };
    let buf = '';
    let errTail = '';
    try {
      // Own process group, so stopping the agent also stops anything it started.
      const extraEnv = { ...job.env, ...spec.env };
      for (const key of spec.omitEnv || []) delete extraEnv[key];
      child = spawn(spec.cmd, spec.args, { cwd: job.cwd, env: childEnv(extraEnv, [...(job.omitEnv || []), ...(spec.omitEnv || []), ...config.readKeyStatus().keys]), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ ok: false, error: `Could not start: ${e.message}`, errorKind: 'other' });
    }
    child.stdin.on('error', () => {});
    child.stdin.end(spec.stdin || '');

    const onLine = (line) => {
      line = line.trim();
      if (!line || line[0] !== '{') return;
      let o;
      try { o = JSON.parse(line); } catch { return; }
      try {
        adapter.parse(o, st, (ev) => {
          if (ev.text) ev.text = clip(ev.text, 20000);
          emit({ ...ev, ts: Date.now() });
        });
      } catch {}
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000); });
    child.on('error', (e) => {
      st.error = `Process error: ${e.message}`;
      // A failed spawn has no process to await. After launch, keep a writer's
      // reservation until close; a process error alone is not exit evidence.
      if (!child.pid) finish({ ok: false, error: st.error, errorKind: 'other' });
    });
    child.on('close', (code) => {
      if (buf) onLine(buf);
      const usage = st.usage || { input: 0, cached: 0, output: 0, cost: 0 };
      if (cancelled) return finish({ ok: false, cancelled: true, error: 'Stopped', usage });
      if (!st.error && (st.result || (code === 0 && st.lastText))) {
        try { if (adapter.collect) adapter.collect(job, st, (ev) => emit({ ...ev, ts: Date.now() })); }
        catch (e) { st.error = `Could not save generated output: ${e.message}`; }
        if (!st.error) return finish({ ok: true, text: st.result || st.lastText, usage });
      }
      const lastErrLine = errTail.trim().split('\n').filter((l) => !/rmcp::transport|models_manager/.test(l)).slice(-3).join('\n');
      const error = st.error || lastErrLine || `The agent exited with code ${code} and no answer`;
      finish({ ok: false, error: clip(error, 1500), errorKind: classify(error + ' ' + (st.lastText || '')), usage });
    });

    if (timeoutMs !== null) timer = setTimeout(() => {
      st.error = `Timed out after ${timeoutMs / 60000} minutes`;
      kill();
    }, timeoutMs);
  });

  function kill() {
    if (!child || child.exitCode !== null) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    if (!killTimer) killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 4000);
    killTimer.unref();
  }
  return { done, cancel() { cancelled = true; kill(); } };
}

module.exports = { runJob, classify, resolveCwd, canonicalFolder, resetTime, EXECUTION_CAPABILITIES };
