'use strict';
// A node is a second Mac that lends its signed-in CLIs to the hub. It keeps one
// outgoing connection to the hub, runs the jobs it is handed, and streams what
// the agents do back so the hub's dashboard shows it live.
const { detectAll } = require('./providers');
const { runJob, resolveCwd, EXECUTION_CAPABILITIES } = require('./runner');

// Leave headroom below the hub's 8 MiB JSON limit, measured after escaping.
const MAX_PUSH_BYTES = 4 << 20;
function shortenedOutput(value) {
  const text = String(value || '');
  return text.length <= 60000 ? text : text.slice(0, 30000) + '\n[Remote output shortened for delivery]\n' + text.slice(-30000);
}
function smallItem(item) {
  if (item.done) {
    const usage = Object.fromEntries(['input', 'cached', 'output', 'cost'].map((key) => [key, Number.isFinite(item.done.usage?.[key]) ? item.done.usage[key] : 0]));
    return { jobId: item.jobId, ev: { t: 'note', shortened: true, text: 'Oversized final result; this attempt failed.\n' + shortenedOutput(item.done.text || item.done.error) }, done: { ok: false, errorKind: 'other',
      error: 'Remote output exceeded the delivery limit. The result was shortened; review it and retry with a smaller requested output.',
      text: shortenedOutput(item.done.text || item.done.error), usage } };
  }
  return { jobId: item.jobId, ev: { t: 'note', shortened: true,
    text: 'An oversized remote activity event was shortened for delivery.\n' + shortenedOutput(JSON.stringify(item.ev)) } };
}
function takePushBatch(nid, outbox) {
  const items = [];
  const envelope = Buffer.byteLength(JSON.stringify({ id: nid, items: [] }));
  let bytes = envelope;
  while (outbox.length && items.length < 200) {
    let item = outbox[0];
    let size = Buffer.byteLength(JSON.stringify(item));
    if (size + envelope > MAX_PUSH_BYTES) { item = smallItem(item); size = Buffer.byteLength(JSON.stringify(item)); }
    if (bytes + size + (items.length ? 1 : 0) > MAX_PUSH_BYTES) break;
    outbox.shift(); items.push(item); bytes += size + (items.length > 1 ? 1 : 0);
  }
  return items;
}

async function startNode(cfg, { hub, token, log = console.log }) {
  const base = hub.replace(/\/+$/, '');
  const post = async (p, body, timeoutMs) => {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) throw Object.assign(new Error('The hub refused the token'), { fatal: true });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  let catalog = await detectAll(cfg);
  let sendCatalog = false;
  let nid = null;
  let commandSession;
  let lastCommand = 0;
  const running = new Map();
  const outbox = [];
  let flushing = false;

  async function flush() {
    if (flushing || !outbox.length || !nid) return;
    flushing = true;
    const items = takePushBatch(nid, outbox);
    try {
      const r = await post('/api/node/push', { id: nid, items }, 15000);
      if (r.status < 200 || r.status >= 300) throw new Error(`hub answered ${r.status}`);
    }
    catch { outbox.unshift(...items); }
    flushing = false;
  }
  const flushTimer = setInterval(flush, 250);

  function start(cmd) {
    const job = cmd.job;
    job.cwd = resolveCwd(job, cfg);
    log(`  ▸ ${job.provider} ${job.model || ''} (${job.effort}) in ${job.cwd}`);
    const handle = runJob(job, catalog[job.provider], (ev) => outbox.push({ jobId: cmd.jobId, ev }));
    running.set(cmd.jobId, handle);
    handle.done.then((res) => {
      running.delete(cmd.jobId);
      outbox.push({ jobId: cmd.jobId, done: res });
      log(`  ${res.ok ? '✓' : '✗'} ${job.provider} finished${res.ok ? '' : `: ${res.error}`}`);
    });
  }

  async function stopRunning() {
    const handles = [...running.values()];
    for (const h of handles) h.cancel();
    await Promise.allSettled(handles.map((h) => h.done));
  }

  let delay = 1000;
  try {
    for (;;) {
      try {
        if (!nid) {
          const r = await post('/api/node/hello', { name: cfg.machineName, catalog, commandAcks: true, execution: EXECUTION_CAPABILITIES }, 15000);
          if (r.status !== 200) throw new Error(r.body.error || `hub answered ${r.status}`);
          nid = r.body.id;
          commandSession = r.body.commandSession;
          lastCommand = 0;
          log(`\n  Connected to the ${r.body.hub} hub as "${cfg.machineName}".`);
          for (const c of Object.values(catalog)) log(`  ${c.label.padEnd(8)} ${!c.installed ? 'not installed' : c.authed ? 'ready' : 'needs sign-in'}${c.hint ? `  ->  ${c.hint}` : ''}`);
          log(`\n  Dashboard: ${base}\n`);
        }
        const r = await post('/api/node/poll', { id: nid, commandSession, catalog: sendCatalog ? catalog : undefined, ack: lastCommand }, 40000);
        if (r.status === 410) {
          // The hub forgot this session. Stop old work before registering a
          // replacement session that may be assigned the same task again.
          await stopRunning();
          nid = null;
          continue;
        }
        if (r.status !== 200) throw new Error(r.body.error || `hub answered ${r.status}`);
        sendCatalog = false;
        delay = 1000;
        for (const cmd of r.body.commands || []) {
          const sequenced = Number.isSafeInteger(cmd.seq) && cmd.seq > 0;
          if (sequenced && cmd.seq <= lastCommand) continue;
          if (cmd.type === 'job') start(cmd);
          else if (cmd.type === 'cancel') { const h = running.get(cmd.jobId); if (h) h.cancel(); }
          else if (cmd.type === 'refresh') { catalog = await detectAll(cfg); sendCatalog = true; }
          // Advance only after handling it. A lost response may replay work
          // that has already finished and disappeared from the running map.
          if (sequenced) lastCommand = cmd.seq;
        }
      } catch (e) {
        if (e.fatal) throw e;
        if (nid) log(`  Lost the hub (${e.message}). Retrying…`);
        // A transport failure does not mean this node restarted. Keep its id
        // and workers; only an explicit 410 starts a fresh session.
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 15000);
      }
    }
  } finally {
    clearInterval(flushTimer);
    await stopRunning();
  }
}

module.exports = { startNode, takePushBatch, MAX_PUSH_BYTES };
