'use strict';
// Scripted stand-ins for the subscriptions, so whole runs can be exercised
// offline and for free. Loaded by src/providers.js when SWITCHBOARD_FAKE=1.
//
// script.handler(call) decides what each agent "says":
//   call = { provider, role: 'lead'|'synth'|'worker', title, job }
//   return { text } | { error, errorKind } and optionally { delay, events }
const script = { handler: null, log: [], signedOut: [] };
const USAGE = { input: 1000, cached: 0, output: 200, cost: 0 };

function roleOf(job) {
  if (job.system && /Reply with ONLY one JSON object/.test(job.system)) return 'lead';
  if (job.system && /Write the final answer/.test(job.system)) return 'synth';
  return 'worker';
}
function install(ADAPTERS) {
  for (const id of ['claude', 'codex', 'grok', 'gemini', 'muse']) {
    ADAPTERS[id] = {
      id,
      async detect() {
        return { installed: true, authed: !script.signedOut.includes(id), bin: `/fake/${id}`, models: { fast: `${id}-fast`, balanced: `${id}-mid`, deep: `${id}-deep`, frontier: `${id}-top` }, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] };
      },
      run(job, info, emit) {
        let finish;
        let timer = null;
        const done = new Promise((r) => { finish = r; });
        const role = roleOf(job);
        const title = (/^# Task: (.*)$/m.exec(job.prompt) || [])[1] || '';
        const call = { provider: id, role, title, job, at: Date.now() };
        script.log.push(call);
        let reply;
        try { reply = (script.handler && script.handler(call)) || {}; } catch (e) { reply = { error: `fake handler threw: ${e.message}` }; }
        if (reply.text === undefined && !reply.error) reply.text = role === 'lead' ? JSON.stringify({ title: 'Test', reply: 'ok', tasks: [] }) : role === 'synth' ? 'Synthesis.' : `Result of ${title}`;
        // An event may carry `at` (ms from the start) to arrive part-way through the run.
        const later = [];
        for (const { at, ...ev } of reply.events || []) {
          if (at) later.push(setTimeout(() => emit({ ...ev, ts: Date.now() }), at)); else emit({ ...ev, ts: Date.now() });
        }
        timer = setTimeout(() => {
          call.endedAt = Date.now();
          finish(reply.error ? { ok: false, error: reply.error, errorKind: reply.errorKind || 'other', usage: reply.usage || USAGE } : { ok: true, text: reply.text, usage: reply.usage || USAGE });
        }, reply.delay || 3);
        return { done, cancel() { clearTimeout(timer); later.forEach(clearTimeout); call.cancelled = true; call.endedAt = Date.now(); finish({ ok: false, cancelled: true, error: 'Stopped', usage: USAGE }); } };
      },
    };
  }
  ADAPTERS.local = { id: 'local', async detect() { return { installed: false, hint: '' }; } };
}

module.exports = { install, script };
