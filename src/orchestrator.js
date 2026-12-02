'use strict';
// The hub's brain. You talk to one lead agent; it plans, hands tasks to worker
// agents on whichever subscription fits, watches them, reroutes on failure, and
// writes the answer back into the thread.
//
// What is kept where, under ~/.switchboard:
//   state.json            threads, runs and tasks as small records (no long text)
//   threads/<id>.json     one thread's messages
//   tasks/<id>.json       one task's prompt and full result
//   tasks/<id>.jsonl      one task's activity log
// so saving costs the size of what changed, not the size of your history.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const config = require('./config');
const { detectAll, LABELS, ORDER, clip, can } = require('./providers');
const { runJob, resolveCwd, resetTime, canonicalFolder, EXECUTION_CAPABILITIES } = require('./runner');
const { route } = require('./router');
const { parsePlan, liftNotes } = require('./plan');
const decisions = require('./decisions');
const { LEAD_SYSTEM, SYNTH_SYSTEM, WORKER_PREAMBLE, ACCESS_NOTE } = require('./prompts');
const files = require('./files');
const sched = require('./schedule');
const notify = require('./notify');
const handoff = require('./handoff');
const connections = require('./connections');

const STATE_FILE = path.join(config.HOME, 'state.json');
const THREADS = path.join(config.HOME, 'threads');
const TASKS = path.join(config.HOME, 'tasks');
const TERMINAL = ['done', 'failed', 'cancelled', 'skipped'];
const OVER = ['done', 'failed', 'cancelled'];
const REPORT_MIN = 3000;       // results longer than this are also saved as a file in the thread's folder
const DEP_MAX = 24000;         // how much of one earlier result is pasted into the next worker's prompt
const SYNTH_MAX = 60000;       // and into the lead's write-up
const ACCESS_NAME = { read: 'Read only', edit: 'Edit files', full: 'Full auto' };

// Validate the whole edit before touching a thread. Sparse strengths inherit
// current app defaults, so changing a default later still reaches this project.
function threadPatch(patch, allowExpected = false) {
  const fields = Object.create(null);
  const out = {};
  const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!object(patch)) fields.thread = 'Send a settings object.';
  else for (const [key, value] of Object.entries(patch)) {
    if (['title', 'cwd', 'machine', 'quality', 'access', 'editPolicy', 'goal', 'notes'].includes(key)) {
      if (typeof value !== 'string') { fields[key] = 'Enter text.'; continue; }
      const v = value.trim();
      if (key === 'quality' && !['', 'economy', 'balanced', 'max'].includes(v)) fields[key] = 'Choose an app default, Economy, Balanced, or Max quality.';
      else if (key === 'access' && !['', 'read', 'edit', 'full'].includes(v)) fields[key] = 'Choose an app default, Read only, Edit files, or Full auto.';
      else if (key === 'editPolicy' && !['', 'single', 'parallel', 'manager'].includes(v)) fields[key] = 'Choose an app default, one editor, all editors, or only the Project Manager.';
      else if (key === 'machine' && v && (v.length > 160 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v))) fields[key] = 'Choose a computer, Any computer, or the app default.';
      else if (key === 'cwd' && (/[\x00-\x1f\x7f]/.test(value) || (v && !path.isAbsolute(v) && v !== '~' && !v.startsWith('~/')))) fields[key] = 'Use a full folder path or ~/path without control characters, or leave it empty.';
      else if (key === 'title' && !v) fields[key] = 'Enter a project title.';
      else out[key] = ['title', 'goal', 'notes'].includes(key) ? clip(v, { title: 80, goal: 320, notes: 1800 }[key]) : v;
    } else if (key === 'decisions') {
      if (value !== null && typeof value !== 'boolean') fields[key] = 'Choose the app default, on, or off for Decisions.';
      else out[key] = value;
    } else if (key === 'archived') {
      if (typeof value !== 'boolean') fields[key] = 'Choose archived or active.';
      else out.archived = value;
    } else if (key === 'connections' || (allowExpected && key === 'expectedConnections')) {
      if (!Array.isArray(value) || value.length > 100 || value.some((v) => typeof v !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(v) || ['constructor', 'prototype', '__proto__'].includes(v))) fields[key] = 'Choose saved connections for this project.';
      else out[key] = [...new Set(value)].sort();
    } else if (key === 'connectionResources' || (allowExpected && key === 'expectedConnectionResources')) {
      if (!object(value) || Object.keys(value).length > 100) { fields[key] = 'Use connection IDs and project resource instructions.'; continue; }
      out[key] = {};
      for (const [connectionId, resource] of Object.entries(value)) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(connectionId) || ['constructor', 'prototype', '__proto__'].includes(connectionId) || typeof resource !== 'string' || resource.length > 1000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(resource)) fields[key] = 'Use at most 1,000 characters of resource instructions per connection.';
        else if (resource.trim()) out[key][connectionId] = resource.trim();
      }
    } else if (key === 'lead' || (allowExpected && key === 'expectedLead')) {
      try { out[key] = value === null ? null : config.validateLead(value); }
      catch (e) { fields[key] = e.message; }
    } else if (key === 'strengths' || (allowExpected && key === 'expectedStrengths')) {
      if (!object(value)) { fields[key] = 'Use a list of routing weights, or an empty object for app defaults.'; continue; }
      out[key] = {};
      for (const [kind, row] of Object.entries(value)) {
        if (!Object.hasOwn(config.DEFAULTS.strengths, kind) || !object(row)) { fields[`${key}.${kind}`] = 'Choose a known kind of work and its subscription weights.'; continue; }
        const weights = {};
        for (const [provider, weight] of Object.entries(row)) {
          const field = `${key}.${kind}.${provider}`;
          if (!Object.hasOwn(config.DEFAULTS.strengths[kind], provider)) fields[field] = 'Choose an available subscription for this kind of work.';
          else if (weight === null) continue; // an individual reset inherits the app default
          else if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 10) fields[field] = 'Enter a number from 0 to 10.';
          else weights[provider] = weight;
        }
        if (Object.keys(weights).length) out[key][kind] = weights;
      }
    } else fields[key] = 'This project setting is not supported.';
  }
  if (Object.keys(fields).length) throw Object.assign(new Error('Check the project settings and try again.'), { status: 400, fields });
  return out;
}

const id = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mac';
const today = () => new Date().toLocaleDateString('en-CA');
const clock = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// Keep the start and the end of a long text, and say plainly that the middle was
// left out by Switchboard (so nobody mistakes it for a worker that stopped early).
function trim(text, max, where) {
  text = String(text ?? '');
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.75);
  const tail = max - head;
  return `${text.slice(0, head)}\n\n[... Trimmed by Switchboard for length: ${text.length - max} characters are left out here. ${where ? `The complete text is saved at ${where}; read that file if you need the rest.` : 'The worker did finish; only this copy is shortened.'} ...]\n\n${text.slice(-tail)}`;
}

class Orchestrator extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.state = { version: 2, threads: {}, runs: {}, tasks: {}, usage: {}, cooldowns: {}, schedules: {}, scores: {}, apps: {}, providerTests: {}, connectionChecks: {} };
    this.msgs = new Map();        // threadId -> messages (loaded when first needed)
    this.bodies = new Map();      // taskId -> { prompt, brief, result }
    this.dirtyMsgs = new Set();
    this.dirtyBodies = new Set();
    this.handles = new Map();     // taskId -> running job handle
    this.decisionControllers = new Map(); // runId -> active API calls, aborted on stop/delete
    this.slots = new Set();       // synchronous reservations while tasks start/retry
    this.pendingPlans = new Map(); // queued requests wait before spending a planning call
    this.slotWaiters = new Map(); // taskId -> queued task and its admission promise
    this.remote = new Map();      // jobId  -> { resolve, onEvent, machineId }
    this.machines = new Map();    // id -> { id, name, isHub, online, lastSeen, catalog, queue, waiter }
    this.attempts = new Map();    // taskId -> what the current attempt has written down, for a hand-off
    this.badModels = new Set();
    this.handoffAfter = 45000;    // an attempt this long that fails leaves notes for whoever takes over
    this.startedAt = Date.now();
    this.hubId = slug(cfg.machineName);
    this.machines.set(this.hubId, { id: this.hubId, name: cfg.machineName, isHub: true, online: true, lastSeen: Date.now(), catalog: {}, execution: EXECUTION_CAPABILITIES, queue: [] });
    config.ensureHome();

    const disk = readJson(STATE_FILE, null);
    if (disk && !disk.version) this._migrateV1(disk);
    else if (disk) this.state = { ...this.state, ...disk };
    this.cooldowns = this.state.cooldowns;
    for (const [p, until] of Object.entries(this.cooldowns)) if (until <= Date.now()) delete this.cooldowns[p];

    // Full auto used to be one global switch. Keep it on the threads that used it.
    if (cfg.migrateFull) {
      for (const t of Object.values(this.state.tasks)) {
        const th = this.state.threads[t.threadId];
        if (th && t.access === 'full' && !th.access) th.access = 'full';
      }
      delete cfg.migrateFull;
      config.save(cfg);
    }
    // Anything that was mid-flight when the hub last stopped is over. The one
    // exception is a step handed to an app you run yourself: that is waiting on
    // you, not on the hub, so it and the tasks queued behind it carry on.
    const cut = new Set();
    const kept = new Set(Object.values(this.state.runs).filter((r) => r.status === 'working' && r.taskIds.some((i) => (this.state.tasks[i] || {}).status === 'handoff')).map((r) => r.id));
    for (const t of Object.values(this.state.tasks)) {
      if (TERMINAL.includes(t.status) || (kept.has(t.runId) && (t.status === 'handoff' || t.status === 'queued'))) continue;
      t.status = 'failed'; t.error = 'Interrupted when Switchboard restarted'; t.endedAt = Date.now(); t.waiting = null;
    }
    for (const r of Object.values(this.state.runs)) {
      if (OVER.includes(r.status)) continue;
      if (kept.has(r.id)) { r.wrapping = false; continue; }
      r.status = 'failed'; r.endedAt = Date.now(); r.waiting = null;
      if (r.approval && !r.approval.choice) r.approval.expired = true;
      cut.add(r.threadId);
    }
    for (const tid of cut) {
      const th = this.state.threads[tid];
      if (th) this.say(th, 'lead', 'Switchboard restarted while this was running, so that work stopped. Files already written are still in the folder. Send the request again, or open an agent on the right and press Run again.', { error: true });
    }
    for (const s of Object.values(this.state.schedules)) {
      if (!this.state.threads[s.threadId]) delete this.state.schedules[s.id];
      // A run missed while the hub was off is not replayed hours late; it moves to its next slot.
      else if (s.enabled && s.nextAt && s.nextAt < Date.now() - 20 * 60000) s.nextAt = sched.nextTime(s, Date.now());
    }
    this.flush();
    this._sweep = setInterval(() => this._sweepNodes(), 10000).unref();
    this._redetect = setInterval(() => this.refresh(), 5 * 60000).unref();
    this._ticker = setInterval(() => this._tick(), 20000).unref();
    if (kept.size) setImmediate(() => this._pumpAll());
  }

  // Version 1 kept everything, long text included, in one file that was rewritten
  // on every agent event. Split it up, and keep the original beside it.
  _migrateV1(old) {
    const keep = path.join(config.HOME, 'state.v1.json');
    if (!fs.existsSync(keep)) fs.copyFileSync(STATE_FILE, keep);
    const seq = {};
    for (const th of Object.values(old.threads || {})) {
      const messages = Array.isArray(th.messages) ? th.messages : [];
      writeJson(path.join(THREADS, `${th.id}.json`), messages);
      const { messages: _m, ...meta } = th;
      this.state.threads[th.id] = { goal: '', notes: '', needs: [], seq: 0, ...meta, count: messages.length };
    }
    for (const t of Object.values(old.tasks || {}).sort((a, b) => a.createdAt - b.createdAt)) {
      const { prompt, brief, result, sys, ...meta } = t;
      writeJson(path.join(TASKS, `${t.id}.json`), { prompt: prompt || '', brief: brief || '', result: result ?? null });
      meta.needs = meta.needs || (meta.needsFiles ? 'files' : 'none');
      if (sys) meta.sys = sys;
      if (typeof result === 'string') meta.chars = result.length;
      if (meta.role === 'worker') { seq[t.threadId] = (seq[t.threadId] || 0) + 1; meta.ref = `w${seq[t.threadId]}`; }
      this.state.tasks[t.id] = meta;
      // Which connected apps each subscription has reached, read back from its activity logs.
      try {
        for (const line of fs.readFileSync(path.join(TASKS, `${t.id}.jsonl`), 'utf8').split('\n')) {
          if (!line.includes('"tool"')) continue;
          const ev = JSON.parse(line);
          if (ev.t === 'tool') this._learnApp(t.provider, ev.name, true);
        }
      } catch {}
    }
    for (const [tid, n] of Object.entries(seq)) if (this.state.threads[tid]) this.state.threads[tid].seq = n;
    this.state.runs = old.runs || {};
    this.state.usage = old.usage || {};
  }

  // ------------------------------------------------------------ plumbing ---
  save(wait = 500) {
    const due = Date.now() + wait;
    if (this._saveTimer && this._saveDue <= due) return;
    clearTimeout(this._saveTimer);
    this._saveDue = due;
    this._saveTimer = setTimeout(() => this.flush(), wait);
    this._saveTimer.unref();
  }
  flush() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    try {
      for (const tid of this.dirtyMsgs) if (this.msgs.has(tid)) writeJson(path.join(THREADS, `${tid}.json`), this.msgs.get(tid));
      this.dirtyMsgs.clear();
      for (const tid of this.dirtyBodies) if (this.bodies.has(tid)) writeJson(path.join(TASKS, `${tid}.json`), this.bodies.get(tid));
      this.dirtyBodies.clear();
      writeJson(STATE_FILE, this.state);
    } catch (e) { console.error('save failed:', e.message); }
  }
  // Called when the hub is told to stop: stop the agents it started and write everything down.
  shutdown() {
    this.stopped = true;
    for (const controllers of this.decisionControllers.values()) for (const c of controllers) c.abort();
    for (const waiting of this.slotWaiters.values()) waiting.resolve(false);
    this.slotWaiters.clear();
    this.slots.clear();
    for (const h of this.handles.values()) { try { h.cancel(); } catch {} }
    for (const t of [this._sweep, this._redetect, this._ticker]) clearInterval(t);
    this.flush();
  }
  send(type, data) { this.emit('broadcast', { type, ...data }); }
  touchTask(t) { if (this.state.tasks[t.id] !== t) return; this.save(); this.send('task', { task: t }); }
  touchThread(th) { if (this.state.threads[th.id] !== th) return; th.updatedAt = Date.now(); this.save(); this.send('thread', { thread: th }); }
  touchRun(r) { if (this.state.runs[r.id] !== r) return; this.save(); this.send('run', { run: r }); }

  messages(tid) {
    if (!this.msgs.has(tid)) this.msgs.set(tid, readJson(path.join(THREADS, `${tid}.json`), []));
    return this.msgs.get(tid);
  }
  body(taskId) {
    if (!this.bodies.has(taskId)) this.bodies.set(taskId, readJson(path.join(TASKS, `${taskId}.json`), { prompt: '', brief: '', result: null }));
    return this.bodies.get(taskId);
  }
  setBody(t, patch) {
    if (this.state.tasks[t.id] !== t) return;
    Object.assign(this.body(t.id), patch);
    this.dirtyBodies.add(t.id);
    if ('result' in patch) t.chars = typeof patch.result === 'string' ? patch.result.length : 0;
    this.save();
  }
  taskDetail(taskId) {
    const t = this.state.tasks[taskId];
    return t ? { task: { ...t, ...this.body(taskId) } } : null;
  }
  threadDetail(tid) {
    const th = this.state.threads[tid];
    if (!th) return null;
    const runs = Object.values(this.state.runs).filter((r) => r.threadId === tid);
    const tasks = Object.values(this.state.tasks).filter((t) => t.threadId === tid);
    return { thread: th, messages: this.messages(tid), runs, tasks, schedules: Object.values(this.state.schedules).filter((s) => s.threadId === tid) };
  }

  defaultMachine() { return this.machines.has(this.cfg.defaultMachine) ? this.cfg.defaultMachine : this.hubId; }
  machineList() {
    return [...this.machines.values()].map((m) => ({
      id: m.id, name: m.name, isHub: m.isHub, online: m.online, lastSeen: m.lastSeen, execution: m.execution,
      catalog: Object.fromEntries(Object.entries(m.catalog || {}).map(([p, row]) => [p, { ...row, ...((this.state.providerTests[m.id] || {})[p] || {}) }])),
      running: [...this.handles.values()].filter((h) => h.machine === m.id).length,
    }));
  }
  usageSummary() {
    const days = [];
    for (let i = 0; i < 7; i++) days.push(new Date(Date.now() - i * 86400000).toLocaleDateString('en-CA'));
    const sum = (list) => {
      const o = {};
      for (const p of Object.keys(LABELS)) o[p] = { input: 0, cached: 0, output: 0, tasks: 0 };
      for (const d of list) for (const [p, u] of Object.entries(this.state.usage[d] || {})) {
        if (!o[p]) continue;
        o[p].input += u.input; o[p].cached += u.cached; o[p].output += u.output; o[p].tasks += u.tasks;
      }
      return o;
    };
    return { today: sum([days[0]]), week: sum(days) };
  }
  apps() { return Object.fromEntries(Object.entries(this.state.apps).map(([p, list]) => [p, [...list]])); }
  connectionContext() {
    const { keys, keyIdentities, error } = config.readKeyStatus();
    return { hubId: this.hubId, machines: this.machineList(), keys, keyIdentities, keyError: error, checks: this.state.connectionChecks || {}, apps: this.state.apps, handoffs: handoff.detect() };
  }
  connectionView() {
    const ctx = this.connectionContext();
    return { ...connections.view(this.cfg, ctx), revision: config.revision(this.cfg), ...(ctx.keyError ? { keyError: ctx.keyError } : {}) };
  }
  // Selection is enforced anew for every attempt; revoking access affects queued
  // work and retries. It does not revoke permissions inside an already-running app.
  _taskConnections(t, th) {
    const requested = t.connections || [];
    const fail = (message) => ({ records: [], error: `${message} Review Connections in Settings and this project's selected connections, then retry.` });
    if (!Array.isArray(requested) || requested.length > 100) return fail('The task has an invalid connection list.');
    const view = this.connectionView();
    const describe = (c) => `${c.name}${c.provider ? ' through ' + (LABELS[c.provider] || c.provider) : ''} on ${this.machines.get(c.machine === 'hub' ? this.hubId : c.machine)?.name || c.machine || 'its configured computer'}`;
    const records = [];
    for (const cid of requested) {
      const record = view.connections.find((c) => c.id === cid);
      if (!(th.connections || []).includes(cid)) return fail(`Connection ${record ? describe(record) : cid} is not selected for this project.`);
      if (!record) return fail(`Connection ${cid} is no longer saved.`);
      if (record.kind === 'key' && [decisions.DEFAULTS.keyRef, this.cfg.decisions?.keyRef, this.state.runs[t.runId]?.decisionSettings?.keyRef].includes(record.keyRef)) return fail('The Decisions credential is reserved for hub checks and cannot be supplied to a worker.');
      if (record.status !== 'ready') return fail(`${describe(record)}: ${record.message}`);
      records.push(record);
    }
    if (t.app && !records.some((c) => c.kind === 'app' && c.app === t.app)) return fail(`This ${handoff.TARGETS[t.app]?.name || t.app} app handoff needs a matching selected app connection.`);
    if (records.some((c) => c.kind === 'app' && (!t.app || c.app !== t.app)) || (t.app && records.some((c) => c.kind !== 'app'))) return fail('An app handoff must use only its matching app connection. Split other connection work into another task.');
    if (records.some((c) => ['key', 'cli'].includes(c.kind)) && !['shell', 'system'].includes(t.needs)) return fail('A key or command connection requires a task that can run commands.');
    const machines = [...new Set(records.map((c) => c.machine === 'hub' ? this.hubId : c.machine))];
    const providers = [...new Set(records.map((c) => c.provider).filter(Boolean))];
    if (machines.length > 1 || providers.length > 1) return fail('These connections require different computers or providers. Split them into separate tasks.');
    const projectMachine = th.machine && th.machine !== 'any' ? th.machine : th.cwd ? this.defaultMachine() : '';
    if (machines.length && projectMachine && machines[0] !== projectMachine) return fail(`The connection computer (${records.map(describe).join('; ')}) conflicts with this project's working computer (${this.machines.get(projectMachine)?.name || projectMachine}).`);
    if (providers.length && t.use && providers[0] !== t.use) return fail(`The requested provider ${LABELS[t.use] || t.use} does not own this connection (${records.map(describe).join('; ')}).`);
    if (t.use && !records.some((c) => ['plugin', 'cli'].includes(c.kind) && c.provider === t.use)) return fail(`The task requests ${LABELS[t.use] || t.use} provider tools but has no matching selected plugin or CLI connection. ${view.connections.filter((c) => ['plugin', 'cli'].includes(c.kind) && c.provider === t.use).length ? 'Available records: ' + view.connections.filter((c) => ['plugin', 'cli'].includes(c.kind) && c.provider === t.use).slice(0, 5).map(describe).join('; ') + '.' : 'No matching connection is saved; add the specific tool and account first.'}`);
    return { records, machine: machines[0] || '', provider: providers[0] || '', keyRefs: [...new Set(records.filter((c) => c.kind === 'key').map((c) => c.keyRef))] };
  }
  _registerConnectionRequests(plan, th) {
    const next = [...(this.cfg.connections || [])];
    const pending = [];
    for (const request of plan.connectionRequests || []) {
      const same = next.find((c) => ['name', 'kind', 'account', 'machine', 'provider', 'keyRef', 'command', 'app'].every((key) => c[key] === request[key]));
      const record = same || { ...request, id: id('conn'), enabled: false };
      if (!same) next.push(record);
      pending.push(record);
    }
    if (next.length !== (this.cfg.connections || []).length) {
      try {
        config.applyPatch(this.cfg, { connections: next });
        this.send('config', { config: config.publicView(this.cfg) }); this.sendStatus();
      } catch {
        this._addNeeds(th, ['A proposed connection could not be saved. Add it in Settings > Connections and select it in Project settings.']);
        return;
      }
    }
    for (const record of pending) this._connectionNeed({ connections: [record.id] }, th, `Set up ${record.name} in Settings > Connections, then select it in Project settings. Proposed connections start disabled.`);
    if (plan.connectionRequestsInvalid) this._addNeeds(th, ['A proposed connection had unsupported fields. Add its setup details in Settings > Connections; enter secrets only in the protected key field.']);
  }
  _connectionSignature(records, th) {
    return crypto.createHash('sha256').update(JSON.stringify(records.map((c) => [c.id, connections.fingerprint(c), th.connectionResources?.[c.id] || '']).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
  }
  _connectionBlocked(t, th, error) {
    Object.assign(t, { status: 'failed', error, waiting: null, endedAt: Date.now() });
    if (th.id) this._connectionNeed(t, th, error);
    this.touchTask(t);
  }
  _connectionNeed(t, th, text) {
    const source = { kind: 'connection', taskId: t.id, connections: [...new Set(Array.isArray(t.connections) ? t.connections : [])].sort() };
    const old = (th.needs || []).find((n) => n.source?.kind === source.kind && n.source.taskId === t.id && (t.id || JSON.stringify(n.source.connections) === JSON.stringify(source.connections)));
    if (old) Object.assign(old, { text, done: false, source });
    else if ((th.needs || []).length < 12) (th.needs ||= []).push({ id: id('n'), text, done: false, ts: Date.now(), source });
    this.touchThread(th);
  }
  _resolveConnectionNeeds(t, th) {
    let changed = false;
    for (const need of th.needs || []) {
      const source = need.source;
      if (need.done || source?.kind !== 'connection') continue;
      const requested = Array.isArray(t.connections) ? t.connections : [];
      const matches = source.taskId ? source.taskId === t.id : Array.isArray(source.connections) && source.connections.length && source.connections.every((cid) => requested.includes(cid));
      if (!matches) continue;
      need.done = true;
      changed = true;
    }
    if (changed) this.touchThread(th);
  }
  snapshot() {
    return {
      threads: Object.values(this.state.threads),
      runs: Object.values(this.state.runs),
      tasks: Object.values(this.state.tasks),
      schedules: Object.values(this.state.schedules),
      machines: this.machineList(),
      usage: this.usageSummary(),
      cooldowns: this.cooldowns,
      apps: this.state.apps,
      handoff: handoff.detect(),
      scores: this.state.scores,
      keys: config.readKeyStatus().keys,
      decisions: this.decisionStatus(),
      connections: this.connectionView(),
      profile: config.loadProfile(),
      config: config.publicView(this.cfg),
      configDefaults: config.publicView(config.DEFAULTS),
      hub: { id: this.hubId, name: this.cfg.machineName, lan: this.cfg.lan, port: this.cfg.port, defaultMachine: this.defaultMachine(), version: config.VERSION, service: this.isService(), startedAt: this.startedAt },
    };
  }
  isService() { return process.env.XPC_SERVICE_NAME === 'com.switchboard.hub'; }
  restartImpact() {
    const active = Object.values(this.state.runs).filter((r) => this._active(r));
    const revision = crypto.createHash('sha256').update(JSON.stringify({
      runs: active.map((r) => ({ id: r.id, status: r.status, tasks: r.taskIds.map((i) => this.state.tasks[i]).filter(Boolean).map((t) => [t.id, t.status]).sort() })).sort((a, b) => a.id.localeCompare(b.id)),
      handles: [...this.handles.keys()].sort(),
    })).digest('hex');
    const interruptedRuns = active.filter((r) => {
      const tasks = r.taskIds.map((i) => this.state.tasks[i]).filter(Boolean);
      const kept = r.status === 'working' && tasks.some((t) => t.status === 'handoff');
      return !kept || tasks.some((t) => !TERMINAL.includes(t.status) && !['handoff', 'queued'].includes(t.status));
    }).map((r) => ({ id: r.id, title: (this.state.threads[r.threadId] || {}).title || r.request || 'Untitled project', status: r.status }));
    return { revision, running: this.handles.size, waiting: active.filter((r) => r.status === 'waiting').length, interruptedRuns,
      handoffs: Object.values(this.state.tasks).filter((t) => t.status === 'handoff').length };
  }
  sendStatus() { this.send('status', { machines: this.machineList(), usage: this.usageSummary(), cooldowns: this.cooldowns, apps: this.state.apps, keys: config.readKeyStatus().keys, decisions: this.decisionStatus(), connections: this.connectionView() }); }

  async refresh() {
    if (this.stopped) return;
    const hub = this.machines.get(this.hubId);
    hub.catalog = await detectAll(this.cfg);
    if (this.stopped) return;
    for (const m of this.machines.values()) if (!m.isHub && m.online) this._queue(m, { type: 'refresh' });
    this.sendStatus();
    return hub.catalog;
  }

  // ------------------------------------------------------------- threads ---
  createThread(opts = {}) {
    opts = threadPatch(opts);
    const th = {
      id: id('th'), title: opts.title || 'New project', titled: !!opts.title, createdAt: Date.now(), updatedAt: Date.now(),
      cwd: opts.cwd || '', machine: opts.machine || '', access: opts.access || '', editPolicy: opts.editPolicy || '', quality: opts.quality || '', strengths: opts.strengths || {}, lead: opts.lead || null, connections: opts.connections || [], connectionResources: opts.connectionResources || {},
      archived: opts.archived || false, goal: opts.goal || '', notes: opts.notes || '', decisions: opts.decisions ?? null, needs: [], seq: 0, count: 0,
    };
    this.state.threads[th.id] = th;
    this.msgs.set(th.id, []);
    this.touchThread(th);
    return th;
  }
  updateThread(tid, patch) {
    const th = this.state.threads[tid];
    if (!th) return null;
    const { expectedStrengths, expectedLead, expectedConnections, expectedConnectionResources, ...next } = threadPatch(patch, true);
    const entries = (v) => Object.entries(v || {}).sort(([a], [b]) => a.localeCompare(b));
    if ((expectedConnections !== undefined && JSON.stringify(expectedConnections) !== JSON.stringify([...(th.connections || [])].sort())) ||
        (expectedConnectionResources !== undefined && JSON.stringify(entries(expectedConnectionResources)) !== JSON.stringify(entries(th.connectionResources)))) {
      const error = 'Project connections changed in another window. Review the latest project settings before saving.';
      throw Object.assign(new Error(error), { status: 409, fields: { connections: error } });
    }
    if (expectedLead !== undefined && ((expectedLead?.provider ?? null) !== (th.lead?.provider ?? null) || (expectedLead?.model || '') !== (th.lead?.model || '') || (expectedLead?.effort || '') !== (th.lead?.effort || '') || (expectedLead?.advisor || '') !== (th.lead?.advisor || ''))) {
      const error = 'Project Manager changed in another window. Review the latest project settings before saving.';
      throw Object.assign(new Error(error), { status: 409, fields: { lead: error } });
    }
    if (expectedStrengths !== undefined) {
      // Compare cells rather than object order. Empty rows and null resets
      // inherit defaults and are equivalent to omitted entries.
      const same = Object.entries(config.DEFAULTS.strengths).every(([kind, providers]) => Object.keys(providers).every((p) =>
        (expectedStrengths[kind]?.[p] ?? null) === (th.strengths?.[kind]?.[p] ?? null)));
      if (!same) {
        const error = 'Project routing preferences changed in another window. Review the latest project settings before saving.';
        throw Object.assign(new Error(error), { status: 409, fields: { strengths: error } });
      }
    }
    Object.assign(th, next);
    if (next.title) th.titled = true;
    this.touchThread(th);
    return th;
  }
  deleteThread(tid) {
    const th = this.state.threads[tid];
    if (!th) return;
    for (const r of Object.values(this.state.runs)) {
      if (r.threadId !== tid) continue;
      this.cancelRun(r.id, 'deleted');
      for (const taskId of r.taskIds) {
        delete this.state.tasks[taskId];
        this.bodies.delete(taskId);
        this.dirtyBodies.delete(taskId);
        for (const ext of ['jsonl', 'json']) fs.rm(path.join(TASKS, `${taskId}.${ext}`), { force: true }, () => {});
      }
      delete this.state.runs[r.id];
    }
    for (const s of Object.values(this.state.schedules)) if (s.threadId === tid) delete this.state.schedules[s.id];
    delete this.state.threads[tid];
    this.msgs.delete(tid);
    this.dirtyMsgs.delete(tid);
    fs.rm(path.join(THREADS, `${tid}.json`), { force: true }, () => {});
    this.save();
    this.send('thread-deleted', { id: tid });
  }
  say(th, role, text, extra = {}) {
    if (this.state.threads[th.id] !== th) return null;
    const m = { id: id('m'), role, text, ts: Date.now(), ...extra };
    const list = this.messages(th.id);
    list.push(m);
    th.count = list.length;
    this.dirtyMsgs.add(th.id);
    this.send('message', { threadId: th.id, message: m });
    this.touchThread(th);
    return m;
  }
  touchMsg(th, m) { if (this.state.threads[th.id] !== th) return; this.dirtyMsgs.add(th.id); this.save(); this.send('message', { threadId: th.id, message: m }); }

  // The checklist of things only the user can do. The lead rewrites it; workers add to it.
  _setNeeds(th, texts) {
    const old = new Map((th.needs || []).map((n) => [n.text.toLowerCase(), n]));
    th.needs = texts.map((text) => old.get(text.toLowerCase()) || { id: id('n'), text, done: false, ts: Date.now() });
  }
  _addNeeds(th, texts) {
    const have = new Set((th.needs || []).map((n) => n.text.toLowerCase()));
    let added = 0;
    for (const text of texts) {
      if (!text || have.has(text.toLowerCase()) || th.needs.length >= 12) continue;
      th.needs.push({ id: id('n'), text, done: false, ts: Date.now() });
      have.add(text.toLowerCase());
      added++;
    }
    return added;
  }
  editNeed(tid, patch) {
    const th = this.state.threads[tid];
    if (!th) return null;
    if (patch.text && !patch.id) this._addNeeds(th, [clip(String(patch.text).trim(), 280)]);
    const n = (th.needs || []).find((x) => x.id === patch.id);
    if (n && patch.remove) th.needs = th.needs.filter((x) => x !== n);
    else if (n && patch.done !== undefined) n.done = !!patch.done;
    this.touchThread(th);
    return th;
  }

  // Where a thread's files are, when they are on this Mac (null when another Mac holds them).
  root(th) {
    const m = th.machine && th.machine !== 'any' ? th.machine : this.defaultMachine();
    if (m !== this.hubId) return null;
    return resolveCwd({ cwd: th.cwd || null, threadId: th.id }, this.cfg);
  }
  level(th) { return th.access || this.cfg.access; }

  // ---------------------------------------------------------------- runs ---
  sendMessage(tid, text, opts = {}) {
    if (this.stopped) throw Object.assign(new Error('The hub is restarting. Reconnect before starting work.'), { status: 503 });
    const th = this.state.threads[tid];
    if (!th) throw new Error('No such project');
    const intent = opts.intent === undefined ? 'auto' : opts.intent;
    if (!['auto', 'ask', 'queue', 'replace', 'parallel'].includes(intent)) throw new Error('Choose a valid message intent.');
    text = String(text || '').trim();
    const root = this.root(th);
    const attached = (Array.isArray(opts.files) ? opts.files : []).map(String).filter((f) => root && files.safeJoin(root, f) && fs.existsSync(files.safeJoin(root, f))).slice(0, 20);
    if (!text && !attached.length) throw new Error('Empty message');
    const history = this.messages(tid).slice(-12);
    const msg = this.say(th, 'user', text, { ...(attached.length ? { files: attached } : {}), ...(opts.scheduled ? { scheduled: true } : {}) });
    const run = {
      id: id('r'), threadId: tid, userMessageId: msg.id, request: clip(text || `Attached ${attached.join(', ')}`, 400), status: 'planning', taskIds: [],
      intent, quality: opts.quality || th.quality || this.cfg.quality, lead: structuredClone(th.lead || this.cfg.lead || config.DEFAULTS.lead), editPolicy: th.editPolicy || this.cfg.editPolicy || 'single', createdAt: Date.now(), ...(opts.scheduled ? { scheduled: true } : {}),
      decisionSettings: { ...decisions.DEFAULTS, ...this.cfg.decisions, ...(typeof th.decisions === 'boolean' ? { enabled: th.decisions } : {}) },
      decisions: { version: decisions.VERSION, calls: [], usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, estimatedCost: 0 }, repairs: 0 },
    };
    this.state.runs[run.id] = run;
    const earlier = this._earlier(run);
    if (intent === 'replace') {
      // Cancelling a predecessor pumps the queue. Disarm the whole replaced
      // queue first so no obsolete planner starts between cancellations.
      for (const previous of earlier) this.pendingPlans.delete(previous.id);
      for (const previous of earlier) { previous.replaced = true; this.cancelRun(previous.id); }
    }
    const start = () => {
      if (run.cancelled || this.stopped || this.state.runs[run.id] !== run || this.state.threads[tid] !== th) return;
      run.status = 'planning'; run.waiting = null; this.touchRun(run);
      this._plan(run, th, text, intent === 'queue' ? this.messages(tid).filter((m) => m.id !== msg.id).slice(-12) : history, attached).catch((e) => {
        console.error(e);
        this._finish(run, th, 'failed', `Something went wrong inside Switchboard: ${e.message}`, { error: true });
      });
    };
    if (intent === 'queue' && earlier.length) {
      run.status = 'waiting'; run.waiting = 'earlier work in this project'; run.after = earlier.map((r) => r.id);
      this.pendingPlans.set(run.id, start); this.touchRun(run);
    } else start();
    return { message: msg, run };
  }

  _newTask(run, f, body) {
    const t = {
      id: id('t'), runId: run.id, threadId: run.threadId, role: 'worker', title: 'Task', kind: 'analysis', difficulty: 3, needs: 'none',
      dependsOn: [], status: 'queued', quality: run.quality, createdAt: Date.now(), attempts: [],
      usage: { input: 0, cached: 0, output: 0, cost: 0 }, events: 0, ...f,
    };
    this.state.tasks[t.id] = t;
    this.bodies.set(t.id, { prompt: '', brief: '', result: null, ...body });
    this.dirtyBodies.add(t.id);
    run.taskIds.push(t.id);
    this.touchTask(t);
    this.touchRun(run);
    return t;
  }
  _workers(run) { return run.taskIds.map((i) => this.state.tasks[i]).filter((t) => t && t.role === 'worker'); }
  _active(run) { return !!run && !OVER.includes(run.status); }
  _runBefore(a, b) {
    if (a.id === b.id) return false;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt;
    // Object insertion order is acceptance order, including after JSON reload.
    // Random IDs must not turn same-millisecond requests into circular waits.
    const ids = Object.keys(this.state.runs);
    return ids.indexOf(a.id) < ids.indexOf(b.id);
  }
  _earlier(run) { return Object.values(this.state.runs).filter((r) => r.threadId === run.threadId && this._active(r) && this._runBefore(r, run)); }

  _readyProviders() {
    return Object.keys(LABELS).filter((p) => p !== 'local' && !(this.cfg.disabledProviders || []).includes(p)
      && (p !== 'muse' || (this.cfg.muse && this.cfg.muse.enabled))
      && [...this.machines.values()].some((m) => m.online && m.catalog[p] && m.catalog[p].installed && m.catalog[p].authed));
  }

  // What the lead is told about what workers can do right now.
  _capabilities(th) {
    const L = this.level(th);
    const ready = this._readyProviders();
    const awake = ready.filter((p) => !((this.cooldowns[p] || 0) > Date.now()));
    const who = (what, at) => awake.filter((p) => can(p, what, at)).map((p) => LABELS[p]);
    const lines = [];
    const list = (a) => (a.length ? a.join(', ') : 'none right now');
    lines.push(`This thread's access level: ${ACCESS_NAME[L]}.`);
    if (L === 'read') lines.push('- Workers can read the folder and search the web. Anything that needs "files", "shell" or "system" makes Switchboard ask the user to raise the level for this thread.');
    if (L === 'edit') {
      lines.push(`- "files": workers write inside the working folder. "shell": commands run in a sandbox limited to that folder, with no network (able now: ${list(who('shell', 'edit'))}).`);
      lines.push('- "system" (anything outside the folder, installs, or commands that need the network) requires Full auto; Switchboard asks the user for it when a task needs it.');
    }
    if (L === 'full') lines.push(`- Full auto: workers run commands on this computer, including outside the folder and on the network (able now: ${list(who('system', 'full'))}). ChatGPT always stays inside the folder, so "system" work goes to the others.`);
    lines.push(`Subscriptions ready: ${list(ready.map((p) => LABELS[p]))}.`);
    if (awake.includes('gemini')) lines.push('- Gemini uses the signed-in Antigravity CLI. Its native image generator uses Nano Banana. Image tasks require a ready Gemini provider-tool connection selected for this project (for example Nano Banana images); include its ID in connections with use: "gemini" and needs: "files". If missing, propose that disabled connection for owner review. Ask the worker to return the absolute native generated image path; Switchboard imports supported images into the working folder without shell access. Image generation needs file-edit permission and its own Google quota; model discovery does not verify it. Veo video and music are separate assisted web-app handoffs, not native unattended generation. Never use a Gemini API key or buy AI credits.');
    for (const p of ready) if ((this.cooldowns[p] || 0) > Date.now()) lines.push(`- ${LABELS[p]} is at its usage limit until ${clock(this.cooldowns[p])}; its work goes to the others until then.`);
    lines.push('Workers cannot see chats or memory in the desktop apps. A native plugin is available only through its configured provider and computer.');
    const catalog = this.connectionView().connections;
    const selected = (th.connections || []).map((cid) => catalog.find((c) => c.id === cid) || { id: cid, name: cid, status: 'missing', message: 'Connection was removed.' });
    if (selected.length) lines.push('Connections selected for this project (include their IDs in each task\'s "connections" list):\n' + selected.map((c) => `- ${c.id}: ${c.name}; ${c.kind || 'unknown'}; ${c.status}; ${c.message}${c.account ? ` Account: ${c.account}.` : ''}${c.provider ? ` Provider: ${c.provider}.` : ''}${c.machine ? ` Computer: ${c.machine}.` : ''}${c.keyRef ? ` Environment name: ${c.keyRef}.` : ''}${c.command ? ` Command: ${c.command}.` : ''}${c.app ? ` Handoff use: ${c.app}.` : ''}${th.connectionResources?.[c.id] ? ` Project resource: ${th.connectionResources[c.id]}` : ''}${c.setup ? ` Setup: ${c.setup}` : ''}`).join('\n'));
    else lines.push('No shared connections selected. Service keys and app handoffs need a saved connection selected in Project settings.');
    lines.push('Use only selected, ready connections. For missing setup, add a specific needs_user item pointing to Settings > Connections and Project settings. Never ask for a secret in chat. Saved metadata does not install tools or prove service access. App connections are assisted handoffs: show a brief and wait for a report or pasted reply.');
    const sch = Object.values(this.state.schedules).filter((s) => s.threadId === th.id);
    if (sch.length) lines.push(`Schedules on this project: ${sch.map((s) => `${sched.describe(s)}: "${clip(s.text, 80)}" (${s.enabled ? 'on' : s.proposed ? 'proposed, waiting for the user to turn it on' : 'off'})`).join('; ')}.`);
    lines.push('The dashboard shows the working folder to the user: they can open reports, images, audio and video there, and attach files to a message. Refer to files by their path in the folder.');
    return lines.join('\n');
  }

  decisionStatus() {
    const name = this.cfg.decisions?.keyRef || decisions.DEFAULTS.keyRef;
    try { const credential = config.readDecisionCredential(name); return { keyRef: name, ready: !!credential.value, source: credential.source }; }
    catch { return { keyRef: name, ready: false, error: 'The Decisions credential could not be read.' }; }
  }
  _decisionLive(run, th) {
    return !!run && !this.stopped && !run.cancelled && !OVER.includes(run.status) && this.state.runs[run.id] === run && this.state.threads[th.id] === th;
  }
  _fullRequest(run) {
    return this.messages(run.threadId).find((m) => m.id === run.userMessageId)?.text || run.request;
  }
  async _decision(run, th, stage, input, questions) {
    const settings = run.decisionSettings;
    if (!settings?.enabled || !this._decisionLive(run, th) || run.decisions.unavailable) return null;
    const log = run.decisions;
    if (log.calls.length >= settings.maxCalls) { log.limited = true; this.touchRun(run); return null; }
    const entry = { stage, status: 'pending', startedAt: Date.now() };
    log.calls.push(entry); // reserve before awaiting: simultaneous workers share the cap
    const controller = new AbortController();
    if (!this.decisionControllers.has(run.id)) this.decisionControllers.set(run.id, new Set());
    const controllers = this.decisionControllers.get(run.id);
    controllers.add(controller);
    this.touchRun(run);
    try {
      const key = config.readDecisionCredential(settings.keyRef).value;
      if (!key) { log.unavailable = true; throw new Error('The Decisions key is not configured. Existing workflow retained.'); }
      entry.apiRequested = true;
      const result = await decisions.request({ key, input: JSON.stringify(input), questions, signal: controller.signal, timeoutSeconds: settings.timeoutSeconds }, this.decisionFetch);
      entry.status = controller.signal.aborted ? 'cancelled' : 'done'; entry.usage = result.usage; entry.answers = result.answers;
      if (result.usage) for (const [k, v] of Object.entries(result.usage)) log.usage[k] += v;
      else log.unknownUsage = (log.unknownUsage || 0) + 1;
      return this._decisionLive(run, th) ? result.answers : null;
    } catch (e) {
      if (entry.apiRequested) log.unknownUsage = (log.unknownUsage || 0) + 1;
      entry.status = controller.signal.aborted ? 'cancelled' : 'fallback';
      entry.error = e.message.startsWith('The Decisions key') || e.message.startsWith('Decision') ? e.message : 'Decisions unavailable; existing workflow retained.';
      return null;
    } finally {
      entry.ms = Date.now() - entry.startedAt;
      controllers.delete(controller);
      if (!controllers.size) this.decisionControllers.delete(run.id);
      this.touchRun(run);
    }
  }
  async _decisionHistory(run, th, text, history) {
    if (!run.decisionSettings?.enabled) return history;
    // Preserve every user turn and the two newest messages. Only old assistant
    // material judged clearly irrelevant can leave this copy of the context.
    const candidates = history.slice(0, -2).filter((m) => m.role !== 'user' && m.text.length <= 3000 && m.kind !== 'approval' && !m.approval && !m.scheduleId && !m.next && !m.options?.length && !m.report);
    const prior = Object.values(this.state.tasks).filter((t) => t.threadId === th.id && t.role === 'worker' && t.status === 'done' && t.session).slice(-8);
    if (!candidates.length && !prior.length) return history;
    const answers = await this._decision(run, th, 'context', { request: decisions.bounded(text, 12000), goal: th.goal, notes: th.notes, earlierWorkers: prior.map((t) => ({ ref: t.ref, title: t.title })), history: candidates.map((m, i) => ({ index: i, text: m.text })) }, decisions.planningQuestions(candidates));
    if (!answers) return history;
    const drop = new Set(candidates.filter((m, i) => answers[`history_${i}`]?.probability <= 0.05));
    run.decisions.contextMessagesOmitted = drop.size;
    if (answers.work_mode?.confidence >= 0.9) run.decisionHint = answers.work_mode.choice;
    this.touchRun(run);
    return history.filter((m) => !drop.has(m));
  }
  async _decisionWorker(t, run, th) {
    if (!run?.decisionSettings?.enabled || t.role !== 'worker' || t.pmApply || t.isRepair || t.kind === 'review') return;
    const answers = await this._decision(run, th, 'routing', { request: decisions.bounded(this._fullRequest(run), 10000), goal: th.goal, task: { title: t.title, brief: decisions.bounded(this.body(t.id).brief, 16000), criteria: t.criteria, kind: t.kind, difficulty: t.difficulty, needs: t.needs }, quality: t.quality }, decisions.workerQuestions());
    if (!answers || !this._decisionLive(run, th)) return;
    t.decisionAdvice = answers;
    if (!t.pin && ['analysis', 'quick'].includes(t.kind) && answers.kind?.confidence >= 0.9) t.decisionKind = answers.kind.choice;
    // Keep explicit provider/model/effort choices and review routing authoritative.
    // A conservative ceiling converts the API's zero-based fractional score.
    if (!t.pin && answers.difficulty?.confidence >= 0.9) {
      const rated = Math.min(5, Math.ceil(answers.difficulty.score) + 1);
      t.decisionDifficulty = Math.max(t.difficulty - 1, rated);
      if (['code', 'research'].includes(t.kind)) t.decisionDifficulty = Math.max(t.difficulty, t.decisionDifficulty);
    }
    this.touchTask(t);
  }
  async _decisionCompletion(run, th, tasks, deliveredResult) {
    if (!run.decisionSettings?.enabled) return false;
    const direct = typeof deliveredResult === 'string';
    const signature = crypto.createHash('sha256').update(JSON.stringify({ tasks: tasks.map((t) => [t.id, t.endedAt, this.body(t.id).result]), ...(direct ? { deliveredResult, sourceContext: run.decisionContext } : {}) })).digest('hex');
    if (run.assessment?.signature === signature) return false;
    const criteria = run.successCriteria?.length ? run.successCriteria : [decisions.bounded(this._fullRequest(run), 500)];
    const candidates = tasks.filter((t) => t.role === 'worker' && t.status === 'done' && t.machine === this.hubId && !t.app && !t.proposal && !t.pmApply && !(t.connections || []).length && t.needs !== 'system' && this.level(th) !== 'full' && !tasks.some((o) => o.dependsOn.includes(t.id)));
    const room = Math.floor(32000 / Math.max(1, tasks.length));
    const evidence = tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, error: t.error, repairOf: t.repairOf, result: decisions.bounded(direct ? deliveredResult : this.body(t.id).result, room), ...(direct ? { resultSource: 'delivered-answer' } : {}), shortened: String((direct ? deliveredResult : this.body(t.id).result) || '').length > room, toolEvidence: decisions.completionEvidence(this.taskEvents(t.id), Math.min(6000, Math.floor(24000 / Math.max(1, tasks.length)))), blocked: t.blocked || 0 }));
    const answers = await this._decision(run, th, 'completion', { request: decisions.bounded(this._fullRequest(run), 10000), goal: th.goal, criteria, tasks: evidence, ...(direct ? { sourceContext: run.decisionContext || { unavailable: true, messages: [], shortened: true } } : {}), reviewRecommended: tasks.some((t) => t.decisionAdvice?.independent_review?.probability >= 0.9) }, decisions.completionQuestions(criteria, candidates));
    if (!this._decisionLive(run, th)) return false;
    if (!answers) { run.assessment = { signature, status: 'unavailable', criteria: [] }; this.touchRun(run); return false; }
    const checks = criteria.map((text, i) => ({ text, probability: answers[`criterion_${i}`]?.probability ?? null }));
    const action = answers.next_action;
    const supported = checks.every((c) => c.probability !== null && c.probability >= 0.85) && action?.choice === 'accept' && action.confidence >= 0.85;
    run.assessment = { signature, status: supported ? 'supported' : 'needs-review', criteria: checks, action: action?.choice || 'review', confidence: action?.confidence ?? null };
    this.touchRun(run);
    const target = candidates.find((t) => t.id === answers.repair_target?.choice);
    const unchanged = target?.isRepair && this.body(target.id).result === this.body(target.repairOf).result;
    const failures = checks.filter((c) => c.probability !== null && c.probability < 0.5);
    const canRepair = !supported && failures.length && action?.choice === 'repair' && action.confidence >= 0.9 && answers.repair_target?.confidence >= 0.9 && target && !unchanged && !evidence.some((e) => e.shortened) && tasks.every((t) => t.status === 'done') && run.decisions.repairs < run.decisionSettings.maxRepairs;
    if (!canRepair) return false;
    run.decisions.repairs++;
    const repair = this._newTask(run, { title: `Focused correction: ${target.title}`, ref: `w${++th.seq}`, kind: target.kind, difficulty: target.difficulty, quality: target.quality, needs: target.needs, needsFiles: target.needsFiles, connections: [], dependsOn: [target.id], continueOf: target.id, isRepair: true, repairOf: target.id, criteria: failures.map((c) => c.text), ...(target.pin ? { pin: structuredClone(target.pin) } : {}), ...(target.use ? { use: target.use } : {}) }, { brief: `${this.body(target.id).brief}\n\nA completion assessment found these requirements unsupported:\n${failures.map((c) => `- ${c.text}`).join('\n')}\nInspect the actual current work, correct only these omissions and verify them. Preserve unrelated work. Do not publish, send messages, spend money, change accounts or perform external actions. If evidence is missing for such an action, report the gap. Report verification evidence and remaining limitations.` });
    run.status = 'working'; delete run.assessment;
    if (!this._requestAccess(run, th, [repair])) this._pump(run);
    return true;
  }

  async _finishDirect(run, th, task, text, extra = {}) {
    if (run.decisionSettings?.enabled) {
      await this._decisionCompletion(run, th, [task], text);
      if (!this._decisionLive(run, th)) {
        if (run.cancelled) this._finish(run, th, 'cancelled', 'Stopped.');
        return;
      }
    }
    return this._finish(run, th, 'done', text, extra);
  }

  _leadPrompt(th, run, text, history, attached) {
    const parts = [];
    const profile = config.loadProfile();
    if (profile) parts.push(`# Shared context\n${profile}`);
    const brief = [];
    if (th.goal) brief.push(`Goal: ${th.goal}`);
    if (th.notes) brief.push(`Your notes so far:\n${th.notes}`);
    if (th.needs && th.needs.length) brief.push(`Waiting on the user:\n${th.needs.map((n) => `- [${n.done ? 'x' : ' '}] ${n.text}${n.done ? ' (the user says this is done)' : ''}`).join('\n')}`);
    if (brief.length) parts.push(`# This thread\n${brief.join('\n\n')}`);
    if (run.decisionHint) parts.push(`A narrow decision check suggests ${run.decisionHint === 'follow_up' ? 'this may continue existing work; consider the earlier worker and its existing output' : run.decisionHint === 'unclear' ? 'the request may need clarification' : 'this may be new work'}. Check this hint against the user message; explicit user intent and current evidence take precedence.`);
    parts.push(`# Capabilities\n${this._capabilities(th)}`);
    if (run.editPolicy === 'manager') parts.push('Only the Project Manager may edit files. Workers with modifying tasks prepare read-only proposals; Switchboard then has you apply and verify each proposal before dependent tasks start. Plan ordinary dependencies and accurately label files, shell and system needs.');

    const root = this.root(th);
    let folder = th.cwd || '(a fresh folder made for this thread)';
    if (root) folder += `\nFiles, newest first:\n${fs.existsSync(root) ? files.digest(root, 60) : '(empty)'}`;
    else folder += '\n(The folder is on another computer, so its files are not listed here.)';
    parts.push(`# Working folder\n${folder}`);

    const busy = this._earlier(run);
    if (busy.length) {
      parts.push(`# Work in progress in this thread\n${busy.map((r) => {
        const ws = this._workers(r).map((t) => `[${t.status === 'running' ? `running ${mmss(Date.now() - (t.startedAt || Date.now()))}${t.provider ? `, ${LABELS[t.provider]}` : ''}` : t.status === 'handoff' ? `waiting for the user to hand it to the ${(t.handoff || {}).name || ''} app` : t.status}] ${t.title}`);
        return `- "${clip(r.request, 160)}" · ${r.status} · started ${files.ago(r.createdAt)}${ws.length ? ` · ${ws.join('; ')}` : ''}`;
      }).join('\n')}`);
    }
    const prior = Object.values(this.state.tasks).filter((t) => t.threadId === th.id && t.role === 'worker' && t.ref && t.session && t.status === 'done' && t.runId !== run.id)
      .sort((a, b) => b.endedAt - a.endedAt).slice(0, 8);
    if (prior.length) parts.push(`# Earlier workers (ids for "continue")\n${prior.map((t) => `- ${t.ref} · ${t.title} · ${LABELS[t.provider]} · finished ${files.ago(t.endedAt)}${t.report ? ` · result saved at ${t.report}` : ''}`).join('\n')}`);

    const convo = history.map((m) => {
      const who = m.role === 'user' ? (m.scheduled ? 'Schedule' : 'User') : 'Project Manager';
      const max = m.role === 'user' ? 3000 : 1500;
      const body = m.text.length > max ? `${m.text.slice(0, max - 400)} [...] ${m.text.slice(-400)}` : m.text;
      const tail = [m.report ? `(full result saved at ${m.report})` : '', m.next ? `(next step you proposed: ${m.next})` : '', m.options && m.options.length ? `(options you offered: ${m.options.join(' | ')})` : ''].filter(Boolean).join(' ');
      return `${who}: ${body}${tail ? ` ${tail}` : ''}`;
    }).join('\n\n');
    // A thread that has a past but no notes yet (carried over from an older version, say):
    // show more of that past once, so the lead can write the notes it will rely on from now on.
    if (!th.notes && history.length) {
      const all = this.messages(th.id);
      const first = all.indexOf(history[0]);
      const older = first > 0 ? all.slice(Math.max(0, first - 40), first) : [];
      if (older.length) {
        let room = 14000;
        const lines = [];
        for (const m of older.reverse()) {          // newest first, so the most recent survive the cut
          const line = `${m.role === 'user' ? 'User' : 'Project Manager'}: ${clip(String(m.text).replace(/\s+/g, ' '), m.role === 'user' ? 600 : 420)}`;
          if ((room -= line.length) < 0) break;
          lines.unshift(line);
        }
        parts.push(`# Earlier in this thread, condensed\nYou have no notes for this thread yet. Read this, then set "goal" and "notes" in your reply so the next request starts from them.\n${lines.join('\n')}`);
      }
    }
    if (convo) parts.push(`# Conversation so far\n${convo}`);
    if (attached.length) parts.push(`# Files the user attached to this message\n${attached.map((f) => `- ${f}`).join('\n')}`);
    parts.push(run.scheduled
      ? `# A scheduled message\nThis was sent automatically by a schedule the user set up; they are probably not watching. Do the work without asking questions, and make the result easy to act on later.\n${text}`
      : `# The user's new message\n${text || '(no text; see the attached files)'}`);
    if (run.intent === 'ask') parts.push('This is an answer-only question about the current work. Do not start, stop, replace or schedule work; do not change project setup, notes, goal, profile or reminders. Return an informative reply with tasks:[], in_flight:"keep" and no other action fields.');
    else if (run.intent && run.intent !== 'auto') parts.push(`The user explicitly chose message intent "${run.intent}". Switchboard enforces it; do not infer a different stop/queue decision.`);
    parts.push('Respond with the JSON object only.');
    return parts.join('\n\n');
  }

  async _plan(run, th, text, history, attached) {
    const sourceContext = run.decisionSettings?.enabled ? decisions.completionContext(history) : null;
    if (run.decisionSettings?.enabled) history = await this._decisionHistory(run, th, text, history);
    if (!this._decisionLive(run, th)) {
      if (run.cancelled) this._finish(run, th, 'cancelled', 'Stopped.');
      return;
    }
    const prompt = this._leadPrompt(th, run, text, history, attached);
    const lead = this._newTask(run, { role: 'lead', title: 'Project Manager · planning', kind: 'plan', difficulty: 3, sys: 'lead', scratch: true }, { prompt });
    await this._runTask(lead);
    if (this.stopped || this.state.runs[run.id] !== run || this.state.threads[th.id] !== th) return;
    if (run.cancelled) return this._finish(run, th, 'cancelled', run.replaced ? `Stopped "${clip(run.request, 120)}" because a newer message replaces it.` : 'Stopped.');
    if (lead.status !== 'done') {
      return this._finish(run, th, 'failed', `I couldn't get started: ${lead.error || 'no connection answered'}.\n\nCheck Models & tools: each connection needs to be installed and signed in on at least one computer.`, { error: true });
    }
    let planningTask = lead;
    let plan = parsePlan(this.body(lead.id).result);
    // Explain the protocol mismatch; valid deliverable JSON is not a plan.
    if (plan.invalid) {
      const reason = plan.invalidReason === 'schema'
        ? 'Your previous response contains JSON but is missing or has invalid Switchboard control fields.'
        : 'Your previous response could not be read as JSON.';
      const again = this._newTask(run, { role: 'lead', title: 'Project Manager · planning (second try)', kind: 'plan', difficulty: 3, sys: 'lead', scratch: true },
        { prompt: `${prompt}\n\n${reason} Return one outer JSON object with "reply" as a string and "tasks" as an array, with no code fence or surrounding prose. The user's requested output format applies inside "reply", not to the outer object. For an already complete answer, preserve its content in "reply" and use "tasks": []; escape quotes and newlines. For example: ${JSON.stringify({ reply: '{"status":"ready"}', tasks: [] })}. If work remains, use the task schema from your instructions. Do not invent worker tasks merely to reformat an answer.` });
      await this._runTask(again);
      if (this.stopped || this.state.runs[run.id] !== run || this.state.threads[th.id] !== th) return;
      if (run.cancelled) return this._finish(run, th, 'cancelled', 'Stopped.');
      const second = again.status === 'done' ? parsePlan(this.body(again.id).result) : null;
      if (!second || second.invalid) return this._finish(run, th, 'failed', 'The Project Manager’s plan could not be read. No worker tasks were started for this request. Try sending the request again; the original output is available in the planning task details.', { error: true, failureKind: 'invalid-plan' });
      plan = second;
      planningTask = again;
    }

    run.successCriteria = plan.successCriteria;
    if (sourceContext && (run.intent === 'ask' || !plan.tasks.length)) run.decisionContext = sourceContext;
    if (run.intent === 'ask') return this._finishDirect(run, th, planningTask, plan.reply || 'No answer was returned. Existing work is unchanged.', { answerOnly: true });

    if (!th.titled && plan.title) { th.title = clip(plan.title, 60); th.titled = true; }
    if (plan.goal) th.goal = plan.goal;
    if (plan.notes) th.notes = plan.notes;
    if (plan.needsUser) this._setNeeds(th, plan.needsUser);
    this._registerConnectionRequests(plan, th);
    if (plan.remember && config.appendProfile(plan.remember)) this.send('profile', { profile: config.loadProfile() });
    const extra = {};
    if (plan.schedule) extra.scheduleId = this.createSchedule({ ...plan.schedule, threadId: th.id, enabled: false, proposed: true }).id;
    this.touchThread(th);

    const busy = this._earlier(run);
    if (busy.length && (!run.intent || run.intent === 'auto') && plan.inFlight === 'stop') {
      for (const r of busy) this.pendingPlans.delete(r.id);
      for (const r of busy) { r.replaced = true; this.cancelRun(r.id); }
    } else if (busy.length && (!run.intent || run.intent === 'auto') && plan.inFlight === 'after') run.after = busy.map((r) => r.id);

    if (!plan.tasks.length) {
      return this._finishDirect(run, th, planningTask, plan.reply || 'The Project Manager returned no answer and planned no worker tasks. Please try again.', { ...extra, ...(plan.next ? { next: plan.next } : {}), ...(plan.options.length ? { options: plan.options } : {}) });
    }

    this.say(th, 'lead', plan.reply || `Delegating ${plan.tasks.length} task${plan.tasks.length > 1 ? 's' : ''}.`, { runId: run.id, kind: 'plan', ...extra });
    run.synthesize = plan.synthesize;
    const map = {};
    const made = [];
    for (const p of plan.tasks) {
      const from = p.continues && Object.values(this.state.tasks).find((t) => t.threadId === th.id && t.ref === p.continues && t.session);
      const t = this._newTask(run, {
        title: clip(p.title, 90), kind: p.kind, difficulty: p.difficulty, criteria: p.criteria, connections: p.connections, needs: p.needs, needsFiles: p.needsFiles, planDeps: p.dependsOn,
        ref: `w${++th.seq}`, ...(p.use ? { use: p.use } : {}), ...(p.app ? { app: p.app } : {}), ...(from ? { continueOf: from.id } : {}),
      }, { brief: p.prompt });
      made.push(t);
      if (run.editPolicy === 'manager' && p.needs !== 'none' && !p.app) {
        t.proposal = true;
        delete t.continueOf; // never resume a session that previously had write access
        const apply = this._newTask(run, {
          title: clip(`Project Manager · Apply and verify: ${p.title}`, 120), kind: p.kind, difficulty: p.difficulty,
          pmApply: true, proposalId: t.id, connections: p.connections, needs: p.needs, needsFiles: p.needsFiles,
          dependsOn: [t.id], ref: `w${++th.seq}`, ...(p.use ? { use: p.use } : {}),
        }, { brief: p.prompt });
        made.push(apply);
        map[p.id] = apply.id;
      } else map[p.id] = t.id;
    }
    for (const t of made) {
      if (!t.pmApply) t.dependsOn = (t.planDeps || []).map((d) => map[d]).filter((d) => d && d !== t.id);
      delete t.planDeps;
    }

    if (this._requestAccess(run, th, made)) return;
    run.status = 'working';
    this.touchRun(run);
    this._pump(run);
  }

  // Planning and retries ask for the selected connection's real permissions.
  _requestAccess(run, th, tasks) {
    const have = this.level(th);
    let want = have;
    const why = [];
    for (const t of tasks) {
      if (t.proposal) continue;
      if (t.app) continue;          // a hand-off runs in the user's own app, under that app's own permissions
      const scope = this._taskConnections(t, th);
      // Missing setup should fail with setup guidance, without asking for more
      // access first. A selected connection can require a different access
      // level from other providers available on this Mac.
      if (scope.error) continue;
      let need = t.needs === 'system' ? 'full' : t.needs === 'shell' ? (this._readyProviders().some((p) => can(p, 'shell', 'edit')) ? 'edit' : 'full') : t.needs === 'files' ? 'edit' : 'read';
      if (scope.records.length && t.needs !== 'none') {
        need = ORDER.find((access) => !route({
          kind: t.kind, difficulty: t.difficulty, needs: t.needs, access, strictRead: access === 'read',
          machine: scope.machine, connection: { machine: scope.machine, provider: scope.provider }, lead: t.pmApply ? run.lead : null,
        }, this._ctx()).none);
        if (!need) { this._connectionBlocked(t, th, 'The selected connection cannot run this task on its configured provider and computer at any supported access level. Review its provider, sign-in and setup, then retry.'); continue; }
      }
      if (ORDER.indexOf(need) > ORDER.indexOf(have)) why.push(t.title);
      if (ORDER.indexOf(need) > ORDER.indexOf(want)) want = need;
    }
    if (want !== have) {
      run.status = 'waiting';
      run.approval = { id: id('approval'), want, have, tasks: why };
      this.touchRun(run);
      const what = want === 'full'
        ? 'run commands on this computer outside the project\'s folder, with network access'
        : 'write files in the project\'s folder and run commands inside it';
      this.say(th, 'lead', `**This needs ${ACCESS_NAME[want]} in this project.** ${why.map((x) => `"${x}"`).join(' and ')} ${why.length > 1 ? 'have' : 'has'} to ${what}. The project is set to ${ACCESS_NAME[have]}.`, { runId: run.id, kind: 'approval', approval: { id: run.approval.id, want, have } });
      this._notify(th, `Needs your OK: ${ACCESS_NAME[want]}`, why.join(', '));
      return true;
    }
    return false;
  }

  // The user's answer to "this needs more access": allow it for the thread, run with what the thread has, or cancel.
  approve(runId, choice, approvalId) {
    const run = this.state.runs[runId];
    const th = run && this.state.threads[run.threadId];
    if (!run || !th || run.status !== 'waiting' || run.cancelled || !run.approval || run.approval.choice || run.approval.expired || (approvalId !== undefined && approvalId !== run.approval.id)) return null;
    const msg = this.messages(th.id).filter((m) => m.runId === runId && m.kind === 'approval').at(-1);
    run.approval.choice = choice === 'allow' ? 'allow' : choice === 'cancel' ? 'cancel' : 'limited';
    if (msg) { msg.approval = { ...msg.approval, choice: run.approval.choice }; this.touchMsg(th, msg); }
    if (run.approval.choice === 'cancel') { this.cancelRun(runId); return run; }
    if (run.approval.choice === 'allow') { th.access = run.approval.want; this.touchThread(th); }
    run.status = 'working';
    this.touchRun(run);
    this._pump(run);
    return run;
  }

  _folderKey(th) {
    const machine = th.machine && th.machine !== 'any' ? th.machine : th.cwd ? this.defaultMachine() : th.machine || '';
    if (machine === this.hubId || (!machine && !th.cwd)) {
      const folder = resolveCwd({ cwd: th.cwd, threadId: th.id }, this.cfg);
      // An inaccessible/broken folder must fail the task in the runner, not
      // throw out of the scheduler while it compares pending runs.
      try { return `${this.hubId}:${canonicalFolder(folder)}`; }
      catch { return `${this.hubId}:${path.resolve(folder)}`; }
    }
    return th.cwd ? `${machine}:dir:${path.normalize(th.cwd).replace(/\/+$/, '')}` : `${machine}:thread:${th.id}`;
  }
  _editPolicy(run) { return run?.editPolicy || this.cfg.editPolicy || 'single'; }
  _executionEditPolicy(run, th) {
    const policy = this._editPolicy(run);
    if (policy !== 'parallel') return policy;
    const key = this._folderKey(th);
    // An explicit parallel override cannot weaken another active project's
    // stricter setting for the same folder, even while its workers only read.
    return Object.values(this.state.runs).some((other) => other !== run && this._active(other) && this._editPolicy(other) !== 'parallel'
      && this.state.threads[other.threadId] && this._folderKey(this.state.threads[other.threadId]) === key) ? 'single' : policy;
  }
  // Two runs writing in one folder at once trip over each other: a later run's
  // writers wait for the writers of runs that came before it.
  _folderBusy(run, th) {
    const key = this._folderKey(th);
    for (const r of Object.values(this.state.runs)) {
      if (!this._active(r) || !this._runBefore(r, run)) continue;
      const rt = this.state.threads[r.threadId];
      if (!rt || this._folderKey(rt) !== key) continue;
      if (this._editPolicy(run) === 'parallel' && this._editPolicy(r) === 'parallel') continue;
      if (this._workers(r).some((t) => !t.proposal && t.needs !== 'none' && (t.status === 'running' || t.status === 'queued'))) return true;
    }
    return false;
  }

  _pump(run) {
    if (this.stopped) return;
    if (run.status !== 'working') return;
    const th = this.state.threads[run.threadId];
    const tasks = this._workers(run);
    const hold = (t, why) => { if (t.waiting !== why) { t.waiting = why; this.touchTask(t); } };
    const held = run.after && run.after.some((rid) => this._active(this.state.runs[rid]));
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of tasks) {
        if (t.status !== 'queued' || this.slotWaiters.has(t.id) || this.slots.has(t.id)) continue;
        const deps = t.dependsOn.map((d) => this.state.tasks[d]).filter(Boolean);
        if (run.cancelled) { t.status = 'cancelled'; t.waiting = null; t.endedAt = Date.now(); this.touchTask(t); changed = true; continue; }
        if (deps.some((d) => ['failed', 'cancelled', 'skipped'].includes(d.status))) {
          t.status = 'skipped'; t.waiting = null; t.error = 'A task this one depends on did not finish'; t.endedAt = Date.now(); this.touchTask(t); changed = true; continue;
        }
        if (held) { hold(t, 'earlier work in this project'); continue; }
        if (!deps.every((d) => d.status === 'done')) continue;
        if (t.app) {
          if (this._editPolicy(run) === 'manager' && t.needs !== 'none') {
            this._connectionBlocked(t, th, 'Only the Project Manager may edit this project. An external app handoff cannot enforce that rule; use a Project Manager task or change the editor setting.');
          } else this._handOff(t);
          changed = true; continue;
        } // a handoff waits on you, so it takes no slot
        if (th && !t.proposal && t.needs !== 'none' && this._folderBusy(run, th)) { hold(t, 'earlier work in this folder'); continue; }
        if (!this._hasSlot() || this.slotWaiters.size) { hold(t, 'a free slot'); continue; }
        t.waiting = null;
        this._launch(t, run);
        changed = true;
      }
    }
    const open = tasks.filter((t) => !TERMINAL.includes(t.status));
    if (!open.length) return void this._wrapUp(run);
    // Nothing running and nothing startable: a dependency loop in the plan.
    if (!open.some((t) => t.status === 'running' || t.status === 'handoff') && open.every((t) => t.dependsOn.some((d) => open.includes(this.state.tasks[d])))) {
      for (const t of open) { t.status = 'skipped'; t.error = 'The plan had a dependency loop'; this.touchTask(t); }
      this._wrapUp(run);
    }
  }
  _pumpAll() {
    if (this.stopped) return;
    for (const [id, start] of this.pendingPlans) {
      const r = this.state.runs[id];
      if (!r || r.cancelled || OVER.includes(r.status)) { this.pendingPlans.delete(id); continue; }
      if (!(r.after || []).some((prior) => this._active(this.state.runs[prior]))) { this.pendingPlans.delete(id); start(); }
    }
    this._drainSlots();
    for (const r of Object.values(this.state.runs)) if (r.status === 'working') this._pump(r);
  }

  // ----------------------------------------------------------- hand-offs ---
  // A step for an app you run yourself (the Muse app, say). Nothing can start
  // that app working, so the task waits with its brief ready to paste, until the
  // app's report lands in the thread's folder or you say it is done.
  _handOff(t) {
    const th = this.state.threads[t.threadId] || {};
    const scope = this._taskConnections(t, th);
    if (scope.error) { this._connectionBlocked(t, th, scope.error); return; }
    const target = handoff.TARGETS[t.app] || { name: 'your' };
    const root = th.id ? this.root(th) : null;
    const attempt = id('handoff');
    let report = null;
    if (root) {
      try {
        const dir = path.join(root, 'handoffs');
        fs.mkdirSync(dir, { recursive: true });
        report = path.join('handoffs', files.uniqueName(dir, `${t.ref || t.id}-${files.slug(t.title, 40)}-${attempt}.md`));
      } catch { report = null; }
    }
    const deps = t.dependsOn.map((d) => this.state.tasks[d]).filter(Boolean);
    const parts = [String(this.body(t.id).brief || t.title).trim()];
    for (const c of scope.records) parts.push(`Connection: ${c.name}${c.account ? `; intended account: ${c.account}` : ''}.${th.connectionResources?.[c.id] ? ` Project resource: ${th.connectionResources[c.id]}` : ''} Verify the intended account before acting.`);
    if (deps.length) parts.push(`Background from the steps before this one:\n\n${deps.map((d) => `${d.title}:\n${trim(this.body(d.id).result, 6000, d.report && root ? path.join(root, d.report) : '')}`).join('\n\n')}`);
    if (root) parts.push(`Files for this are in this folder on the computer: ${root}`);
    parts.push(report
      ? `When you are done, save a short report of what you did, with any links, IDs or errors, as a text file at exactly this path:\n${path.join(root, report)}`
      : 'When you are done, give me a short report of what you did, with any links, IDs or errors, that I can copy.');
    Object.assign(t, {
      status: 'handoff', startedAt: Date.now(), endedAt: null, error: null, waiting: null, provider: null, model: null, effort: null,
      handoff: { app: t.app, name: target.name, attempt, report, at: Date.now(), connectionScope: this._connectionSignature(scope.records, th) },
      reason: `A step for the ${target.name} app, which only you can start: paste the brief into it, and its report comes back here`,
    });
    this.setBody(t, { prompt: parts.join('\n\n'), result: null });
    this._event(t, { t: 'note', text: `Waiting for you to hand this to the ${target.name} app`, ts: Date.now() });
    this.touchTask(t);
    this._notify(th, `Needs you: a step for the ${target.name} app`, t.title);
  }
  // What the dashboard's hand-off buttons do: open the app with the brief copied, take the reply, or skip the step.
  handOffAction(taskId, action, text, onHub) {
    const t = this.state.tasks[taskId];
    if (!t || t.status !== 'handoff') return null;
    if (action === 'open') {
      const scope = this._taskConnections(t, this.state.threads[t.threadId] || {});
      if (scope.error) throw Object.assign(new Error(scope.error), { status: 409 });
      if (t.handoff?.connectionScope !== this._connectionSignature(scope.records, this.state.threads[t.threadId] || {})) throw Object.assign(new Error('The handoff account or project resource changed after this brief was prepared. Skip this handoff and run it again to prepare a fresh brief.'), { status: 409 });
      t.handoff = { ...t.handoff, openedAt: Date.now() };
      this.touchTask(t);
      const prompt = this.body(t.id).prompt;
      return { ok: true, prompt, opened: onHub ? handoff.open(t.app, prompt) : false };
    }
    if (action === 'skip') {
      Object.assign(t, { status: 'skipped', error: 'You skipped this step', endedAt: Date.now() });
      this.touchTask(t);
      this._pumpAll();
      return { ok: true };
    }
    if (action === 'done') { this._handBack(t, String(text || '')); return { ok: true }; }
    return null;
  }
  _handBack(t, text, fromFile) {
    const th = this.state.threads[t.threadId] || {};
    const root = th.id ? this.root(th) : null;
    const h = t.handoff || {};
    text = String(text || '').trim();
    if (!text && root && h.report) { try { text = fs.readFileSync(path.join(root, h.report), 'utf8').slice(0, 400000).trim(); fromFile = !!text; } catch {} }
    Object.assign(t, { status: 'done', endedAt: Date.now(), error: null });
    if (fromFile && h.report) t.report = h.report;
    this.setBody(t, { result: text || `Done in the ${h.name || ''} app. No report was given.` });
    this._resolveConnectionNeeds(t, th);
    if (!fromFile) this._saveReport(t, th, text, !!root);
    this._event(t, { t: 'note', text: fromFile ? `The ${h.name} app's report arrived` : 'You marked this step done', ts: Date.now() });
    this.touchTask(t);
    this._pumpAll();
  }
  _checkHandOffs(now = Date.now()) {
    for (const t of Object.values(this.state.tasks)) {
      if (t.status !== 'handoff') continue;
      const th = this.state.threads[t.threadId];
      const root = th && this.root(th);
      const h = t.handoff || {};
      if (root && h.report) {
        try {
          const file = path.join(root, h.report);
          const st = fs.statSync(file);
          // A report that has stopped changing: the app has finished writing it.
          if (st.isFile() && st.size > 0 && now - st.mtimeMs > 4000) { this._handBack(t, fs.readFileSync(file, 'utf8').slice(0, 400000), true); continue; }
        } catch {}
      }
      if (now - (t.startedAt || now) > 48 * 3600000) {
        Object.assign(t, { status: 'skipped', error: `Nobody handed this to the ${h.name || ''} app within two days`, endedAt: now });
        this.touchTask(t);
        this._pumpAll();
      }
    }
  }

  // The access a task actually runs with: thinking and research are always
  // read-only; anything that writes gets the thread's level.
  _jobAccess(th, t) {
    if (t.role !== 'worker') return 'none';
    if (t.proposal) return 'read';
    return t.needs === 'none' ? 'read' : this.level(th);
  }

  _workerPrompt(t, th, takingOver) {
    const b = this.body(t.id);
    const access = this._jobAccess(th, t);
    const parts = [`${t.pmApply ? 'You are the Project Manager in Switchboard, applying and verifying a worker proposal for the user.' : WORKER_PREAMBLE}\n- ${ACCESS_NOTE[access] || ACCESS_NOTE.read}`];
    const scope = this._taskConnections(t, th);
    const keys = !t.proposal && !scope.error && ['shell', 'system'].includes(t.needs) ? scope.keyRefs : [];
    if (!scope.error && scope.records.length) parts.push('# Connections for this task\n' + scope.records.map((c) => `${c.name} (${c.id})${c.account ? `; intended account: ${c.account}` : ''}${c.command ? `; command: ${c.command}` : ''}${th.connectionResources?.[c.id] ? `; project resource: ${th.connectionResources[c.id]}` : ''}. ${c.message}`).join('\n') + '\nUse only these connections and verify the intended account/resource before acting. Native provider logins retain their own permissions.');
    if (keys.length) parts[0] += `\n- These keys are set as environment variables for your commands: ${keys.join(', ')}. Read them from the environment in code; never print or write them out.`;
    const ctx = [th.goal ? `Goal of the project this belongs to: ${th.goal}` : '', th.notes ? `The Project Manager's notes:\n${th.notes}` : ''].filter(Boolean);
    if (ctx.length) parts.push(`# Project context\n${ctx.join('\n\n')}`);
    parts.push(`# Task: ${t.title}\n${b.brief}`);
    if (t.criteria?.length) parts.push(`# Done when\n${t.criteria.map((c) => `- ${c}`).join('\n')}`);
    if (t.proposal) parts.push('# Read-only proposal\nOnly the Project Manager may make changes. Inspect the current files and return a concrete proposed patch or precise edits, necessary commands and verification steps. Do not write files, run modifying commands, or claim the changes are applied. The Project Manager applies this proposal before dependent work starts.');
    if (t.pmApply) parts.push('# Project Manager application and verification\nYou are the Project Manager applying the proposal below. Read the current files again, assess the proposal against the original task, preserve unrelated changes, then apply the necessary changes within the granted access. Run appropriate verification. Report actual changes and check results, including anything that could not be completed. A proposal is not evidence that work was applied.');
    const deps = t.dependsOn.map((d) => this.state.tasks[d]).filter(Boolean);
    if (deps.length) {
      parts.push(`# Results from earlier tasks\n${deps.map((d) => `## ${d.title}${d.report ? ` (complete text saved at ${d.report})` : ''}\n${trim(this.body(d.id).result, DEP_MAX, d.report)}`).join('\n\n')}`);
    }
    // A follow-up that could not go back to the same agent: say what that agent reported.
    const from = takingOver && t.continueOf && this.state.tasks[t.continueOf];
    if (from) parts.push(`# The earlier work this follows up on\nA different agent did "${from.title}" and is not available to continue, so you are picking it up. What it reported${from.report ? ` (complete text saved at ${from.report})` : ''}:\n\n${trim(this.body(from.id).result, 12000, from.report)}`);
    if (b.handoff) parts.push(`# An earlier attempt at this task\n${b.handoff}`);
    return parts.join('\n\n');
  }
  _launch(t, run) {
    const th = this.state.threads[t.threadId] || {};
    const deps = t.dependsOn.map((d) => this.state.tasks[d]).filter(Boolean);
    if (t.kind === 'review' && deps.length) t.avoidProvider = deps[deps.length - 1].provider;
    this.setBody(t, { prompt: this._workerPrompt(t, th) });
    this._runTask(t);
  }

  async _wrapUp(run) {
    if (this.stopped || run.wrapping || OVER.includes(run.status)) return;
    run.wrapping = true;
    const th = this.state.threads[run.threadId];
    try {
      if (!th) return;
      const tasks = this._workers(run);
      const ok = tasks.filter((t) => t.status === 'done');
      const bad = tasks.filter((t) => t.status === 'failed' || t.status === 'skipped');
      const missing = bad.length ? `\n\n---\n**Not finished:** ${bad.map((t) => `${t.title} (${t.error || t.status})`).join('; ')}` : '';
      const stopped = run.replaced ? `Stopped "${clip(run.request, 120)}" because a newer message replaces it.` : 'Stopped.';
      if (run.cancelled) return this._finish(run, th, 'cancelled', stopped + (ok.length ? ` ${ok.length} task${ok.length > 1 ? 's' : ''} had already finished; open them on the right to see the results.` : ''));
      if (!ok.length) return this._finish(run, th, 'failed', `None of the tasks finished.${missing}`, { error: true });
      if (run.decisionSettings?.enabled && await this._decisionCompletion(run, th, tasks)) return;
      if (run.decisionSettings?.enabled && !this._decisionLive(run, th)) {
        if (run.cancelled) this._finish(run, th, 'cancelled', stopped);
        return;
      }

      // Whatever any worker flagged as waiting on the user goes on the thread's checklist.
      const lifted = new Map(ok.map((t) => [t.id, liftNotes(this.body(t.id).result)]));
      if (this._addNeeds(th, [...lifted.values()].flatMap((l) => l.needs))) this.touchThread(th);
      const reports = ok.map((t) => t.report).filter(Boolean);

      const leaves = ok.filter((t) => !tasks.some((o) => o.dependsOn.includes(t.id)));
      if (!run.synthesize && leaves.length <= 1) {
        const final = leaves[0] || ok[ok.length - 1];
        const l = lifted.get(final.id);
        return this._finish(run, th, 'done', l.text + missing, { via: final.id, ...(l.next ? { next: l.next } : {}), ...(final.report ? { report: final.report } : {}) });
      }
      run.status = 'synthesizing';
      delete run.summaryFailed;
      this.touchRun(run);
      const results = tasks.map((t) => `## ${t.title} — ${t.status}${t.provider ? ` (${LABELS[t.provider]})` : ''}${t.report ? ` · complete text saved at ${t.report}` : ''}\n${t.status === 'done' ? trim(this.body(t.id).result, SYNTH_MAX, t.report) : (t.error || '')}`).join('\n\n');
      const synth = this._newTask(run, { role: 'lead', title: 'Project Manager · writing up', kind: 'plan', difficulty: 3, sys: 'synth', scratch: true }, {
        prompt: `# The user asked\n${run.request}${th.goal ? `\n\n# Goal of this thread\n${th.goal}` : ''}${run.assessment?.status === 'needs-review' ? `\n\n# Completion assessment\nSome requirements are unsupported or uncertain. Explain the actual evidence and remaining work; do not claim unverified success.\n${JSON.stringify(run.assessment.criteria)}` : ''}\n\n# What the workers returned\nEach worker finished its message. Where Switchboard shortened a copy for length, the whole text is on disk at the path given. Do not report it as cut off or missing.\n\n${results}\n\nWrite the final answer now.`,
      });
      await this._runTask(synth);
      if (this.stopped || this.state.runs[run.id] !== run || this.state.threads[th.id] !== th) return;
      if (run.cancelled) return this._finish(run, th, 'cancelled', stopped);
      if (synth.status === 'done') {
        const l = liftNotes(this.body(synth.id).result);
        if (this._addNeeds(th, l.needs)) this.touchThread(th);
        return this._finish(run, th, 'done', l.text, { ...(l.next ? { next: l.next } : {}), ...(reports.length ? { reports } : {}) });
      }
      // Keep completed work visible without implying the selected lead wrote
      // a summary it could not produce.
      run.summaryFailed = true;
      const leadFailure = `**The ${run.lead && run.lead.provider !== 'auto' ? 'selected Project Manager' : 'Project Manager'} could not write the final answer:** ${synth.error || 'No answer was returned'}.\n\nCompleted worker results follow.\n\n`;
      this._finish(run, th, 'done', leadFailure + ok.map((t) => `## ${t.title}\n${lifted.get(t.id).text}`).join('\n\n') + missing, { summaryFailed: true, ...(reports.length ? { reports } : {}) });
    } finally { run.wrapping = false; }
  }
  _finish(run, th, status, text, extra = {}) {
    if (OVER.includes(run.status) || this.state.runs[run.id] !== run || this.state.threads[th.id] !== th) return;
    if (status === 'done' && run.assessment?.status === 'needs-review') {
      // Preserve the requested deliverable format, including exact JSON. The
      // dashboard renders this assessment beside the answer, not inside it.
      extra = { ...extra, assessment: structuredClone(run.assessment) };
    }
    if (run.approval && !run.approval.choice) {
      run.approval.expired = true;
      for (const message of this.messages(th.id).filter((m) => m.runId === run.id && m.kind === 'approval' && !m.approval?.choice)) {
        message.approval = { ...message.approval, expired: true }; this.touchMsg(th, message);
      }
    }
    run.waiting = null;
    run.status = status;
    run.endedAt = Date.now();
    // Commands that were refused for lack of access: offer one tap to raise it and run those tasks again.
    const blocked = this._workers(run).filter((t) => t.blocked > 0);
    if (status !== 'cancelled' && blocked.length && this.level(th) !== 'full') {
      extra = { ...extra, blocked: { want: this.level(th) === 'read' ? 'edit' : 'full', tasks: blocked.map((t) => t.id), count: blocked.reduce((n, t) => n + t.blocked, 0) } };
    }
    const m = this.say(th, 'lead', text, { runId: run.id, ...extra });
    this.touchRun(run);
    const took = run.endedAt - run.createdAt;
    if (status !== 'cancelled' && (took > 45000 || run.scheduled || status === 'failed')) {
      this._notify(th, status === 'failed' ? 'Did not finish' : th.needs && th.needs.some((n) => !n.done) ? 'Finished · needs you' : 'Finished', clip(run.request, 120));
    }
    setImmediate(() => this._pumpAll());      // runs that were waiting for this one
    return m;
  }
  // Only the thread's title and one line of status leave this Mac.
  _notify(th, title, body) {
    const n = this.cfg.notify || {};
    if (n.mac) notify.mac(`${th.title}: ${title}`, body);
    if (n.ntfy) notify.ntfy(n.ntfy, `${th.title}: ${title}`, body);
    this.send('notice', { threadId: th.id, title, body });
  }

  // "Allow and run those again": raise this thread's access and redo the tasks that were refused.
  escalate(runId) {
    const run = this.state.runs[runId];
    const th = run && this.state.threads[run.threadId];
    if (!th || this._active(run)) return null;
    const msg = [...this.messages(th.id)].reverse().find((m) => m.runId === runId && m.blocked && !m.blocked.done);
    if (!msg) return null;
    const again = this._workers(run).filter((t) => msg.blocked.tasks.includes(t.id) && TERMINAL.includes(t.status));
    if (!this._resetWorkers(run, again, true)) return null;
    th.access = msg.blocked.want;
    msg.blocked = { ...msg.blocked, done: true };
    this.touchMsg(th, msg);
    this.touchThread(th);
    if (!again.length) return run;
    run.cancelled = false; run.replaced = false; run.status = 'working'; run.endedAt = null;
    this.touchRun(run);
    this._pump(run);
    return run;
  }

  // Thumbs up or down on an answer nudges who gets that kind of work next time.
  feedback(runId, v) {
    const run = this.state.runs[runId];
    const th = run && this.state.threads[run.threadId];
    if (!th) return null;
    v = v > 0 ? 1 : v < 0 ? -1 : 0;
    const msg = [...this.messages(th.id)].reverse().find((m) => m.runId === runId && m.role === 'lead' && m.kind !== 'plan' && m.kind !== 'approval');
    if (!msg) return null;
    const prev = msg.feedback || 0;
    for (const t of this._workers(run)) {
      if (t.status !== 'done' || !t.provider || t.provider === 'local') continue;
      const row = (this.state.scores[t.kind] = this.state.scores[t.kind] || {});
      const s = (row[t.provider] = row[t.provider] || { up: 0, down: 0 });
      if (prev > 0) s.up = Math.max(0, s.up - 1);
      if (prev < 0) s.down = Math.max(0, s.down - 1);
      if (v > 0) s.up++;
      if (v < 0) s.down++;
    }
    msg.feedback = v;
    this.touchMsg(th, msg);
    return msg;
  }

  // --------------------------------------------------------------- tasks ---
  _ctx() {
    const usage = {};
    const u = this.usageSummary().today;
    for (const p of Object.keys(u)) usage[p] = u[p].input + u[p].output;
    const runningBy = {};
    for (const h of this.handles.values()) runningBy[h.provider] = (runningBy[h.provider] || 0) + 1;
    return { cfg: this.cfg, defaultMachine: this.defaultMachine(), machines: this.machineList(), usage, cooldowns: this.cooldowns, badModels: this.badModels, runningBy, scores: this.state.scores };
  }

  _hasSlot() { return this.cfg.maxParallel === null || new Set([...this.handles.keys(), ...this.slots]).size < this.cfg.maxParallel; }
  _takeSlot(t) {
    if (this.stopped || t.cancelRequested || this.state.tasks[t.id] !== t) return false;
    if (!this.slotWaiters.size && this._hasSlot()) { this.slots.add(t.id); return true; }
    t.status = 'queued'; t.waiting = 'a free slot';
    this.touchTask(t);
    return new Promise((resolve) => this.slotWaiters.set(t.id, { task: t, resolve }));
  }
  _drainSlots() {
    for (const [taskId, waiting] of this.slotWaiters) {
      const t = waiting.task;
      if (this.stopped || t.cancelRequested || this.state.tasks[taskId] !== t) {
        this.slotWaiters.delete(taskId); waiting.resolve(false); continue;
      }
      if (!this._hasSlot()) break;
      this.slotWaiters.delete(taskId);
      this.slots.add(taskId); // reserve before resolving, so no other task can claim it
      waiting.resolve(true);
    }
  }
  async _runTask(t) {
    if (this.stopped) return;
    const slot = this._takeSlot(t);
    if (slot !== true && !await slot) return;
    try {
      if (this.stopped || t.cancelRequested || this.state.tasks[t.id] !== t) return;
      await this._runTaskInSlot(t);
    } finally {
      this.slots.delete(t.id);
      this._pumpAll();
    }
  }
  async _runTaskInSlot(t) {
    const th = this.state.threads[t.threadId] || {};
    const worker = t.role === 'worker';
    // Keep planning and the final answer on the run's saved choice. Runs from
    // before this setting existed retain their original automatic routing.
    const run = this.state.runs[t.runId];
    const lead = t.role === 'lead' || t.pmApply ? (run?.lead || config.DEFAULTS.lead) : null;
    t.status = 'running'; t.startedAt = Date.now(); t.endedAt = null; t.error = null; t.waiting = null; t.cancelRequested = false;
    this.setBody(t, { result: null });
    this.touchTask(t);
    if (run?.decisionSettings?.enabled) await this._decisionWorker(t, run, th);
    if ((run?.decisionSettings?.enabled && !this._decisionLive(run, th)) || this.stopped || this.state.tasks[t.id] !== t || t.cancelRequested) {
      if (this.state.tasks[t.id] === t && !this.stopped) { t.status = 'cancelled'; t.endedAt = Date.now(); this.touchTask(t); this._pumpAll(); }
      return;
    }
    const excluded = new Set();
    const note = (text) => this._event(t, { t: 'note', text, ts: Date.now() });
    const access = this._jobAccess(th, t);
    const from = t.continueOf && this.state.tasks[t.continueOf];
    const prefer = from && from.session ? { provider: from.session.provider, machine: from.session.machine } : null;   // a follow-up stays with the agent that did the work
    let resume = !t.proposal && !t.pmApply && prefer && Array.isArray(t.connections) && Array.isArray(from.connections) && !t.connections.length && !from.connections.length ? from.session.id : null; // proposals, manager application, connected and legacy work start fresh
    const basePrompt = this.body(t.id).prompt;

    for (let attempt = 0, tries = 0; tries < 3 && attempt < 10; attempt++) {
      const machine = t.scratch ? '' : (th.machine && th.machine !== 'any' ? th.machine : th.cwd ? this.defaultMachine() : (th.machine || ''));
      const scope = worker ? this._taskConnections(t, th) : { records: [], keyRefs: [] };
      if (scope.error) { t.error = scope.error; this._connectionNeed(t, th, scope.error); break; }
      const timeoutMs = this.cfg.taskTimeoutMin === null ? null : this.cfg.taskTimeoutMin * 60000;
      const editPolicy = this._executionEditPolicy(run, th);
      const ctx = this._ctx();
      const incompatible = ctx.machines.filter((m) => this._executionIssue(m, { access, timeoutMs, editPolicy, advisor: lead?.advisor }));
      ctx.machines = ctx.machines.filter((m) => !incompatible.includes(m));
      const pick = route({
        kind: t.pmApply ? 'plan' : t.decisionKind ?? t.kind, difficulty: t.pmApply ? 3 : t.decisionDifficulty ?? t.difficulty, quality: t.kind === 'plan' || t.pmApply ? 'balanced' : t.quality, machine, pin: t.pmApply ? undefined : t.pin, avoidProvider: t.pmApply ? undefined : t.avoidProvider,
        toolFree: worker && t.needs === 'none' && !scope.records.length, promptChars: basePrompt.length, access: worker ? access : 'read', needs: worker && !t.proposal ? t.needs : 'none',
        strictRead: worker && access === 'read', use: t.use, prefer: t.pmApply ? null : prefer, strengths: th.strengths, lead, connection: scope.records.length ? { machine: scope.machine, provider: scope.provider } : null,
      }, ctx, excluded);
      if (pick.none) {
        const reason = pick.reason + (incompatible.some((m) => m.online && (!machine || machine === 'any' || machine === m.id)) ? ' Update Switchboard on the selected computer to support the requested execution settings, including PM advisors.' : '');
        t.error = t.error ? `${t.error} — and no fallback: ${reason}` : reason; break;
      }
      Object.assign(t, { provider: pick.provider, model: pick.model, effort: pick.effort, tier: pick.tier, machine: pick.machine, machineName: pick.machineName, reason: pick.reason });
      if (pick.provider === 'claude' && lead?.advisor) t.advisor = lead.advisor;
      this.touchTask(t);
      const resuming = resume && pick.provider === prefer.provider && pick.machine === prefer.machine && basePrompt.length < 60000 ? resume : null;
      note(`Routed to ${LABELS[pick.provider]}${pick.model ? ` (${pick.model})` : ''}, ${pick.effort} effort, on ${pick.machineName}${resuming ? ', continuing the earlier worker\'s session' : ''}`);

      const prompt = worker ? this._workerPrompt(t, th, !!from && !resuming) : basePrompt;
      if (prompt !== this.body(t.id).prompt) this.setBody(t, { prompt });
      const onHub = pick.machine === this.hubId;
      let keys = {};
      if (worker && !t.proposal && onHub && scope.keyRefs.length) {
        try { const saved = config.loadKeys(); keys = Object.fromEntries(scope.keyRefs.map((key) => { if (!saved[key]) throw new Error('A selected key is no longer available.'); return [key, saved[key]]; })); }
        catch { t.error = 'Selected service keys could not be read. Review Connections and retry.'; break; }
      }
      const omitEnv = [...new Set([decisions.DEFAULTS.keyRef, run?.decisionSettings?.keyRef, this.cfg.decisions?.keyRef, ...config.readKeyStatus().keys, ...(this.cfg.connections || []).map((c) => c.keyRef).filter(Boolean)].filter(Boolean))];
      const job = {
        provider: pick.provider, model: pick.model, effort: pick.effort, access, prompt,
        ...(pick.provider === 'claude' && lead?.advisor ? { advisor: lead.advisor } : {}),
        system: t.sys === 'lead' ? LEAD_SYSTEM : t.sys === 'synth' ? SYNTH_SYSTEM : undefined,
        cwd: t.scratch ? null : (th.cwd || null), scratch: !!t.scratch, threadId: t.threadId,
        lean: scope.records.some((c) => c.kind === 'plugin') ? false : this.cfg.lean,
        omitEnv, ephemeral: !worker || !!t.proposal || !!t.pmApply, timeoutMs, editPolicy,
        ...(resuming ? { resume: resuming } : {}), ...(keys && Object.keys(keys).length ? { env: keys } : {}),
      };
      if (job.system && job.provider === 'claude' && job.advisor !== 'off') job.system = job.system.replace('You have no tools.', 'You have no file, shell or service tools. If a native advisor is available, consult it when useful for difficult decisions. Its advice does not change permissions or the required response format.');
      const log = { texts: [], files: new Set(), tools: 0, startedAt: Date.now(), provider: pick.provider };
      this.attempts.set(t.id, log);
      const handle = this._execute(pick.machine, `${t.id}:${attempt}:${Date.now()}`, job, (ev) => this._event(t, ev));
      handle.provider = pick.provider; handle.machine = pick.machine;
      this.handles.set(t.id, handle);
      this.sendStatus();
      const res = await handle.done;
      this.handles.delete(t.id);
      if (this.stopped) return; // startup recovery explains this interrupted work
      // Deleted tasks have no body or log to update, even if their worker
      // finishes successfully after cancellation was requested.
      if (this.state.tasks[t.id] !== t) {
        this.attempts.delete(t.id);
        this.sendStatus();
        this._pumpAll();
        return;
      }
      this._addUsage(t, pick.provider, res.usage);
      t.attempts.push({ provider: pick.provider, model: pick.model, effort: pick.effort, machine: pick.machine, ok: !!res.ok, error: res.ok ? null : res.error, ms: Date.now() - log.startedAt });

      if (res.cancelled || t.cancelRequested) { t.status = 'cancelled'; t.error = 'Stopped'; break; }
      if (res.ok) {
        t.status = 'done'; t.error = null;
        this.setBody(t, { result: res.text });
        if (worker) this._resolveConnectionNeeds(t, th);
        if (worker) this._saveReport(t, th, res.text, onHub);
        break;
      }

      t.error = res.error;
      // A session that would not reopen is not the task's fault: start it fresh on the same agent.
      if (resuming && res.errorKind !== 'rate_limit' && res.errorKind !== 'auth') { resume = null; note('Could not continue the earlier session. Starting fresh with the same agent.'); continue; }
      resume = null;
      if (!t.pmApply && (!lead || lead.provider === 'auto') && t.pin && t.pin.provider) break; // preserve manual worker pins in automatic runs
      if (res.errorKind === 'rate_limit') {
        const until = resetTime(res.error) || Date.now() + 30 * 60000;
        this.cooldowns[pick.provider] = until;
        excluded.add(pick.provider);
        note(`${LABELS[pick.provider]} is at its usage limit. Resting it until ${clock(until)}.`);
      } else if (res.errorKind === 'busy') {
        this.cooldowns[pick.provider] = Date.now() + 3 * 60000;
        excluded.add(pick.provider);
      } else if (res.errorKind === 'auth') {
        const m = this.machines.get(pick.machine);
        if (m && m.catalog[pick.provider]) m.catalog[pick.provider].authed = false;
        excluded.add(`${pick.provider}@${pick.machine}`);
      } else if (res.errorKind === 'model' && pick.model) { this.badModels.add(`${pick.provider}:${pick.model}`); tries--; }
      else excluded.add(pick.provider);
      tries++;
      // Leave what this attempt found for whoever takes over, instead of starting from nothing.
      if (worker && Date.now() - log.startedAt >= this.handoffAfter && (log.texts.length || log.files.size)) {
        const said = log.texts.join('\n\n');
        const handoff = `Another agent (${LABELS[pick.provider]}) worked on this for ${mmss(Date.now() - log.startedAt)} before it was cut off (${clip(res.error, 120)}). It is not coming back; you are taking over.`
          + (said ? `\n\nWhat it wrote down as it went:\n${said.length > 6000 ? `[...] ${said.slice(-6000)}` : said}` : '')
          + (log.files.size ? `\n\nFiles it created or changed: ${[...log.files].slice(0, 40).join(', ')}` : '')
          + '\n\nCheck the working folder for its partial work and build on what is sound instead of redoing it.';
        this.setBody(t, { handoff });
      }
      note(lead && lead.provider !== 'auto'
        ? `${LABELS[pick.provider]} failed (${clip(res.error, 200)}). Keeping your selected Project Manager; change Project Manager to Auto in settings to allow other providers.`
        : res.errorKind === 'model' ? `${pick.model} is not available on this plan. Trying the next model.` : `${LABELS[pick.provider]} failed (${clip(res.error, 200)}). Trying the next best option.`);
    }
    this.attempts.delete(t.id);
    if (t.status === 'running') {
      t.status = 'failed';
      if (lead && lead.provider !== 'auto' && !String(t.error).includes('Check Project Manager in project settings')) {
        t.error = `${t.error || 'No answer was returned'}. Selected Project Manager ${LABELS[lead.provider]}${lead.model ? ` (${lead.model})` : ''} could not complete this step. Check Project Manager in project settings or App defaults, or choose Auto to allow another provider.`;
      }
    }
    t.endedAt = Date.now();
    t.waiting = null;
    this.touchTask(t);
    this.sendStatus();
    // Planning and synthesis free the same capacity as workers. Wake waiting
    // runs after recording the terminal status, including leads awaiting approval.
    this._pumpAll();
  }

  // A long result is also written into the thread's folder, whole, so nothing
  // downstream ever depends on a shortened copy and you can open it as a file.
  _saveReport(t, th, text, onHub) {
    if (typeof text !== 'string' || text.length < REPORT_MIN || !onHub || !th.id) return;
    try {
      const root = resolveCwd({ cwd: th.cwd || null, threadId: th.id }, this.cfg);
      fs.mkdirSync(root, { recursive: true });
      t.report = files.saveReport(root, t.title, text);
    } catch (e) { console.error('could not save report:', e.message); }
  }

  _learnApp(provider, tool, quiet) {
    if (!provider || !tool) return;
    const m = /^codex_apps\.([\w-]+)\./.exec(tool) || /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*?)__/.exec(tool);
    if (!m) return;
    const name = m[1].toLowerCase();
    const list = (this.state.apps[provider] = this.state.apps[provider] || []);
    if (list.includes(name) || list.length >= 30) return;
    list.push(name);
    if (!quiet) { this.save(); this.sendStatus(); }
  }
  _event(t, ev) {
    if (this.state.tasks[t.id] !== t) return;
    if (ev.t === 'editor-wait' || ev.t === 'editor-start') {
      t.waiting = ev.t === 'editor-wait' ? 'another editing agent in this folder' : null;
      if (ev.t === 'editor-start') t.startedAt = Date.now();
      this.touchTask(t);
    }
    t.events++;
    if (ev.t === 'text' || ev.t === 'tool' || ev.t === 'file' || ev.t === 'note') {
      t.last = clip(ev.t === 'tool' ? `${ev.name}: ${ev.detail}` : ev.t === 'file' ? `${ev.kind} ${ev.path}` : ev.text, 160).replace(/\s+/g, ' ');
    }
    const log = this.attempts.get(t.id);
    if (log) {
      if (ev.t === 'text' && ev.text) { log.texts.push(clip(ev.text, 1500)); if (log.texts.length > 12) log.texts.shift(); }
      else if (ev.t === 'file' && ev.path) log.files.add(ev.path);
      else if (ev.t === 'tool') log.tools++;
    }
    if (ev.t === 'session' && ev.id) t.session = { id: ev.id, provider: t.provider, machine: t.machine };
    if (ev.t === 'tool') this._learnApp(t.provider, ev.name);
    if (ev.t === 'tool-error' && /requires? approval|not permitted|permission denied|permissionerror|denied by|cancelled the execution|outside (of )?the sandbox|read-only file system/i.test(String(ev.detail))) t.blocked = (t.blocked || 0) + 1;
    try { fs.appendFileSync(path.join(TASKS, `${t.id}.jsonl`), JSON.stringify(ev) + '\n'); } catch {}
    this.send('event', { taskId: t.id, ev, last: t.last, events: t.events });
    this.save(5000);          // the log above is already on disk; the summary can wait
  }
  taskEvents(taskId) {
    try {
      return fs.readFileSync(path.join(TASKS, `${taskId}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  }
  _addUsage(t, provider, u) {
    if (!u) return;
    for (const k of ['input', 'cached', 'output', 'cost']) t.usage[k] += u[k] || 0;
    const day = (this.state.usage[today()] = this.state.usage[today()] || {});
    const p = (day[provider] = day[provider] || { input: 0, cached: 0, output: 0, tasks: 0 });
    p.input += u.input || 0; p.cached += u.cached || 0; p.output += u.output || 0; p.tasks += 1;
  }

  cancelTask(taskId) {
    const t = this.state.tasks[taskId];
    if (!t || TERMINAL.includes(t.status)) return;
    t.cancelRequested = true;
    const h = this.handles.get(taskId);
    if (h) h.cancel();
    else {
      const waiting = this.slotWaiters.get(taskId);
      if (waiting) { this.slotWaiters.delete(taskId); waiting.resolve(false); }
      this.slots.delete(taskId);
      t.status = 'cancelled'; t.error = 'Stopped'; t.waiting = null; t.endedAt = Date.now(); this.touchTask(t); this._pumpAll();
    }
  }
  cancelRun(runId) {
    const run = this.state.runs[runId];
    if (!run || OVER.includes(run.status)) return;
    const th = this.state.threads[run.threadId];
    run.cancelled = true;
    for (const controller of this.decisionControllers.get(run.id) || []) controller.abort();
    this.pendingPlans.delete(runId);
    const idle = run.status === 'waiting' || !run.taskIds.some((i) => this.handles.has(i));
    for (const tid of run.taskIds) this.cancelTask(tid);
    // Nothing of this run is executing, so nothing will come back to close it.
    if (idle && th && !OVER.includes(run.status) && run.status !== 'planning' && !run.wrapping) {
      this._finish(run, th, 'cancelled', run.replaced ? `Stopped "${clip(run.request, 120)}" because a newer message replaces it.` : run.approval && run.approval.choice === 'cancel' ? 'Cancelled. Nothing was run.' : 'Stopped.');
    } else this.touchRun(run);
  }
  // Both retry paths must discard every result that used the old work.
  _resetWorkers(run, roots, clearPins = false) {
    const workers = this._workers(run);
    const affected = new Set(roots.map((t) => t.id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const o of workers) if (!affected.has(o.id) && o.dependsOn.some((d) => affected.has(d))) {
        affected.add(o.id); changed = true;
      }
    }
    // An in-flight worker or app hand-off still uses the old input. Finish or
    // stop it before retrying so its late result cannot overwrite the new work.
    if (workers.some((o) => affected.has(o.id) && ['running', 'handoff'].includes(o.status))) return false;
    delete run.summaryFailed;
    delete run.assessment;
    for (const o of workers) if (affected.has(o.id)) {
      Object.assign(o, { status: 'queued', error: null, startedAt: null, endedAt: null, last: '', waiting: null, blocked: 0, cancelRequested: false });
      delete o.report;
      delete o.handoff;
      delete o.session;
      delete o.decisionAdvice; delete o.decisionDifficulty; delete o.decisionKind;
      if (clearPins) delete o.pin;
      this.setBody(o, { result: null, handoff: '' });
      this.touchTask(o);
    }
    return true;
  }
  // Run a finished task again, optionally on a subscription/model/effort you pick.
  retryTask(taskId, pin) {
    const t = this.state.tasks[taskId];
    if (!t || !TERMINAL.includes(t.status) || t.role !== 'worker') return null;
    const run = this.state.runs[t.runId];
    if (!run || run.wrapping || ['planning', 'synthesizing', 'waiting'].includes(run.status)) return null;
    if (!this._resetWorkers(run, [t])) return null;
    t.pin = !t.pmApply && pin && (pin.provider || pin.effort) ? { provider: pin.provider || undefined, model: pin.provider && pin.model || undefined, effort: pin.effort || undefined } : undefined;
    run.cancelled = false; run.replaced = false; run.status = 'working'; run.endedAt = null;
    this.touchTask(t); this.touchRun(run);
    const th = this.state.threads[t.threadId];
    if (this._requestAccess(run, th, this._workers(run).filter((w) => w.status === 'queued'))) return t;
    this._pump(run);
    return t;
  }

  // One tiny prompt through a subscription's own CLI, to prove the lane works end to end.
  async testProvider(p, machine) {
    if (this.stopped) throw Object.assign(new Error('The hub is restarting. Reconnect before testing a subscription.'), { status: 503 });
    if (!Object.hasOwn(LABELS, p)) throw Object.assign(new Error('Choose a known subscription.'), { status: 400 });
    if (machine !== undefined && typeof machine !== 'string') throw Object.assign(new Error('Choose a computer to test.'), { status: 400 });
    const started = Date.now();
    const m = machine ? this.machines.get(machine) : [...this.machines.values()].find((x) => x.online && x.catalog[p] && x.catalog[p].installed && x.catalog[p].authed);
    const finish = (result) => {
      const lastTest = { ...result, at: Date.now(), ms: Date.now() - started, model: result.model || null, machine: m ? m.name : '', machineId: m ? m.id : machine || '' };
      if (m) {
        const tests = this.state.providerTests[m.id] ||= {};
        tests[p] = { ...tests[p], lastTest, ...(lastTest.ok ? { lastSuccess: lastTest } : {}) };
        this.save(); this.sendStatus();
      }
      return lastTest;
    };
    if (!m) return finish({ ok: false, error: machine ? 'That computer is not connected to this hub.' : `${LABELS[p]} is not installed and signed in on any computer.` });
    if ([...this.handles.values()].some((h) => h.test && h.provider === p && h.machine === m.id)) throw Object.assign(new Error(`A ${LABELS[p]} test is already running on ${m.name}. Wait for its result.`), { status: 409 });
    if (!this._hasSlot() || this.slotWaiters.size) throw Object.assign(new Error('All agent slots are busy. Wait for a task to finish before testing this subscription.'), { status: 423 });
    if (!m.online) return finish({ ok: false, error: 'That computer is offline.' });
    const cat = m.catalog[p];
    if (!cat || !cat.installed || !cat.authed) return finish({ ok: false, error: cat && cat.hint || `${LABELS[p]} is not installed and signed in on ${m.name}.` });
    const pick = route({ kind: 'quick', difficulty: 1, pin: { provider: p }, access: 'read', machine: m.id }, this._ctx());
    if (pick.none) return finish({ ok: false, error: pick.reason });
    const job = { provider: p, model: pick.model, effort: pick.effort, access: 'read', prompt: 'Reply with exactly the word READY and nothing else.', cwd: null, scratch: true, threadId: 'test', lean: true, ephemeral: true, timeoutMs: 120000 };
    const key = id(`test-${p}`);
    let result;
    try {
      const handle = this._execute(m.id, key, job, () => {});
      handle.provider = p; handle.machine = m.id; handle.test = true;
      this.handles.set(key, handle); this.sendStatus();
      const res = await handle.done;
      // Ignore harmless emphasis/code wrappers and sentence punctuation, but
      // still require READY to be the whole answer.
      const ready = /^[\s*_`]*READY[\s*_`.!]*$/i.test(res.text || '');
      result = { ok: !!res.ok && ready, text: clip(res.text || '', 300), error: res.ok ? (ready ? null : 'It answered, but not with what was asked') : clip(res.error || 'The test did not complete.', 400), model: pick.model };
    } catch (e) {
      result = { ok: false, error: clip(e.message || e, 400), model: pick.model };
    } finally {
      this.handles.delete(key);
      this._pumpAll();
    }
    return finish(result);
  }

  // ----------------------------------------------------------- schedules ---
  _scheduleNext(s) {
    const next = s.enabled ? sched.nextTime(s) : null;
    if (s.enabled && s.repeat === 'once' && !Number.isFinite(next)) {
      const message = "Choose a future date and time on the hub computer's clock before turning on this one-time schedule.";
      throw Object.assign(new Error(message), { status: 400, fields: { date: message } });
    }
    return next;
  }
  createSchedule(s) {
    const th = this.state.threads[s.threadId];
    if (!th) throw new Error('No such project');
    const text = String(s.text || '').trim();
    if (!text) throw new Error('A schedule needs something to run');
    const it = {
      id: id('s'), threadId: th.id, text: clip(text, 4000), repeat: ['day', 'weekday', 'week', 'hours', 'once'].includes(s.repeat) ? s.repeat : 'day',
      at: sched.clock(s.at).map((n) => String(n).padStart(2, '0')).join(':'), dow: Math.max(0, Math.min(6, Number(s.dow) || 0)), hours: Math.max(1, Math.min(168, Number(s.hours) || 6)),
      date: /^\d{4}-\d\d-\d\d$/.test(String(s.date || '')) ? s.date : '', enabled: s.enabled !== false, proposed: !!s.proposed, createdAt: Date.now(), nextAt: null, lastAt: null, lastRunId: null,
    };
    it.nextAt = this._scheduleNext(it);
    this.state.schedules[it.id] = it;
    this.save();
    this.send('schedule', { schedule: it });
    return it;
  }
  updateSchedule(sid, patch) {
    const saved = this.state.schedules[sid];
    if (!saved) return null;
    const s = { ...saved }; // validate the complete edit before changing saved state
    if (typeof patch.text === 'string' && patch.text.trim()) s.text = clip(patch.text.trim(), 4000);
    if (['day', 'weekday', 'week', 'hours', 'once'].includes(patch.repeat)) s.repeat = patch.repeat;
    if (patch.at !== undefined) s.at = sched.clock(patch.at).map((n) => String(n).padStart(2, '0')).join(':');
    if (patch.dow !== undefined) s.dow = Math.max(0, Math.min(6, Number(patch.dow) || 0));
    if (patch.hours !== undefined) s.hours = Math.max(1, Math.min(168, Number(patch.hours) || 6));
    if (typeof patch.date === 'string' && /^(\d{4}-\d\d-\d\d)?$/.test(patch.date)) s.date = patch.date;
    if (patch.enabled !== undefined) { s.enabled = !!patch.enabled; s.proposed = false; }
    s.nextAt = this._scheduleNext(s);
    Object.assign(saved, s);
    this.save();
    this.send('schedule', { schedule: saved });
    return saved;
  }
  deleteSchedule(sid) {
    if (!this.state.schedules[sid]) return;
    delete this.state.schedules[sid];
    this.save();
    this.send('schedule-deleted', { id: sid });
  }
  _tick(now = Date.now()) {
    if (this.stopped) return;
    this._checkHandOffs(now);
    for (const s of Object.values(this.state.schedules)) {
      if (!s.enabled || !s.nextAt || s.nextAt > now) continue;
      const th = this.state.threads[s.threadId];
      const last = s.lastRunId && this.state.runs[s.lastRunId];
      s.nextAt = sched.nextTime(s, now);
      if (s.repeat === 'once') { s.enabled = false; s.nextAt = null; }
      if (th && !this._active(last)) {          // never stack a run on top of its own unfinished one
        try { s.lastRunId = this.sendMessage(th.id, s.text, { scheduled: true }).run.id; s.lastAt = now; } catch (e) { console.error('schedule failed:', e.message); }
      }
      this.save();
      this.send('schedule', { schedule: s });
    }
  }

  // ------------------------------------------------------------ machines ---
  _executionIssue(machine, job) {
    if (machine.isHub) return null;
    if (job.advisor && machine.execution?.pmAdvisor !== true) return 'Update Switchboard on this computer before using an explicit PM advisor setting.';
    if (['edit', 'full'].includes(job.access) && machine.execution?.editPolicy !== 1) return 'Update Switchboard on this computer before editing: this version cannot enforce shared-folder editor controls.';
    if (job.timeoutMs === null && machine.execution?.unlimitedTimeout !== true) return 'Update Switchboard on this computer before using unlimited task duration.';
    return null;
  }
  _execute(machineId, jobId, job, onEvent) {
    const m = this.machines.get(machineId);
    if (!m || !m.online) return { done: Promise.resolve({ ok: false, error: 'That machine is offline', errorKind: 'other' }), cancel() {} };
    const issue = this._executionIssue(m, job);
    if (issue) return { done: Promise.resolve({ ok: false, error: issue, errorKind: 'other' }), cancel() {} };
    if (m.isHub) {
      job.cwd = resolveCwd(job, this.cfg);
      return runJob(job, m.catalog[job.provider], onEvent);
    }
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    this.remote.set(jobId, { resolve, onEvent, machineId });
    const { env: _keysStayOnTheHub, ...sent } = job;
    this._queue(m, { type: 'job', jobId, job: sent });
    return { done, cancel: () => this._queue(m, { type: 'cancel', jobId }) };
  }
  _queue(m, cmd) {
    m.queue.push(m.commandAcks ? { ...cmd, seq: ++m.nextCommand } : cmd);
    if (m.waiter) { const w = m.waiter; m.waiter = null; w(); }
  }
  nodeHello({ name, catalog, commandAcks, execution }) {
    let nid = slug(name);
    if (nid === this.hubId) nid += '-node';
    const prev = this.machines.get(nid);
    const m = { id: nid, name, isHub: false, online: true, lastSeen: Date.now(), catalog: catalog || {}, queue: [], waiter: null,
      commandAcks: commandAcks === true, execution: { editPolicy: execution?.editPolicy === 1 ? 1 : 0, unlimitedTimeout: execution?.unlimitedTimeout === true, pmAdvisor: execution?.pmAdvisor === true }, commandSession: id('nc'), nextCommand: 0 };
    if (prev) { prev.queue = []; if (prev.waiter) prev.waiter(); }
    this.machines.set(nid, m);
    // Hello means a new session; transport failures retain the existing id.
    for (const [jobId, r] of this.remote) if (r.machineId === nid) { this.remote.delete(jobId); r.resolve({ ok: false, error: `${name} restarted mid-task`, errorKind: 'other' }); }
    this.sendStatus();
    return { id: nid, hub: this.cfg.machineName, commandSession: m.commandSession };
  }
  // Long poll: resolves with commands for the node as soon as there are any.
  nodePoll(nid, catalog, ack, commandSession) {
    const m = this.machines.get(nid);
    if (!m || m.isHub) return Promise.resolve(null);
    // Machine names survive replacement; command acknowledgments must not.
    if (m.commandAcks && commandSession !== m.commandSession) return Promise.resolve(null);
    m.lastSeen = Date.now();
    if (!m.online) { m.online = true; this.sendStatus(); }
    if (catalog) { m.catalog = catalog; this.sendStatus(); }
    // A timed-out HTTP request may still be waiting here. Retire it without
    // giving it commands intended for the replacement request.
    if (m.waiter) { const w = m.waiter; m.waiter = null; w(false); }
    if (m.commandAcks && Number.isSafeInteger(ack) && ack >= 0 && ack <= m.nextCommand) {
      m.queue = m.queue.filter((cmd) => cmd.seq > ack);
    }
    // Keep commands until the node confirms receipt, including cancellations.
    // Older nodes do not advertise acknowledgments and retain their old flow.
    const take = () => m.commandAcks ? m.queue.slice() : m.queue.splice(0);
    if (m.queue.length) return Promise.resolve(take());
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (m.waiter === wake) m.waiter = null; resolve(take()); }, 25000);
      const wake = (deliver = true) => { clearTimeout(timer); m.lastSeen = Date.now(); resolve(deliver ? take() : []); };
      m.waiter = wake;
    });
  }
  nodePush(nid, items) {
    const m = this.machines.get(nid);
    if (m) m.lastSeen = Date.now();
    for (const it of items || []) {
      const r = this.remote.get(it.jobId);
      if (!r || r.machineId !== nid) continue;
      if (it.ev) r.onEvent(it.ev);
      if (it.done) { this.remote.delete(it.jobId); r.resolve(it.done); }
    }
  }
  _sweepNodes() {
    let changed = false;
    for (const m of this.machines.values()) {
      if (m.isHub || !m.online || Date.now() - m.lastSeen < 45000) continue;
      m.online = false; changed = true;
      const lost = [...this.remote].filter(([, r]) => r.machineId === m.id);
      const jobIds = new Set(lost.map(([jobId]) => jobId));
      // Clear all obsolete dispatches before the first cancellation wakes a poll.
      m.queue = m.queue.filter((cmd) => cmd.type !== 'job' || !jobIds.has(cmd.jobId));
      for (const [jobId, r] of lost) {
        this.remote.delete(jobId);
        this._queue(m, { type: 'cancel', jobId });
        r.resolve({ ok: false, error: `${m.name} went offline`, errorKind: 'other' });
      }
    }
    if (changed) this.sendStatus();
  }
}

module.exports = { Orchestrator, parsePlan };
