'use strict';
/* Switchboard dashboard. One page, no build step: it mirrors the hub's state,
   kept current over a server-sent event stream, and redraws what changed. */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const LABEL = { claude: 'Claude', codex: 'ChatGPT', grok: 'Grok', gemini: 'Gemini', muse: 'Muse', local: 'Local' };
const PROVIDERS = Object.keys(LABEL);
const CLOUD = ['claude', 'codex', 'grok', 'gemini', 'muse']; // the subscriptions; 'local' is the free Ollama lane
const KINDS = ['plan', 'code', 'review', 'research', 'writing', 'analysis', 'data', 'creative', 'quick'];
const ACTIVE = ['planning', 'waiting', 'working', 'synthesizing'];
const ACCESS = { read: 'Read only', edit: 'Edit files', full: 'Full auto' };
const QUALITY = { economy: 'Economy', balanced: 'Balanced', max: 'Max quality' };
const MARK = '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M8 16C15 16 15 7 24 7M8 16h16M8 16c7 0 7 9 16 9" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="16" r="3.2" class="c-you"/><circle cx="24" cy="7" r="2.6" class="c-claude"/><circle cx="24" cy="16" r="2.6" class="c-codex"/><circle cx="24" cy="25" r="2.6" class="c-grok"/></svg>';
const ICON = {
  dir: '<path d="M2.5 5.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/>',
  markdown: '<path d="M4 2.5h5.5L12.5 5.5v8H4z"/><path d="M6 8h4.5M6 10.5h4.5M6 5.5h2"/>',
  text: '<path d="M4 2.5h5.5L12.5 5.5v8H4z"/><path d="M6 8h4.5M6 10.5h3"/>',
  image: '<rect x="2.5" y="3.5" width="11" height="9" rx="1"/><path d="m3 11 3-3 2.5 2.5L10.5 8.5l3 3"/><circle cx="6" cy="6.3" r=".8"/>',
  video: '<rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="m7 6.2 3 1.8-3 1.8z"/>',
  audio: '<path d="M3 9.5v-3M5.5 11.5v-7M8 10V6M10.5 12.5v-9M13 9.5v-3"/>',
  pdf: '<path d="M4 2.5h5.5L12.5 5.5v8H4z"/><path d="M9.5 2.5v3h3"/>',
  html: '<path d="m6 5.5-3 2.5 3 2.5M10 5.5l3 2.5-3 2.5"/>',
  file: '<path d="M4 2.5h5.5L12.5 5.5v8H4z"/>',
};
const icon = (k) => `<svg class="fi" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k] || ICON.file}</svg>`;

const S = {
  threads: new Map(), runs: new Map(), tasks: new Map(), schedules: new Map(), msgs: new Map(),
  machines: [], usage: { today: {}, week: {} }, cooldowns: {}, apps: {}, handoff: {}, scores: {}, keys: [], connections: { connections: [], discovered: [] }, profile: '', config: {}, configDefaults: {}, hub: {},
  cur: localStorage.getItem('sb.cur') || null,
  sel: null, tab: 'activity', pane: 'agents', scope: 'thread', events: new Map(), bodies: new Map(), draftQuality: null, ready: false,
  attach: [], open: new Set(), unseen: new Set(), showN: 40,
  drafts: new Map(), sending: false, everConnected: false, projectQuery: '', projectFilter: 'all', runDisclosure: new Map(), projectEdits: new Map(),
  recent: { tid: null, entries: null, root: '', error: null }, fmode: 'deliverables', dir: { tid: null, path: '', entries: null },
  fileIndex: new Set(), filesVer: 0,
};

// ------------------------------------------------------------------ api ---
async function api(method, path, body) {
  if (method !== 'GET' && S.everConnected && !S.ready) throw new Error('Disconnected from the main computer. Reconnect before making changes; your draft is kept.');
  const opts = { method, headers: {} };
  if (method !== 'GET' && method !== 'DELETE') { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body || {}); }
  const r = await fetch(path, opts);
  if (r.status === 401) { if (!editorBusy()) askToken(); throw Object.assign(new Error('Sign in first'), { status: 401 }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status, fields: j.fields, impact: j.impact });
  return j;
}
function toast(text, onClick) {
  const t = $('#toast'); t.textContent = text; t.hidden = false; t.onclick = onClick || null; t.classList.toggle('click', !!onClick);
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, onClick ? 7000 : 2800);
}
const guard = (p) => p.catch((e) => toast(e.message));
// Copy text. A page opened over plain http on another computer has no clipboard API, so fall back to the old way.
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

let es = null;
function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.onmessage = (e) => handle(JSON.parse(e.data));
  es.onerror = async () => {
    es.close(); S.ready = false; draw('all');
    try { const r = await fetch('/api/state'); if (r.status === 401) return askToken(); } catch {}
    setTimeout(connect, 2000);
  };
}
function handle(m) {
  if (m.type === 'hello') {
    const st = m.state;
    const again = S.everConnected; S.everConnected = true;
    S.threads = new Map(st.threads.map((t) => [t.id, t]));
    S.runs = new Map(st.runs.map((r) => [r.id, r]));
    S.tasks = new Map(st.tasks.map((t) => [t.id, t]));
    S.schedules = new Map((st.schedules || []).map((s) => [s.id, s]));
    Object.assign(S, { machines: st.machines, usage: st.usage, cooldowns: st.cooldowns, apps: st.apps || {}, handoff: st.handoff || {}, scores: st.scores || {}, keys: st.keys || [], decisions: st.decisions || {}, connections: st.connections || S.connections, profile: st.profile || '', configDefaults: st.configDefaults || {}, hub: st.hub, ready: true });
    receiveConfig(st.config);
    syncThreadDefaults(); syncLeadModels();
    S.msgs.clear(); S.bodies.clear(); S.events.clear();
    if (S.cur && !S.threads.has(S.cur)) setCur(null);
    closeModalIf('token');
    if (S.cur) loadThread(S.cur);
    if (again) toast('Reconnected to the main computer');
    else if (S.threads.size && localStorage.getItem('sb.news') !== NEWS.id && modalKind === null) whatsNew();
    return draw('all');
  }
  if (m.type === 'thread') { S.threads.set(m.thread.id, m.thread); return draw('all'); }
  if (m.type === 'thread-deleted') { S.threads.delete(m.id); S.msgs.delete(m.id); if (S.cur === m.id) selectThread(null); return draw('all'); }
  if (m.type === 'message') {
    const list = S.msgs.get(m.threadId);
    if (list) { const i = list.findIndex((x) => x.id === m.message.id); if (i >= 0) list[i] = m.message; else list.push(m.message); }
    if (m.threadId !== S.cur && m.message.role === 'lead' && m.message.kind !== 'plan') S.unseen.add(m.threadId);
    return draw('all');
  }
  if (m.type === 'run') {
    const before = S.runs.get(m.run.id);
    S.runs.set(m.run.id, m.run);
    if (m.run.threadId === S.cur && before && ACTIVE.includes(before.status) && !ACTIVE.includes(m.run.status)) loadRecent(S.cur);
    return draw('all');
  }
  if (m.type === 'task') {
    const before = S.tasks.get(m.task.id);
    S.tasks.set(m.task.id, m.task);
    if (before && before.status !== m.task.status) S.bodies.delete(m.task.id);
    if (S.sel === m.task.id) { drawDetailHead(); if (S.tab !== 'activity' && before && before.status !== m.task.status) drawDetailBody(); }
    return draw('all');
  }
  if (m.type === 'event') {
    const t = S.tasks.get(m.taskId);
    if (t) { t.last = m.last; t.events = m.events; }
    const list = S.events.get(m.taskId);
    if (list) list.push(m.ev);
    for (const el of $$(`[data-last="${m.taskId}"]`)) if (m.last) el.textContent = plainLine(m.last);
    if (S.sel === m.taskId && S.tab === 'activity' && list) appendEvent(m.ev);
    if (m.ev.t === 'file' && t && t.threadId === S.cur) { clearTimeout(handle.ft); handle.ft = setTimeout(() => loadRecent(S.cur), 1500); }
    return;
  }
  if (m.type === 'status') { Object.assign(S, { machines: m.machines, usage: m.usage, cooldowns: m.cooldowns, apps: m.apps || S.apps, keys: m.keys || S.keys, decisions: m.decisions || S.decisions, connections: m.connections || S.connections }); syncLeadModels(); syncConnectionStatus(); return draw('rail'); }
  if (m.type === 'config') { receiveConfig(m.config); syncThreadDefaults(); return draw('all'); }
  if (m.type === 'profile') { S.profile = m.profile; return; }
  if (m.type === 'schedule') { S.schedules.set(m.schedule.id, m.schedule); return draw('all'); }
  if (m.type === 'schedule-deleted') { S.schedules.delete(m.id); return draw('all'); }
  if (m.type === 'notice') {
    const th = S.threads.get(m.threadId);
    if (m.threadId !== S.cur || document.hidden) toast(`${th ? th.title : 'Switchboard'}: ${m.title}`, () => selectThread(m.threadId));
    if (document.hidden) { document.title = '● Switchboard'; }
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'Switchboard'; });

async function loadThread(tid) {
  if (!S.msgs.has(tid)) {
    try {
      const d = await api('GET', `/api/threads/${tid}`);
      S.msgs.set(tid, d.messages);
    } catch { S.msgs.set(tid, []); }
  }
  if (tid === S.cur) { stickNext = true; draw('all'); loadRecent(tid); }
}
async function loadRecent(tid) {
  if (!tid) return;
  try {
    const d = await api('GET', `/api/threads/${tid}/files?recent=1`);
    if (tid !== S.cur) return;
    S.recent = { tid, entries: d.entries, root: d.root, error: null };
    S.fileIndex = new Set(d.entries.map((e) => e.path));
  } catch (e) {
    if (tid !== S.cur) return;
    S.recent = { tid, entries: [], root: '', error: e.message };
    S.fileIndex = new Set();
  }
  S.filesVer++;
  draw('all');
}
async function loadDir(path) {
  const tid = S.cur;
  S.dir = { tid, path, entries: null };
  drawBoard();
  try {
    const d = await api('GET', `/api/threads/${tid}/files?dir=${encodeURIComponent(path)}`);
    if (S.dir.tid === tid && S.dir.path === path) S.dir.entries = d.entries;
  } catch (e) { S.dir.entries = []; S.dir.error = e.message; }
  drawBoard();
}

// -------------------------------------------------------------- helpers ---
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k' : String(n || 0));
const fmtDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);
const ago = (ms) => { const s = Math.max(0, (Date.now() - ms) / 1000); return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const clockT = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function whenT(ms) {
  const d = new Date(ms);
  const day = d.toDateString() === new Date().toDateString() ? 'today' : d.toDateString() === new Date(Date.now() + 864e5).toDateString() ? 'tomorrow' : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day} at ${clockT(ms)}`;
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function describeSchedule(s) {
  const [h, m] = String(s.at || '09:00').split(':').map(Number);
  const t = `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  if (s.repeat === 'hours') return `Every ${s.hours === 1 ? 'hour' : `${s.hours} hours`}`;
  if (s.repeat === 'once') return `Once${s.date ? ` on ${s.date}` : ''} at ${t}`;
  if (s.repeat === 'weekday') return `Weekdays at ${t}`;
  if (s.repeat === 'week') return `Every ${DAYS[Number(s.dow) || 0]} at ${t}`;
  return `Every day at ${t}`;
}
const tokens = (t) => (t.usage ? t.usage.input + t.usage.output : 0);
// One line of an agent's live output, without Markdown marks, for cards and lists.
const plainLine = (s) => String(s ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1')
  .replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=[\s).,;:!?]|$)/g, '$1$2').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '').replace(/\s+/g, ' ').trim();
// A run's worker steps that ended without a result and can be run again.
const failedSteps = (run) => (run ? runTasks(run).filter((t) => t.role === 'worker' && t.status === 'failed') : []);
// Final answers (not plans or questions) that a run has written so far.
const finalAnswers = (list, runId) => (list || []).filter((m) => m.role === 'lead' && m.runId === runId && !m.kind);
const chip = (p) => (p ? `<span class="chip p-${p}"><i></i>${LABEL[p] || esc(p)}</span>` : '');
const timer = (t) => (t.startedAt ? `<span class="time" data-start="${t.startedAt}" data-end="${t.endedAt || ''}"></span>` : '<span class="time"></span>');
const shortModel = (m) => String(m || '').replace(/^claude-/, '');
const threadRuns = (tid) => [...S.runs.values()].filter((r) => r.threadId === tid);
const runTasks = (r) => r.taskIds.map((i) => S.tasks.get(i)).filter(Boolean);
const level = (th) => (th && th.access) || S.config.access || 'edit';
const openNeeds = (th) => ((th && th.needs) || []).filter((n) => !n.done);
const threadRoot = (th) => (th.cwd || `${S.config.workspaceRoot || ''}/${th.id}`).replace(/\/+$/, '');
const tidy = (p) => String(p || '').replace(/^\/Users\/[^/]+/, '~');
const fileUrl = (tid, p, dl) => `/api/threads/${tid}/file?path=${encodeURIComponent(p)}${dl ? '&download=1' : ''}`;
const EXT = {
  markdown: /\.md$/i, image: /\.(png|jpe?g|gif|webp|avif|svg|heic)$/i, video: /\.(mp4|mov|webm|m4v)$/i, audio: /\.(mp3|wav|m4a|aac|ogg|flac)$/i, pdf: /\.pdf$/i, html: /\.html?$/i,
  text: /\.(txt|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|env|sh|zsh|bash|py|js|mjs|cjs|ts|tsx|jsx|css|scss|xml|plist|sql|rb|go|rs|swift|java|kt|c|h|cpp|cs|php|lua|r|srt|vtt)$/i,
};
const kindOf = (name) => Object.keys(EXT).find((k) => EXT[k].test(name)) || (/\.[a-z0-9]{1,8}$/i.test(name) ? 'file' : 'text');

// A path an agent mentioned, as a path inside this project's folder (or null when it is somewhere else).
function toRel(p, th) {
  p = String(p || '').trim().replace(/^file:\/\//, '');
  if (!p || !th) return null;
  const root = threadRoot(th);
  const home = (/^(\/Users\/[^/]+)/.exec(root) || [])[1];
  if (p.startsWith('~/') && home) p = home + p.slice(1);
  if (p === root) return null;
  if (p.startsWith(root + '/')) return p.slice(root.length + 1);
  if (p.startsWith('/') || p.startsWith('~')) return null;
  return p.replace(/^\.\//, '');
}

function providerState(p) {
  const on = S.machines.filter((m) => m.online && m.catalog && m.catalog[p]);
  const ready = on.filter((m) => m.catalog[p].installed && m.catalog[p].authed);
  const installed = on.filter((m) => m.catalog[p].installed);
  const off = (S.config.disabledProviders || []).includes(p) || (p === 'muse' && !(S.config.muse && S.config.muse.enabled));
  const cool = (S.cooldowns[p] || 0) > Date.now();
  if (p === 'muse' && !installed.length) return { cls: 'off', text: 'Not set up', ready: [], hints: on };
  if (off) return { cls: 'off', text: 'Off', ready: [] };
  if (cool) return { cls: 'warn', text: `Resting until ${clockT(S.cooldowns[p])}`, ready };
  if (ready.length) return { cls: 'ready', text: p === 'local' ? `${ready[0].catalog[p].models.fast}` : ready.length > 1 ? `Sign-in detected on ${ready.length} computers` : 'Sign-in detected', ready };
  if (installed.length) return { cls: p === 'local' ? 'off' : 'warn', text: p === 'local' ? 'Not running' : 'Sign-in needed', ready, hints: p === 'local' ? [] : installed };
  return { cls: 'off', text: 'Not installed', ready, hints: on };
}

// Small, safe Markdown: everything is escaped first, then a known set of marks is added back.
// With a project, paths that point into its folder become links that open the file here.
const mdCache = new Map();
function md(src, th) {
  src = String(src ?? '').replace(/\r/g, '');
  const key = `${th ? th.id : ''}|${th && th.id === S.cur ? S.filesVer : 0}|${src}`;
  if (mdCache.has(key)) return mdCache.get(key);
  const out = mdRender(src, th);
  if (mdCache.size > 300) mdCache.clear();
  mdCache.set(key, out);
  return out;
}
function mdRender(src, th) {
  const blocks = [];
  const codes = [];
  const known = th && th.id === S.cur ? S.fileIndex : null;
  src = src.replace(/```[^\n]*\n([\s\S]*?)(?:\n```|$)/g, (_, code) => { blocks.push(`<pre><code>${esc(code)}</code></pre>`); return `\n\u0001${blocks.length - 1}\u0001\n`; });
  const fileLink = (rel, label) => `<a class="file-link" href="${esc(fileUrl(th.id, rel))}" data-act="open-file" data-path="${esc(rel)}" data-tid="${esc(th.id)}" title="Open ${esc(rel)}">${label}</a>`;
  const inline = (s) => esc(s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0002${codes.length - 1}\u0002`; }))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\[([^\]\n]+)\]\(((?:\/|~|\.\/|file:|[\w.-]+\/)[^)\n]*|[\w.-]+\.\w{1,8})\)/g, (all, label, p) => { const rel = toRel(unesc(p), th); return rel ? fileLink(rel, label) : `<code title="${p}">${label}</code>`; })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/\u0002(\d+)\u0002/g, (_, i) => {
      const c = codes[+i];
      const rel = known && c.length < 300 ? toRel(c, th) : null;
      return rel && known.has(rel) ? fileLink(rel, `<code>${esc(c)}</code>`) : `<code>${esc(c)}</code>`;
    });
  const out = [];
  const lines = src.split('\n');
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const isItem = (l) => /^\s*([-*+]|\d+[.)])\s+/.test(l);
  const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    let m;
    if ((m = /^\u0001(\d+)\u0001$/.exec(l.trim()))) { flush(); out.push(blocks[+m[1]]); i++; continue; }
    if (!l.trim()) { flush(); i++; continue; }
    if ((m = /^(#{1,4})\s+(.*)$/.exec(l))) { flush(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { flush(); out.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(l)) {
      flush(); const q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`); continue;
    }
    if (/\|/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}[\s:|-]*$/.test(lines[i + 1])) {
      flush(); const head = cells(l); i += 2; const rows = [];
      while (i < lines.length && lines[i].trim() && /\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(`<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (isItem(l)) {
      flush(); const tag = /^\s*\d/.test(l) ? 'ol' : 'ul'; const items = [];
      while (i < lines.length && (isItem(lines[i]) || (items.length && /^\s{2,}\S/.test(lines[i])))) {
        if (isItem(lines[i])) items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '')); else items[items.length - 1] += ' ' + lines[i].trim();
        i++;
      }
      out.push(`<${tag}>${items.map((x) => { const box = /^\[( |x|X)\]\s+/.exec(x); return `<li${box ? ` class="task ${box[1] === ' ' ? '' : 'done'}"` : ''}>${inline(box ? x.slice(box[0].length) : x)}</li>`; }).join('')}</${tag}>`); continue;
    }
    para.push(l); i++;
  }
  flush();
  return out.join('');
}
// Where to cut a long answer for its preview: at the end of a paragraph near `max`.
function cutAt(text, max) {
  const i = text.lastIndexOf('\n\n', max);
  return i > max * 0.5 ? i : max;
}

// ----------------------------------------------------------------- draw ---
let pending = null;
let stickNext = false;
function draw(what) {
  pending = pending === 'all' || what === 'all' ? 'all' : what;
  if (draw.raf) return;
  draw.raf = requestAnimationFrame(() => {
    draw.raf = null;
    const w = pending; pending = null;
    drawRail();
    if (w === 'all') { drawChat(); drawBoard(); }
    syncDrawers(); syncDetail(); tick();
  });
}
// Bring `box` to hold exactly `items` ({ key, cls, html }), touching only what changed,
// so text you have selected or a video that is playing is left alone.
function reconcile(box, items) {
  const old = new Map();
  for (const el of [...box.children]) { if (el._key === undefined) el.remove(); else old.set(el._key, el); }
  let prev = null;
  for (const it of items) {
    let el = old.get(it.key);
    if (el) old.delete(it.key);
    if (!el || el._sig !== it.html || el.className !== it.cls) {
      const n = document.createElement('div');
      n._key = it.key; n._sig = it.html; n.className = it.cls; n.innerHTML = it.html;
      if (el) el.replaceWith(n);
      el = n;
    }
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== el) box.insertBefore(el, want);
    prev = el;
  }
  for (const el of old.values()) el.remove();
}
function tick() {
  for (const el of $$('[data-start]')) el.textContent = fmtDur((el.dataset.end ? Number(el.dataset.end) : Date.now()) - Number(el.dataset.start));
}
setInterval(tick, 1000);

// Runtime facts own status. Conversation text remains a historical record.
function taskState(t) {
  if (['queued', 'running'].includes(t.status) && t.waiting) return 'Waiting for ' + t.waiting;
  return ({ running: 'Running', queued: 'Waiting', handoff: 'Assisted handoff', done: 'Response finished', failed: 'Failed', skipped: 'Not run', cancelled: 'Stopped' })[t.status] || t.status || 'Not started';
}
function workspaceStatus(th) { return Workspace.projectStatus(th, [...S.runs.values()], [...S.tasks.values()], S.ready); }
function statusBadge(status) { return `<span class="status-badge ${esc(status.tone || 'neutral')}">${esc(status.label)}</span>`; }
function statusAction(status) {
  if (status.action === 'resolve-setup') return `<button class="btn" data-act="resolve-project" data-id="${esc(S.runs.get(status.runId)?.threadId || S.cur || '')}">Resolve setup</button>`;
  if (status.action === 'review-approval') return `<button class="btn" data-act="review-approval" data-id="${esc(status.runId)}">Review approval</button>`;
  if (status.taskId) return `<button class="ghost" data-act="task" data-id="${esc(status.taskId)}">${status.action === 'handoff' ? 'Open handoff' : status.action === 'retry' ? 'Review recovery' : 'Inspect task'}</button>`;
  if (status.runId) return `<button class="ghost" data-act="inspect-run" data-id="${esc(status.runId)}">View run</button>`;
  return '';
}
function drawWorkspace(th) {
  const banner = $('#connectionBanner');
  if (banner) { banner.hidden = S.ready; banner.textContent = S.everConnected ? 'Disconnected from the main computer. Showing the last known state. Drafts are kept; reconnect before sending or saving.' : 'Connecting to the main computer…'; }
  const box = $('#runStatus');
  if (box) {
    box.hidden = !th;
    if (th) {
      const st = workspaceStatus(th);
      const html = `<div>${statusBadge(st)}${th.archived ? '<span class="status-badge neutral">Archived</span>' : ''}<p>${esc(st.detail)}</p><small>${st.lastActivity ? 'Last activity ' + ago(st.lastActivity) + '. ' : ''}${st.activeRuns ? st.activeRuns + ' active run' + (st.activeRuns === 1 ? '' : 's') + '.' : 'No active runs.'}</small></div><div class="actions">${S.ready ? statusAction(st) : ''}</div>`;
      stableHTML(box, html);
    }
  }
  const setup = $('#runSetup');
  if (setup) {
    const lead = (th && th.lead) || S.config.lead || { provider: 'auto', model: '' };
    const q = (th && th.quality) || S.draftQuality || S.config.quality || 'balanced';
    const selected = (th && th.connections) || [];
    stableHTML(setup, `<button type="button" data-act="${th ? 'thread-modal' : 'app-defaults'}">Project Manager: ${esc(leadLabel(lead))}</button><button type="button" data-act="${th ? 'thread-modal' : 'app-defaults'}">Workers: ${esc(QUALITY[q] || q)}</button><button type="button" data-act="${th ? 'project-connections' : 'resources'}">Tools: ${selected.length} selected</button><span>Next run${th && th.quality ? ' · project quality' : ' · app quality default'}</span>`);
  }
  const intent = $('#sendIntentWrap');
  if (intent) intent.hidden = !th;
  const sendButton = $('#send');
  if (sendButton) sendButton.disabled = S.sending || !S.ready;
}
function stableHTML(box, html) {
  if (!box || (box._html === html && box._htmlContent === box.innerHTML)) return;
  const focused = document.activeElement;
  const owned = box.contains && box.contains(focused);
  const key = owned && focused.dataset ? { act: focused.dataset.act, id: focused.dataset.id, path: focused.dataset.path, domId: focused.id, text: focused.textContent } : null;
  const scroll = box.scrollTop;
  box.innerHTML = html; box._html = html; box._htmlContent = box.innerHTML;
  if (scroll !== undefined) box.scrollTop = scroll;
  if (key) {
    const target = $$('button, a, input, select, textarea, summary', box).find((n) => key.domId ? n.id === key.domId : n.dataset && n.dataset.act === key.act && n.dataset.id === key.id && n.dataset.path === key.path && n.textContent === key.text);
    if (target && target.focus) target.focus({ preventScroll: true });
  }
}
function disclosure(key) { return `data-disclosure="${esc(key)}" ${S.open.has(key) ? 'open' : ''}`; }
function runCard(run, expanded = false, showProject = false) {
  const ts = runTasks(run), st = Workspace.runSummary(run, ts), th = S.threads.get(run.threadId);
  const lead = ts.find((t) => t.role === 'lead' && t.provider);
  const result = finalAnswers(S.msgs.get(run.threadId) || [], run.id).slice(-1)[0];
  const metadata = [run.lead ? 'Project Manager choice: ' + leadLabel(run.lead) : lead ? 'Project Manager: ' + LABEL[lead.provider] + (lead.model ? ' · ' + lead.model : '') : 'Project Manager: automatic', 'Workers: ' + (QUALITY[run.quality] || run.quality || 'Balanced'), run.intent && run.intent !== 'auto' ? 'Send intent: ' + run.intent : ''].filter(Boolean);
  return `<details class="run-card" data-run="${esc(run.id)}" ${(S.runDisclosure.has(run.id) ? S.runDisclosure.get(run.id) : expanded || S.open.has('run:' + run.id)) ? 'open' : ''}><summary>${statusBadge(st)}<strong>${esc(run.request || 'Request')}</strong><small>${whenT(run.createdAt)}</small></summary>
    ${showProject && th ? `<button class="link" data-act="thread" data-id="${th.id}">${esc(th.title)}</button>` : ''}
    <p>${esc(st.detail)}</p><small>${metadata.map(esc).join(' · ')}</small>
    ${decisionDetails(run)}
    <div class="run-outcome"><b>Execution: ${st.counts.finished} of ${st.counts.total} worker responses finished.</b><p>Finished responses do not prove the requested outcome. Check the result and its verification evidence before using or publishing it.</p>${result ? `<button class="link" data-act="view-answer" data-id="${run.id}">Read latest result</button>` : !S.msgs.has(run.threadId) ? `<button class="link" data-act="view-answer" data-id="${run.id}">Open project result</button><small>Messages not loaded yet.</small>` : '<small>No final result recorded yet.</small>'}</div>
    <div class="actions">${statusAction(st)}${ACTIVE.includes(run.status) ? `<button class="ghost danger" data-act="stop-run" data-id="${run.id}">Stop this run</button>` : ''}</div>
    ${ts.filter((t) => t.role === 'worker').map(card).join('') || '<p class="hint-p">No worker steps. The Project Manager may answer directly or be waiting to plan.</p>'}
    ${ts.some((t) => t.role !== 'worker') ? `<details class="run-history" ${disclosure('lead:' + run.id)}><summary>Project Manager planning &amp; summary (${ts.filter((t) => t.role !== 'worker').length})</summary>${ts.filter((t) => t.role !== 'worker').map(card).join('')}</details>` : ''}</details>`;
}
function assessmentNotice(message) {
  if (message.assessment?.status !== 'needs-review') return '';
  const unresolved = (message.assessment.criteria || []).filter((c) => c.probability == null || c.probability < 0.85);
  return `<div class="edit-message bad"><b>Completion assessment: follow-up needed.</b><p>${esc(unresolved.length ? unresolved.map((c) => c.text).join('; ') : 'The remaining evidence needs review.')}</p><small>This model assessment supplements actual verification. The answer below is preserved as delivered.</small></div>`;
}
function decisionDetails(run) {
  if (!run.decisionSettings?.enabled) return '<small>Decision checks: off for this run.</small>';
  const log = run.decisions || {}, calls = log.calls || [], u = log.usage || {};
  const label = { supported: 'Supplied evidence supports the requirements', 'needs-review': 'Follow-up or verification needed', unavailable: 'Assessment unavailable; existing workflow used' }[run.assessment?.status] || (ACTIVE.includes(run.status) ? 'Checks in progress' : 'No completion assessment');
  return `<details class="run-history"><summary>Decision checks: ${esc(label)}</summary><p>${calls.length} calls · ${fmtTok((u.input || 0) + (u.output || 0))} reported tokens · $${Number(u.estimatedCost || 0).toFixed(6)} estimated API cost · ${log.repairs || 0} focused corrections${log.limited ? ' · call limit reached' : ''}${log.unknownUsage ? ' · some usage unavailable' : ''}</p><small>Estimated standard API pricing. Cache tokens are included once. A model assessment supplements actual checks.</small>${(run.assessment?.criteria || []).map((c) => `<p>${esc(c.text)} — ${c.probability == null ? 'uncertain' : Math.round(c.probability * 100) + '% model estimate'}</p>`).join('')}${calls.map((c) => `<p>${esc(c.stage)}: ${esc(c.status)}${c.ms != null ? ' · ' + fmtDur(c.ms) : ''}${c.error ? ' · ' + esc(c.error) : ''}</p>`).join('')}</details>`;
}
function resourceModal(tab = 'models') {
  const tabs = [['models', 'Models & subscriptions'], ['tools', 'Tools & accounts'], ['computers', 'Computers']];
  const modelCards = PROVIDERS.map((p) => {
    const st = providerState(p), u = (S.usage.today || {})[p] || {};
    const machines = S.machines.filter((m) => (m.catalog || {})[p]?.installed).map((m) => m.name + (m.online ? '' : ' (offline)'));
    return `<article class="resource-card"><h3>${esc(Workspace.providerLabel(p))}</h3>${statusBadge({label:st.text,tone:st.cls === 'ready' ? 'ok' : 'warn'})}<p>${p === 'local' ? 'Automatic worker for easy, tool-free tasks. No web or tools; excluded from Max worker quality.' : p === 'muse' ? 'Optional command-line worker, not the Muse desktop app. Cannot lead.' : 'Automatic model work through your signed-in subscription CLI. Desktop chats and their tools are not inherited.'}</p><small>${esc(machines.join(', ') || 'Not detected on a connected computer')}. ${fmtTok((u.input || 0) + (u.output || 0))} reported tokens today. Remaining allowance is unknown.</small><button class="ghost" data-act="sub" data-id="${p}">Models, setup & test evidence</button></article>`;
  }).join('');
  const toolCards = (S.config.connections || []).map((c) => {
    const state = connectionState(c), evidence = { ...c, ...state, status: state.status || state.state };
    const used = [...S.threads.values()].filter((t) => (t.connections || []).includes(c.id));
    return `<article class="resource-card"><h3>${esc(c.name)}${c.account ? ' · ' + esc(c.account) : ''}</h3><span class="status-badge neutral">${esc(Workspace.resourceType(c))}</span><p>${esc(Workspace.connectionLabel(evidence))}</p><small>${esc(state.message || '')}</small><p>${c.provider ? 'Through ' + esc(Workspace.providerLabel(c.provider)) + ' · ' : ''}${esc((S.machines.find((m) => m.id === c.machine) || {}).name || (c.machine === 'hub' ? 'Main computer' : c.machine || 'Main computer'))}</p><small>Selected by ${used.length} project${used.length === 1 ? '' : 's'}. ${S.cur ? ((S.threads.get(S.cur)?.connections || []).includes(c.id) ? 'Selected for this project.' : 'Not selected for this project.') : ''}</small><div class="actions"><button class="ghost" data-act="connection-setup" data-id="${esc(c.id)}">Review setup</button>${S.cur ? '<button class="ghost" data-act="project-connections">Choose for this project</button>' : ''}</div></article>`;
  }).join('') || '<p>No shared tools or accounts yet. Add a connection, finish setup, then choose it for a project.</p>';
  const computerCards = S.machines.map((m) => `<article class="resource-card"><h3>${esc(m.name)}</h3>${statusBadge({label:m.online ? 'Online' : 'Offline',tone:m.online?'ok':'warn'})}<p>${m.isHub ? 'Main computer: owns project history, settings and shared credentials.' : 'Worker: lends its own signed-in subscriptions.'}</p><small>${m.running || 0} running tasks. ${Object.keys(m.catalog || {}).filter((p) => m.catalog[p]?.authed).map((p)=>esc(Workspace.providerLabel(p))).join(', ') || 'No signed-in model workers detected.'}</small><p>Folders stay on the computer that owns them. Credentials and files are not automatically copied between computers.</p></article>`).join('');
  openModal('resources', `<h2>Models & tools</h2><p class="sub-h">Models do the thinking. Tools connect accounts and services. Computers run the work. An installed desktop app is an assisted handoff, not an automatic worker.</p><div class="tabs stabs" role="tablist" aria-label="Resource types">${tabs.map(([id,label])=>`<button role="tab" aria-selected="${id===tab}" tabindex="${id===tab?0:-1}" aria-controls="resourcePanel" data-act="resource-tab" data-id="${id}" class="${id===tab?'on':''}">${label}</button>`).join('')}</div><div id="resourcePanel" role="tabpanel" aria-label="${tabs.find(([id])=>id===tab)?.[1] || 'Resources'}" class="resource-grid">${tab==='models'?modelCards:tab==='tools'?toolCards:computerCards}</div><div class="editor-footer"><small>Local setup evidence is not a guarantee of service access. Project selections do not isolate native plugins or OS permissions.</small><button class="ghost" data-act="connections-settings">Manage connections</button><button class="btn" data-act="close-modal">Close</button></div>`);
}
async function revealRunMessage(id, approval = false) {
  const run = S.runs.get(id); if (!run) return;
  if (run.threadId !== S.cur) selectThread(run.threadId);
  await loadThread(run.threadId);
  if (S.cur !== run.threadId) return;
  const list = S.msgs.get(run.threadId) || [];
  const msg = approval ? list.find((m) => m.runId === id && m.kind === 'approval' && Workspace.approvalState(run, m.approval || {}).actionable) : finalAnswers(list, id).slice(-1)[0];
  if (!msg) return toast(approval ? 'This run no longer needs approval.' : 'No final result is recorded for this run. Inspect its work and errors.');
  S.showN = Math.max(S.showN, list.length - list.indexOf(msg)); S.open.add(msg.id); drawChat(); setBoardOpen(false);
  const row = [...$('#messages').children].find((r) => r._key === msg.id);
  if (row) { row.tabIndex = -1; row.scrollIntoView?.({ block: 'center' }); row.focus?.({ preventScroll: true }); }
}
function setBoardOpen(open, restore = true) {
  const board = $('#board'), toggle = $('#toggleBoard');
  if (!board) return;
  board.classList.toggle('open', open);
  if (toggle?.setAttribute) toggle.setAttribute('aria-expanded', String(open));
  syncDrawers();
  if (window.matchMedia('(max-width: 1220px)').matches) {
    if (open) { setRailOpen(false, false); ($('#closeBoard') || board).focus?.(); }
    else if (restore) toggle?.focus?.();
  }
}
function syncDrawers() {
  const rail = $('#rail'), board = $('#board'), chat = $('#chat');
  const narrow = window.matchMedia('(max-width: 760px)').matches;
  const overlay = window.matchMedia('(max-width: 1220px)').matches;
  const railOpen = narrow && !!rail?.classList.contains('open');
  const boardOpen = overlay && !!board?.classList.contains('open');
  if (rail) { rail.inert = (narrow && !railOpen) || boardOpen; rail.setAttribute?.('aria-hidden', String(narrow && !railOpen)); }
  if (board) { board.inert = (overlay && !boardOpen) || railOpen; board.setAttribute?.('aria-hidden', String(overlay && !boardOpen)); }
  if (chat) chat.inert = railOpen || boardOpen;
  if (!activeOverlay()) {
    const focused = document.activeElement;
    if (board?.inert && board.contains?.(focused)) $('#toggleBoard')?.focus?.();
    else if (rail?.inert && rail.contains?.(focused)) (boardOpen ? $('#closeBoard') : $('#toggleRail'))?.focus?.();
    else if (chat?.inert && chat.contains?.(focused)) (railOpen ? $('#closeRail') : $('#closeBoard'))?.focus?.();
  }
}
function containDrawerFocus(e) {
  if (activeOverlay() || e.key !== 'Tab') return false;
  const rail = $('#rail'), board = $('#board');
  const target = window.matchMedia('(max-width: 760px)').matches && rail?.classList.contains('open') ? rail : window.matchMedia('(max-width: 1220px)').matches && board?.classList.contains('open') ? board : null;
  if (!target) return false;
  const nodes = focusableElements(target), first = nodes[0], last = nodes[nodes.length - 1];
  if (!first) return false;
  if (e.shiftKey && (document.activeElement === first || !target.contains(document.activeElement))) { e.preventDefault(); last.focus(); return true; }
  if (!e.shiftKey && (document.activeElement === last || !target.contains(document.activeElement))) { e.preventDefault(); first.focus(); return true; }
  return false;
}

function drawRail() {
  const threads = Workspace.filterProjects([...S.threads.values()], { query: S.projectQuery, filter: S.projectFilter }, [...S.runs.values()], [...S.tasks.values()]);
  $('#threads').innerHTML = threads.map((t) => {
    const state = workspaceStatus(t), n = openNeeds(t).length;
    return `<div class="project-row ${t.id === S.cur ? 'on' : ''}"><button data-act="thread" data-id="${t.id}" class="project-select ${t.id === S.cur ? 'on' : ''}" ${t.id === S.cur ? 'aria-current="page"' : ''}><span>${esc(t.title)}</span><small>${esc(t.archived ? 'Archived · ' + state.label : state.label)}${n ? ' · ' + n + ' needs attention' : ''}${S.unseen.has(t.id) ? ' · new answer' : ''}</small></button></div>`;
  }).join('') || '<div class="rail-quiet">No matching projects.</div>';

  const today = S.usage.today || {};
  const max = Math.max(1, ...PROVIDERS.map((p) => (today[p] ? today[p].input + today[p].output : 0)));
  $('#subs').innerHTML = PROVIDERS.map((p) => {
    const st = providerState(p);
    const u = today[p] || { input: 0, output: 0, tasks: 0 };
    const tok = u.input + u.output;
    const use = tok ? `${fmtTok(tok)} tokens today, ${u.tasks} run${u.tasks === 1 ? '' : 's'}` : p === 'local' ? 'Free, for easy tasks' : p === 'muse' && st.cls === 'off' ? 'Muse Code, optional' : 'Unused today';
    return `<button class="sub p-${p} ${st.cls}" data-act="sub" data-id="${p}"><i class="lamp"></i><b>${p === 'muse' ? 'Muse Code' : LABEL[p]}</b><span class="st">${esc(st.text)}</span>
      <span class="use">${use} · allowance unknown</span></button>`;
  }).join('');
  $('#machines').innerHTML = S.machines.map((m) => `<div class="machine ${m.online ? '' : 'offline'}"><i class="lamp"></i><span>${esc(m.name)}</span><span class="tag">${m.running ? `${m.running} running, ` : ''}${m.isHub ? 'hub' : m.online ? 'node' : 'offline'}</span></div>`).join('');

  const ready = CLOUD.filter((p) => providerState(p).cls === 'ready' || providerState(p).cls === 'warn' && providerState(p).ready.length);
  const names = ready.map((p) => LABEL[p]);
  $('#composerHint').textContent = !S.ready ? 'Connecting…' : names.length ? `${names.length} subscription${names.length === 1 ? '' : 's'} detected` : 'No subscription is signed in yet';
}

// The patch panel: one line per agent working on a request.
function bay(run) {
  const workers = runTasks(run).filter((t) => t.role === 'worker');
  if (!workers.length) return '';
  const tok = runTasks(run).reduce((a, t) => a + tokens(t), 0);
  const rows = workers.map((t) => {
    const route = t.status === 'queued' ? (t.waiting ? `Waiting for ${esc(t.waiting)}` : 'Queued')
      : t.app ? `${esc(appName(t))} app${t.status === 'handoff' ? ', waiting for you' : ''}`
      : t.provider ? `${LABEL[t.provider] || esc(t.provider)}${t.model ? ` ${esc(shortModel(t.model))}` : ''}` : '';
    return `<button class="line ${t.status} ${t.provider && t.status !== 'queued' ? `p-${t.provider}` : ''} ${t.id === S.sel ? 'on' : ''}" data-act="task" data-id="${t.id}">
      <i class="lamp"></i><span class="tt">${esc(t.title)}</span><span class="route">${route}</span>${t.status === 'queued' ? '<span class="time"></span>' : timer(t)}</button>`;
  }).join('');
  const active = ACTIVE.includes(run.status);
  const doneN = workers.filter((t) => t.status === 'done').length;
  return `<div class="bay">${rows}<div class="bay-foot"><span>${doneN} of ${workers.length} responses finished${tok ? `, ${fmtTok(tok)} tokens` : ''}</span>${active ? `<button data-act="stop-run" data-id="${run.id}">Stop</button>` : ''}</div></div>${workers.filter((t) => t.status === 'handoff').map(handCard).join('')}`;
}
// A step for an app only you can start (the Muse app, say): the brief is ready, and the result finds its own way back.
const appName = (t) => (t.handoff && t.handoff.name) || (S.handoff[t.app] || {}).name || 'your';
function handCard(t) {
  const name = esc(appName(t));
  const h = t.handoff || {};
  return `<div class="card-note hand"><div><b>A step for the ${name} app: ${esc(t.title)}</b>
    <p>Only you can start ${name} working. Paste the brief into it and send. ${h.report ? `When ${name} saves its report in this project's folder, the work here carries on by itself; or paste its reply.` : `When it is done, paste its reply here.`}</p>${h.openedAt ? `<small>Brief copied ${ago(h.openedAt)}. Waiting for ${name}.</small>` : ''}</div>
    <div class="row"><button class="btn" data-act="hand-open" data-id="${t.id}">Copy the brief and open ${name}</button><button class="ghost" data-act="hand-reply" data-id="${t.id}">Paste its reply</button><button class="ghost" data-act="hand-skip" data-id="${t.id}">Skip</button></div></div>`;
}
function scheduleCard(sid) {
  const s = S.schedules.get(sid);
  if (!s) return '';
  return `<div class="card-note"><div><b>${esc(describeSchedule(s))}</b><p>${esc(s.text)}</p>${s.enabled && s.nextAt ? `<small>Next run ${whenT(s.nextAt)}</small>` : ''}</div>
    <div class="row">${s.enabled ? '<span class="pill ok">On</span>' : `<button class="btn" data-act="sched-toggle" data-id="${s.id}" data-on="1">Turn on</button>`}<button class="ghost" data-act="sched-edit" data-id="${s.id}">Edit</button></div></div>`;
}
const THUMB = (up) => `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" ${up ? '' : 'style="transform:rotate(180deg)"'}><path d="M6.5 9 9.3 3.2c1.1 0 2 .9 2 2V8h3.6c.9 0 1.6.8 1.4 1.7l-1 5c-.1.7-.7 1.3-1.4 1.3H6.5zM6.5 9H4v7h2.5"/></svg>`;

function msgItem(m, th, isLast, list = []) {
  if (m.role === 'user') {
    const files = (m.files || []).map((f) => `<button class="att" data-act="open-file" data-path="${esc(f)}">${icon(kindOf(f))}${esc(f.split('/').pop())}</button>`).join('');
    return { key: m.id, cls: `msg user${m.scheduled ? ' scheduled' : ''}`, html: `${m.scheduled ? '<div class="by">Sent by a schedule</div>' : ''}${m.text ? `<div class="bubble">${esc(m.text)}</div>` : ''}${files ? `<div class="atts">${files}</div>` : ''}` };
  }
  const run = m.runId && S.runs.get(m.runId);
  const leadTask = run && runTasks(run).find((t) => t.role === 'lead' && t.provider);
  const who = `<div class="who">${MARK}<span>Project Manager${leadTask ? ' · ' + esc(LABEL[leadTask.provider]) + (leadTask.model ? ' · ' + esc(shortModel(leadTask.model)) : '') : ''}</span></div>`;
  if (m.kind === 'plan') {
    return { key: m.id, cls: 'msg lead plan', html: `${who}<div class="md">${md(m.text, th)}</div>${run ? bay(run) : ''}${m.scheduleId ? scheduleCard(m.scheduleId) : ''}` };
  }
  if (m.kind === 'approval') {
    const a = m.approval || {};
    const approval = Workspace.approvalState(run, a);
    const done = !approval.actionable && !a.choice ? `<div class="ask-done">${esc(approval.label)}. This historical request cannot change access.</div>` : a.choice ? `<div class="ask-done">${a.choice === 'allow' ? `Access to ${ACCESS[a.want]} was allowed for this project at that time.` : a.choice === 'cancel' ? 'This approval was cancelled.' : 'Continued without the extra access.'}</div>`
      : `<div class="row"><button class="btn" data-act="approve" data-id="${m.runId}" data-approval="${esc(a.id || '')}" data-choice="allow">Allow ${ACCESS[a.want]} in this project</button><button class="ghost" data-act="approve" data-id="${m.runId}" data-approval="${esc(a.id || '')}" data-choice="limited">Try without it</button><button class="ghost" data-act="approve" data-id="${m.runId}" data-approval="${esc(a.id || '')}" data-choice="cancel">Cancel</button></div>
        <small>${a.want === 'full' ? 'System access (Full auto) permits eligible workers outside this folder and on the network. ChatGPT remains workspace-restricted. It applies only to this project.' : 'Edit files lets this project\'s agents write in its folder and run commands inside it.'}</small>`;
    return { key: m.id, cls: 'msg lead ask', html: `${who}<div class="ask-card"><div class="md">${md(m.text, th)}</div>${done}</div>` };
  }
  // A final answer. Re-running a step writes a fresh answer for the same run;
  // the earlier one folds away so the conversation does not repeat itself.
  const answers = m.runId ? finalAnswers(list, m.runId) : [];
  const nth = answers.indexOf(m);
  if (nth >= 0 && nth < answers.length - 1 && !S.open.has(m.id)) {
    return { key: m.id, cls: 'msg lead superseded', html: `${who}<div class="replaced"><span>Earlier answer, replaced after a step was run again.</span><button class="link" data-act="expand" data-id="${m.id}">Show it</button></div>` };
  }
  const updated = nth > 0 ? '<div class="updated-tag">Updated answer after a step was run again</div>' : '';
  const long = m.text.length > 3600 && !S.open.has(m.id);
  const body = long ? `${md(m.text.slice(0, cutAt(m.text, 1900)), th)}<div class="more"><button class="link" data-act="expand" data-id="${m.id}">Show the rest</button><span>${Math.round(m.text.length / 1000)}k characters in all</span></div>` : md(m.text, th);
  const extras = [];
  if (m.blocked && level(th) !== 'full') {
    extras.push(m.blocked.done ? '<div class="ask-done">Access raised, and those tasks were run again.</div>'
      : `<div class="card-note warn"><div><b>${m.blocked.count} command${m.blocked.count > 1 ? 's were' : ' was'} refused at this project's access level</b><p>${m.blocked.want === 'full' ? 'Full auto lets agents run commands anywhere on this computer and on the network, in this project only.' : 'Edit files lets agents write in this project\'s folder and run commands inside it.'}</p></div><div class="row"><button class="btn" data-act="escalate" data-id="${m.runId}">Allow ${ACCESS[m.blocked.want]} and run those again</button></div></div>`);
  }
  if (m.scheduleId) extras.push(scheduleCard(m.scheduleId));
  // A run that ended with steps unfinished offers the way back in, right here.
  const failed = run && !ACTIVE.includes(run.status) && nth === answers.length - 1 ? failedSteps(run) : [];
  if (failed.length) {
    extras.push(`<div class="card-note warn"><div><b>${failed.length === 1 ? `“${esc(failed[0].title)}” did not finish` : `${failed.length} steps did not finish`}</b><p>${esc(plainLine(failed[0].error || 'It stopped without a result.')).slice(0, 220)}</p></div>
      <div class="row"><button class="btn" data-act="retry-failed" data-id="${run.id}">Run ${failed.length === 1 ? 'it' : 'them'} again</button><button class="ghost" data-act="task" data-id="${failed[0].id}">See what happened</button></div></div>`);
  }
  const reports = [m.report, ...(m.reports || [])].filter(Boolean);
  const via = m.via && S.tasks.get(m.via);
  const workers = run ? runTasks(run).filter((t) => t.role === 'worker' && t.status === 'done') : [];
  const foot = [];
  for (const r of [...new Set(reports)]) foot.push(`<button class="att" data-act="open-file" data-path="${esc(r)}">${icon('markdown')}Open the full result</button>`);
  if (via) foot.push(`<button class="link" data-act="task" data-id="${via.id}">From ${LABEL[via.provider] || 'a worker'}</button>`);
  if (workers.length) foot.push(`<span class="fb"><button class="${m.feedback > 0 ? 'on' : ''}" data-act="fb" data-id="${m.runId}" data-v="${m.feedback > 0 ? 0 : 1}" title="Good answer: send more work like this the same way" aria-label="Good answer">${THUMB(true)}</button><button class="${m.feedback < 0 ? 'on' : ''}" data-act="fb" data-id="${m.runId}" data-v="${m.feedback < 0 ? 0 : -1}" title="Poor answer: try a different subscription for this kind of work" aria-label="Poor answer">${THUMB(false)}</button></span>`);
  if (isLast && m.options && m.options.length) extras.push(`<div class="options">${m.options.map((o) => `<button data-act="say" data-text="${esc(o)}">${esc(o)}</button>`).join('')}</div>`);
  if (isLast && m.next) extras.push(`<button class="next" data-act="say" data-text="${esc(m.next)}"><span>Next step</span><b>${esc(m.next)}</b><i>Send</i></button>`);
  return { key: m.id, cls: `msg lead${m.error ? ' error' : ''}`, html: `${who}${updated}${assessmentNotice(m)}<div class="md">${body}</div>${foot.length ? `<div class="foot">${foot.join('')}</div>` : ''}${extras.join('')}` };
}

function drawChat() {
  const th = S.cur && S.threads.get(S.cur);
  const box = $('#messages');
  const title = $('#title');
  if (document.activeElement !== title) title.value = th ? th.title : 'New project';
  title.disabled = !th;
  $('#threadSettings').hidden = !th;

  const explicitQuality = (th ? th.quality : S.draftQuality) || '';
  const q = explicitQuality || S.config.quality || 'balanced';
  // The quality in effect is always the one lit. When it comes from Settings
  // the lit button is drawn lighter and "Use default" is not offered.
  const qBox = $('#quality');
  qBox.classList.toggle('inherited', !explicitQuality);
  qBox.title = explicitQuality ? `${QUALITY[q]} for this project` : `${QUALITY[q] || q}, from Settings`;
  for (const b of qBox.children) {
    if (b.dataset.q === '') { b.hidden = !explicitQuality; continue; }
    b.classList.toggle('on', b.dataset.q === q);
    b.setAttribute('aria-pressed', String(b.dataset.q === q));
  }
  const lv = level(th);
  const machineId = (th && th.machine) || S.config.defaultMachine || S.hub.id;
  const machine = S.machines.find((m) => m.id === machineId);
  const mach = machineId === 'any' ? 'Any computer' : machine ? machine.name + (machine.online ? '' : ' (offline)') : th && th.machine ? machineId + ' (unavailable)' : (S.hub.name || 'Hub') + ' (preferred computer unavailable)';
  // One compact tag per setting. A dot marks a choice made for this project;
  // the rest follow Settings. Every tag opens the place to change it.
  const tag = (label, own, extra = '', act = 'thread-modal', more = '') => `<button type="button" data-act="${act}" ${more} class="${own ? 'own ' : ''}${extra}" title="${own ? 'Set for this project' : 'Follows Settings'}. Click to change.">${label}</button>`;
  stableHTML($('#threadMeta'), th
    ? tag(esc(th.cwd ? tidy(th.cwd) : 'Own folder'), !!th.cwd, '', 'pane', 'data-id="files"')
      + tag(ACCESS[lv], !!th.access, lv === 'full' ? 'full' : '')
      + tag(esc(mach), !!th.machine)
      + (Object.keys(th.strengths || {}).length ? tag('Custom routing', true) : '')
      + (th.goal ? `<button type="button" data-act="pane" data-id="project" class="goal" title="${esc(th.goal)}">${esc(th.goal)}</button>` : '')
    : '<span>Describe what you want done. The project gets its own folder.</span>');

  drawWorkspace(th);
  const bar = $('#needsBar');
  const needs = openNeeds(th);
  bar.hidden = !needs.length;
  if (needs.length) stableHTML(bar, `<i class="lamp ask"></i><b>${needs.length} thing${needs.length > 1 ? 's' : ''} waiting on you</b><span>${esc(needs[0].text)}</span><button class="link" data-act="pane" data-id="project">Show</button>`);

  if (!th) { box._empty = true; box.innerHTML = emptyState(); return; }
  if (box._empty) { box._empty = false; box.innerHTML = ''; }
  const msgs = S.msgs.get(th.id);
  if (!msgs) { box.innerHTML = '<div class="quiet">Loading…</div>'; return; }
  const stick = stickNext || box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const runs = threadRuns(th.id);
  const items = [];
  const from = Math.max(0, msgs.length - S.showN);
  if (from > 0) items.push({ key: 'earlier', cls: 'earlier', html: `<button class="link" data-act="earlier">Show ${Math.min(40, from)} earlier messages</button>` });
  msgs.slice(from).forEach((m, i, list) => {
    items.push(msgItem(m, th, i === list.length - 1, msgs));
    if (m.role === 'user') {
      const run = runs.find((r) => r.userMessageId === m.id);
      if (run && run.status === 'planning') {
        const lead = runTasks(run).find((t) => t.role === 'lead' && ['queued', 'running'].includes(t.status));
        items.push({ key: `p:${run.id}`, cls: 'msg lead', html: `<div class="thinking-line"><i class="lamp ${lead && lead.status === 'queued' ? '' : 'run'}"></i>${lead && lead.status === 'queued' ? 'Planning is waiting for ' + esc(lead.waiting || 'a free slot') : 'The Project Manager is planning'} ${lead && lead.provider ? chip(lead.provider) : ''}</div>` });
      }
    } else if (m.kind === 'plan') {
      const run = S.runs.get(m.runId);
      if (run && run.status === 'synthesizing') {
        const summary = runTasks(run).find((t) => t.sys === 'synth');
        items.push({ key: `s:${run.id}`, cls: 'msg lead', html: `<div class="thinking-line"><i class="lamp ${summary && summary.status === 'queued' ? '' : 'run'}"></i>${summary && summary.status === 'queued' ? 'The summary is waiting for ' + esc(summary.waiting || 'a free slot') : 'The Project Manager is writing up the results'}</div>` });
      }
    }
  });
  if (!msgs.length) items.push({ key: 'none', cls: 'quiet', html: 'Nothing here yet. Tell the Project Manager what you want done.' });
  reconcile(box, items);
  if (stick) { box.style.scrollBehavior = 'auto'; box.scrollTop = box.scrollHeight; box.style.scrollBehavior = ''; }
  stickNext = false;
}

// The opening screen: your own switchboard, with each line's lamp showing whether it is ready.
function patchDiagram() {
  const ps = PROVIDERS.filter((p) => p !== 'muse' || providerState(p).cls !== 'off' || (S.config.muse && S.config.muse.enabled));
  const H = 34 * ps.length + 14;
  const mid = H / 2;
  const rows = ps.map((p, i) => {
    const y = 24 + i * 34;
    const st = providerState(p);
    const live = st.cls === 'ready';
    return `<path class="cord ${live ? `p-${p}` : 'idle'}" d="M260 ${mid} C 286 ${mid}, 288 ${y}, 318 ${y}"/><circle class="jack ${live ? `p-${p}` : st.cls}" cx="326" cy="${y}" r="6.5"/><text x="344" y="${y + 4.5}"><tspan class="nm">${LABEL[p]}</tspan><tspan class="st" dx="9">${esc(st.text)}</tspan></text>`;
  }).join('');
  return `<svg class="patch-hero" viewBox="0 0 560 ${H}" role="img" aria-label="Your lines: ${ps.map((p) => `${LABEL[p]} ${providerState(p).text}`).join(', ')}">
    <path class="cord you" d="M58 ${mid} H 140"/><circle class="jack you" cx="50" cy="${mid}" r="8"/><text x="50" y="${mid + 26}" class="nm mid">You</text>
    <rect class="lead-box" x="140" y="${mid - 17}" width="120" height="34" rx="8"/><text x="200" y="${mid + 4.5}" class="nm mid">Project Manager</text>${rows}</svg>`;
}
function emptyState() {
  const need = CLOUD.filter((p) => p !== 'muse').map((p) => [p, providerState(p)]).filter(([, st]) => st.hints && st.hints.length);
  const setup = S.ready && need.length ? `<div class="setup"><b>${need.length === 3 ? 'Sign in to a subscription to begin.' : `${need.map(([p]) => LABEL[p]).join(' and ')} ${need.length > 1 ? 'are' : 'is'} not signed in yet.`}</b> Run this once in Terminal, then press Recheck:${need.map(([p, st]) => `<code>${esc((st.hints[0].catalog[p].hint || '').replace(/^[^:]*:\s*/, ''))}</code>`).join('')}</div>` : '';
  const ex = [
    ['Start with a clear plan', 'Help me turn one project idea into a short plan. Ask what success looks like, then suggest the smallest useful first step.'],
    ['Look into it, then decide', 'Compare the three best affiliate programs for a travel channel and tell me which one to join first, with sources.'],
    ['Use a connected service', 'Tell me which connections this project has selected and what setup is still missing before using them.'],
  ];
  return `<div class="empty">${S.ready ? patchDiagram() : ''}<h1>What do you want done?</h1><p>It plans the work, hands each piece to the subscription that suits it, checks the result, and tells you what it needs from you.</p>${setup}<div class="examples">${ex.map(([b, t]) => `<button data-act="example" data-text="${esc(t)}"><b>${b}</b><span>${esc(t)}</span></button>`).join('')}</div></div>`;
}

// ---------------------------------------------------------------- board ---
function card(t) {
  const lead = t.role === 'lead';
  const mName = t.machineName && S.machines.length > 1 ? `, ${esc(t.machineName)}` : '';
  const wait = ['queued', 'running'].includes(t.status) && t.waiting ? `<div class="last">Waiting for ${esc(t.waiting)}</div>` : '';
  return `<button class="card ${t.status} ${lead ? 'lead' : ''} ${t.app ? 'p-app' : t.provider ? `p-${t.provider}` : ''} ${t.id === S.sel ? 'on' : ''}" data-act="task" data-id="${t.id}">
    <div class="top"><i class="lamp" aria-hidden="true"></i><b>${esc(t.title)}</b>${timer(t)}</div><span class="status-badge neutral">${esc(taskState(t))}</span>
    ${t.pmApply ? '<small>Project Manager · Apply and verify proposed changes</small>' : t.proposal ? '<small>Read-only proposal · the Project Manager applies changes afterward</small>' : ''}
    ${t.app ? `<div class="route"><span class="chip p-app"><i></i>${esc(appName(t))} app</span><span>${t.status === 'handoff' ? 'waiting for you to hand it over' : 'handed over by you'}</span></div>` : t.provider ? `<div class="route">${chip(t.provider)}<span>${esc(shortModel(t.model) || 'default model')}, ${t.effort}${mName}</span>${tokens(t) ? `<span>${fmtTok(tokens(t))} tokens</span>` : ''}</div>` : ''}
    ${t.status === 'failed' || t.status === 'skipped' ? `<div class="err">${esc(t.error || t.status)}</div>` : wait || (t.last && !lead ? `<div class="last" data-last="${t.id}">${esc(plainLine(t.last))}</div>` : '')}
  </button>`;
}
// The Project Manager's own planning and write-up steps are only worth a card while they run or when they fail.
const worthShowing = (t) => t.role === 'worker' || ['queued', 'running', 'failed'].includes(t.status);
function drawBoard() {
  for (const b of $('#boardTabs').children) { b.classList.toggle('on', b.dataset.b === S.pane); b.setAttribute('aria-selected', String(b.dataset.b === S.pane)); b.tabIndex = b.dataset.b === S.pane ? 0 : -1; }
  const all = [...S.tasks.values()];
  const running = all.filter((t) => t.status === 'running' || t.status === 'handoff').length;
  $('#boardCount').textContent = running ? String(running) : '';
  const th = S.cur && S.threads.get(S.cur);
  const n = openNeeds(th).length;
  $('#needCount').textContent = n ? String(n) : '';
  const body = $('#boardBody');
  // Never redraw a pane out from under someone typing in it.
  if (S.pane === 'project' && body.contains(document.activeElement) && document.activeElement.matches('textarea, input[type=text]')) return;
  body.className = `board-body pane-${S.pane}`;
  body.setAttribute?.('aria-labelledby', 'tab-' + S.pane);
  if (S.pane === 'files') return drawFiles(body, th);
  if (S.pane === 'project') return drawProject(body, th);
  const scope = `<div class="pane-tools"><div class="seg small" id="scope" role="group" aria-label="Work scope"><button type="button" data-act="scope" data-id="thread" aria-pressed="${S.scope === 'thread'}" class="${S.scope === 'thread' ? 'on' : ''}">This project</button><button type="button" data-act="scope" data-id="all" aria-pressed="${S.scope === 'all'}" class="${S.scope === 'all' ? 'on' : ''}">Every project</button></div></div>`;
  const quiet = (text) => `<div class="quiet">${MARK}${text}</div>`;
  let html;
  if (S.scope === 'thread') {
    const runs = S.cur ? threadRuns(S.cur).sort((a, b) => b.createdAt - a.createdAt) : [];
    html = runs.map((run, i) => runCard(run, i === 0 || ACTIVE.includes(run.status))).join('') || quiet('Your requests become runs here. Inspect each plan, worker, dependency and result without losing the conversation.');
  } else {
    const runs = [...S.runs.values()].sort((a, b) => Number(ACTIVE.includes(b.status)) - Number(ACTIVE.includes(a.status)) || b.createdAt - a.createdAt).slice(0, 80);
    html = '<h3>All activity</h3><p class="hint-p">Active work first, across every project. Archived projects can still run schedules.</p>' + (runs.map((run, i) => runCard(run, ACTIVE.includes(run.status) || i === 0, true)).join('') || quiet('Nothing has run yet.'));
  }
  body.setAttribute?.('role', 'tabpanel'); body.setAttribute?.('aria-labelledby', 'tab-' + S.pane);
  stableHTML(body, scope + html);

}

function fileRow(e, mode) {
  const name = e.name || e.path.split('/').pop();
  const where = mode === 'recent' && e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/') + 1) : '';
  return e.dir
    ? `<button class="file" data-act="open-dir" data-path="${esc(e.path)}">${icon('dir')}<span class="fn">${esc(name)}</span><span class="fm"></span></button>`
    : `<button class="file k-${e.kind}" data-act="open-file" data-path="${esc(e.path)}">${icon(e.kind)}<span class="fn">${esc(name)}${where ? `<small>${esc(where)}</small>` : ''}</span><span class="fm">${fmtSize(e.size)}<br>${ago(e.mtime)}</span></button>`;
}
function drawFiles(body, th) {
  if (!th) { stableHTML(body, '<div class="quiet">Open a project to see the files its agents made.</div>'); return; }
  const tools = `<div class="pane-tools"><div class="seg small" role="group" aria-label="File view">${[['deliverables','Deliverables'],['recent','Recent files'],['folders','Folders']].map(([id,label])=>`<button type="button" data-act="fmode" data-id="${id}" aria-pressed="${S.fmode===id}" class="${S.fmode===id?'on':''}">${label}</button>`).join('')}</div><button class="ghost" data-act="pick-files">Add files</button></div>`;
  if (S.recent.tid !== th.id) { stableHTML(body, `${tools}<div class="quiet">Loading…</div>`); return; }
  if (S.recent.error) { stableHTML(body, `${tools}<div class="quiet">${esc(S.recent.error)}</div>`); return; }
  const root = `<div class="root" title="${esc(S.recent.root)}">${esc(tidy(S.recent.root))}</div>`;
  if (S.fmode === 'deliverables') {
    const reports = threadRuns(th.id).flatMap((run) => runTasks(run).map((t) => t.report).filter(Boolean));
    const list = Workspace.deliverables(S.recent.entries || [], reports).filter((f) => !['implementation','intermediate'].includes(f.category));
    stableHTML(body, `${tools}${root}<p class="hint-p">Likely outputs and readable reports, grouped before code and logs. These are files, not a claim of verification or publication. Recent files is capped; Folders lets you browse the complete workspace.</p>${list.map((f)=>`<article class="deliverable-card"><span class="status-badge neutral">${esc(f.label)}</span>${fileRow(f,'recent')}<button class="link" data-act="file-origin" data-path="${esc(f.path)}">Find related work</button></article>`).join('') || '<div class="quiet">No likely deliverables in the recent-file list yet. Check Recent files, or browse Folders for the complete workspace.</div>'}`);
    return;
  }
  if (S.fmode === 'recent') {
    const list = S.recent.entries || [];
    stableHTML(body, `${tools}${root}${list.map((e) => fileRow(e, 'recent')).join('') || '<div class="quiet">No files yet. Reports, scripts, images and videos the agents make will show up here, and you can open them from any computer.</div>'}`);
    return;
  }
  if (S.dir.tid !== th.id) { loadDir(''); return; }
  const parts = S.dir.path ? S.dir.path.split('/') : [];
  const crumbs = `<div class="crumbs"><button data-act="open-dir" data-path="">Folder</button>${parts.map((p, i) => `<span>/</span><button data-act="open-dir" data-path="${esc(parts.slice(0, i + 1).join('/'))}">${esc(p)}</button>`).join('')}</div>`;
  const list = S.dir.entries;
  stableHTML(body, `${tools}${crumbs}${!list ? '<div class="quiet">Loading…</div>' : list.map((e) => fileRow(e, 'folders')).join('') || '<div class="quiet">This folder is empty.</div>'}`);
}

function drawProject(body, th) {
  if (!th) { body.innerHTML = '<div class="quiet">Open a project to see its goal, what it needs from you, and its schedules.</div>'; return; }
  const needs = th.needs || [];
  const sch = [...S.schedules.values()].filter((s) => s.threadId === th.id).sort((a, b) => a.createdAt - b.createdAt);
  const lv = level(th);
  body.innerHTML = `
    <section class="project-inspector"><div class="actions"><button class="ghost" data-act="thread-modal">Project setup</button><button class="ghost" data-act="project-connections">Selected tools</button></div><p class="hint-p">Goal and notes save when you leave the field. Setup uses an explicit Save.</p><h3>Goal</h3>
      <textarea aria-label="Project goal" id="pGoal" rows="3" data-field="goal" placeholder="What this project is for, and how you will know it worked. The Project Manager fills this in; change it whenever you like.">${esc(S.projectEdits.get(th.id)?.goal ?? th.goal ?? '')}</textarea></section>
    <section><h3>Blockers & reminders${needs.some((x) => !x.done) ? `<span class="count you">${needs.filter((x) => !x.done).length}</span>` : ''}</h3>
      ${needs.length ? `<ul class="needs">${needs.map((x) => `<li class="${x.done ? 'done' : ''}"><label><input type="checkbox" data-need="${x.id}" ${x.done ? 'checked' : ''}><span><small>${x.source ? 'Run blocker' : 'Personal reminder'}</small>${esc(x.text)}</span></label><button class="x" data-act="need-del" data-id="${x.id}" title="Remove" aria-label="Remove">×</button>${needActions(x)}</li>`).join('')}</ul>` : '<p class="hint-p">Nothing right now. Accounts, keys and decisions needed from you appear here. Ticking an item only marks it done; it does not start work.</p>'}
      ${needs.length ? `<small>Ticking an item saves its status. When setup is ready, retry its blocked task or continue with the Project Manager. Continuing sends a new request through your subscriptions.</small><button class="ghost" data-act="continue-project" data-id="${th.id}" ${S.sending ? 'disabled' : ''}>Continue with the Project Manager</button>` : ''}
      <form data-form="need" class="inline"><input type="text" aria-label="Personal reminder" id="needNew" placeholder="Add a reminder for yourself"><button class="ghost">Add</button></form></section>
    <section><h3>Schedules</h3>
      ${sch.map((s) => `<div class="sched ${s.enabled ? 'on' : ''}"><label class="switch" title="${s.enabled ? 'On' : 'Off'}"><input type="checkbox" data-sched="${s.id}" ${s.enabled ? 'checked' : ''}><i></i></label>
        <div class="sd"><b>${esc(describeSchedule(s))}</b><p>${esc(s.text)}</p><small>${s.enabled ? (s.nextAt ? `Next run ${whenT(s.nextAt)}` : 'Needs a future date — edit this schedule') : s.proposed ? 'Suggested by the Project Manager. Turn it on to start.' : 'Off'}${s.lastAt ? `, last ran ${ago(s.lastAt)}` : ''}</small>
        <div class="row"><button class="link" data-act="sched-run" data-id="${s.id}">Run now</button><button class="link" data-act="sched-edit" data-id="${s.id}">Edit</button><button class="link danger" data-act="sched-del" data-id="${s.id}">Delete</button></div></div></div>`).join('') || '<p class="hint-p">Nothing scheduled. Ask the Project Manager for something "every morning" or add one here; the main computer runs it in this project whether or not this page is open.</p>'}
      <button class="ghost" data-act="sched-new">Add a schedule</button></section>
    <section><h3>The Project Manager's notes</h3>
      <textarea aria-label="Project Manager notes" id="pNotes" rows="6" data-field="notes" placeholder="The Project Manager writes here what was decided, what exists and where, and what comes next, and reads it before every plan.">${esc(S.projectEdits.get(th.id)?.notes ?? th.notes ?? '')}</textarea>
      <small>Correct anything that is wrong; the Project Manager trusts these notes.</small></section>
    <section><h3>Folder and access</h3>
      <div class="facts"><div><span>Folder</span><b title="${esc(threadRoot(th))}">${esc(tidy(threadRoot(th)))}</b></div><div><span>Agents may</span><b class="${lv === 'full' ? 'full' : ''}">${lv === 'full' ? 'System access permitted; provider limits still apply' : lv === 'edit' ? 'Write and run commands inside the folder' : 'Read and search only'}</b></div></div>
      <button class="ghost" data-act="thread-modal">Change</button><small>Project permission is not an OS sandbox. ChatGPT stays inside its workspace even when system access is permitted.</small></section>
    <section><h3>Project organization</h3><p class="hint-p">Archiving hides this project from the normal list. It does not stop active work or schedules, remove files or delete history.</p><button class="ghost" data-act="archive-project" data-id="${th.id}" data-archived="${th.archived ? 'false' : 'true'}">${th.archived ? 'Restore project' : 'Archive project'}</button><button class="link danger" data-act="del-thread" data-id="${th.id}">Delete history…</button></section>`;
}
function needActions(need) {
  if (!need.source || need.source.kind !== 'connection') return '';
  const task = S.tasks.get(need.source.taskId);
  return `<div class="need-actions"><button class="ghost" data-act="connection-setup" data-id="${esc(need.source.connectionId || '')}">1. Review tool setup</button><button class="link" data-act="project-connections">2. Select for this project</button>${task && ['failed', 'skipped', 'cancelled'].includes(task.status) ? `<button class="link" data-act="retry-specific" data-id="${esc(task.id)}">3. Retry blocked task</button>` : ''}</div>`;
}

// --------------------------------------------------------------- detail ---
let detailReturn = null;
async function openTask(taskId) {
  if (!S.sel) detailReturn = document.activeElement;
  S.sel = taskId; const selected = S.tasks.get(taskId); S.tab = selected && ['failed', 'skipped', 'cancelled'].includes(selected.status) ? 'result' : 'activity';
  S.pane = 'agents';
  setBoardOpen(true, false);
  $('#detail').hidden = false;
  $('#detail').innerHTML = '<div class="detail-head" id="dHead"></div><div class="tabs" id="dTabs" role="tablist" aria-label="Task details"></div><div class="detail-body" id="dBody" role="tabpanel" tabindex="0"></div>';
  drawDetailHead(); drawDetailBody();
  syncDetail(); $('[data-act="close-detail"]')?.focus();
  draw('all');
  if (!S.events.has(taskId)) {
    try { const r = await api('GET', `/api/tasks/${taskId}/events`); S.events.set(taskId, r.events); } catch { S.events.set(taskId, []); }
    if (S.sel === taskId) drawDetailBody();
  }
}
function syncDetail() {
  for (const node of [$('#boardBody'), $('.board-head')]) if (node) { node.inert = !!S.sel; node.setAttribute?.('aria-hidden', String(!!S.sel)); }
}
function closeDetail() { const id = S.sel, origin = detailReturn; S.sel = null; $('#detail').hidden = true; syncDetail(); draw('all'); detailReturn = null;
  requestAnimationFrame(() => { if (S.sel) return; const target = origin?.isConnected ? origin : $$('[data-act="task"]').find((n) => n.dataset.id === id); (target || $('#tab-agents') || $('#toggleBoard'))?.focus?.(); }); }
function drawDetailHead() {
  const t = S.tasks.get(S.sel);
  if (!t || !$('#dHead')) return;
  const live = t.status === 'running' || t.status === 'queued' || t.status === 'handoff';
  const tried = (t.attempts || []).filter((a) => !a.ok);
  const from = t.continueOf && S.tasks.get(t.continueOf);
  const dependencies = (t.dependsOn || []).map((id) => S.tasks.get(id)).filter(Boolean);
  const resources = (t.connections || []).map((id) => (S.config.connections || []).find((c) => c.id === id) || { id, name: id + ' (unavailable)' });
  const opts = (list, cur, any) => `<option value="">${any}</option>${list.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${LABEL[v] || v}</option>`).join('')}`;
  const picks = PROVIDERS.filter((p) => providerState(p).ready.length);
  stableHTML($('#dHead'), `<button class="back" data-act="close-detail"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3.5 5 8l4.5 4.5"/></svg>Back to work</button>
    <p>${esc(taskState(t))}</p><h2 class="${t.status} ${t.provider ? `p-${t.provider}` : ''}"><i class="lamp"></i><span>${esc(t.title)}</span></h2>
    <div class="kv">${t.app ? `<span class="chip p-app"><i></i>${esc(appName(t))} app</span>` : chip(t.provider)}${t.model ? `<span>${esc(t.model)}</span>` : ''}${t.effort ? `<span>${t.effort} effort</span>` : ''}${t.machineName ? `<span>${esc(t.machineName)}</span>` : ''}${timer(t)}${tokens(t) ? `<span>${fmtTok(t.usage.input)} in, ${fmtTok(t.usage.output)} out${t.usage.cached ? `, ${fmtTok(t.usage.cached)} cached` : ''}</span>` : ''}</div>
    ${['queued', 'running'].includes(t.status) && t.waiting ? `<div class="why">Waiting for ${esc(t.waiting)}.</div>` : ''}
    ${t.reason ? `<details class="why" ${disclosure('why:' + t.id)}><summary>Why this worker?</summary>${esc(t.reason)}</details>` : ''}
    <p class="why">Effective access: ${t.provider === 'codex' ? 'ChatGPT stays inside its workspace, even when this project permits system access.' : t.access === 'full' ? 'System access permitted for this attempt.' : t.access === 'read' ? 'Read only for this attempt.' : 'Workspace access for this attempt.'} Existing attempts keep their launch permissions.</p>
    ${t.error ? `<div class="run-outcome"><b>${esc(t.error)}</b>${/connection|setup|sign.in/i.test(t.error) ? `<div class="actions"><button class="ghost" data-act="connections-settings">Review tool setup</button><button class="ghost" data-act="project-connections" data-id="${esc(t.threadId)}">Project selections</button></div>` : ''}</div>` : ''}
    ${from ? `<div class="why">Follows up on <button class="link" data-act="task" data-id="${from.id}">${esc(from.title)}</button>${t.session && from.session && t.session.id === from.session.id ? ', in the same session' : ''}.</div>` : ''}
    ${dependencies.length ? `<details class="why" ${disclosure('deps:' + t.id)}><summary>Depends on ${dependencies.length} step${dependencies.length === 1 ? '' : 's'}</summary>${dependencies.map((d) => `<button class="link" data-act="task" data-id="${esc(d.id)}">${esc(d.title)} · ${esc(taskState(d))}</button>`).join('<br>')}</details>` : ''}
    ${resources.length ? `<details class="why" ${disclosure('tools:' + t.id)}><summary>Requested tools &amp; accounts (${resources.length})</summary>${resources.map((c) => `<p>${esc(c.name)}${c.account ? ' · ' + esc(c.account) : ''}</p>`).join('')}<small>Current connection names are shown; inspect the task brief for launch-time instructions. Native provider permissions still apply.</small></details>` : ''}
    ${tried.length ? `<div class="why">Rerouted ${tried.length} time${tried.length > 1 ? 's' : ''}: ${esc(tried.map((a) => `${a.model || LABEL[a.provider]} (${String(a.error || 'failed').slice(0, 90)})`).join('; '))}</div>` : ''}
    ${t.blocked ? `<div class="why warn">${t.blocked} command${t.blocked > 1 ? 's were' : ' was'} refused at this access level.</div>` : ''}
    <div class="actions">${t.report ? `<button class="att" data-act="open-file" data-path="${esc(t.report)}" data-tid="${t.threadId}">${icon('markdown')}Open the saved result</button>` : ''}${live ? '<button class="ghost danger" data-act="stop-task">Stop</button>'
      : t.app ? '<button class="ghost" data-act="retry-task">Hand it over again</button>'
      : t.pmApply ? '<button class="ghost" data-act="retry-task">Run Project Manager apply again</button><small>Uses this run’s saved Project Manager and reasoning choice.</small>'
      : t.role === 'worker' ? `<span class="rerun"><select id="rProv" aria-label="Run again on">${opts(picks, '', 'Best subscription')}</select><select id="rModel" aria-label="Exact model for retry" disabled><option value="">Automatic model</option></select><select id="rEff" aria-label="Effort for the new run">${opts(['low', 'medium', 'high', 'xhigh', 'max'], '', 'Usual effort')}</select><button class="${t.status === 'failed' ? 'btn' : 'ghost'}" data-act="retry-task">Run again</button></span>` : ''}</div>${t.status === 'handoff' ? handCard(t) : ''}`);
  stableHTML($('#dTabs'), [['activity', 'Activity'], ['brief', t.app ? 'Brief' : 'Task'], ['result', 'Result']].map(([k, l]) => `<button role="tab" aria-selected="${S.tab === k}" tabindex="${S.tab === k ? 0 : -1}" aria-controls="dBody" data-act="tab" data-id="${k}" class="${S.tab === k ? 'on' : ''}">${l}</button>`).join(''));
  tick();
}
function evHtml(ev) {
  if (ev.t === 'text') return `<div class="ev text"><div class="md">${md(ev.text)}</div></div>`;
  if (ev.t === 'thinking') return `<details class="ev thinking"><summary>Agent reasoning</summary><div>${esc(ev.text)}</div></details>`;
  if (ev.t === 'tool') return `<div class="ev tool"><b>${esc(ev.name)}</b>${esc(ev.detail)}</div>`;
  if (ev.t === 'tool-error') return `<div class="ev tool error">${esc(ev.detail)}</div>`;
  if (ev.t === 'file') return `<div class="ev file">${ev.kind === 'delete' ? '−' : ev.kind === 'add' ? '+' : '~'} ${esc(ev.path)}</div>`;
  if (ev.t === 'note') return `<div class="ev note">${esc(ev.text)}</div>`;
  return '';
}
async function drawDetailBody() {
  const t = S.tasks.get(S.sel);
  const body = $('#dBody');
  if (!t || !body) return;
  if (S.tab === 'activity') {
    const list = S.events.get(t.id);
    body.innerHTML = !list ? '<div class="quiet">Loading…</div>' : list.map(evHtml).join('') || '<div class="quiet">Nothing yet.</div>';
    body.scrollTop = body.scrollHeight;
    return;
  }
  if (!S.bodies.has(t.id)) {
    body.innerHTML = '<div class="quiet">Loading…</div>';
    try { S.bodies.set(t.id, (await api('GET', `/api/tasks/${t.id}`)).task); } catch (e) { body.innerHTML = `<div class="quiet">${esc(e.message)}</div>`; return; }
    if (S.sel !== t.id || S.tab === 'activity') return;
  }
  const b = S.bodies.get(t.id);
  const th = S.threads.get(t.threadId);
  if (S.tab === 'brief' && t.app) body.innerHTML = `<div class="pre">${esc(b.prompt || b.brief || '')}</div>`;
  else if (S.tab === 'brief') body.innerHTML = `<div class="pre">${esc(b.brief || b.prompt || '')}</div>${b.brief && b.prompt && b.prompt !== b.brief ? `<details class="full-prompt"><summary>Everything the agent was sent</summary><div class="pre">${esc(b.prompt)}</div></details>` : ''}`;
  else body.innerHTML = t.status === 'done' && b.result ? `<div class="md">${md(b.result, th)}</div>` : `<div class="quiet">${t.error ? esc(t.error) : 'No result yet.'}</div>`;
  body.scrollTop = 0;
}
function appendEvent(ev) {
  const body = $('#dBody');
  if (!body) return;
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 100;
  if (body.firstElementChild && body.firstElementChild.classList.contains('quiet')) body.innerHTML = '';
  body.insertAdjacentHTML('beforeend', evHtml(ev));
  if (stick) body.scrollTop = body.scrollHeight;
}

// --------------------------------------------------------------- viewer ---
async function openFile(path, tid) {
  tid = tid || S.cur;
  const th = S.threads.get(tid);
  if (!th || !path) return;
  const name = path.split('/').pop();
  const kind = kindOf(name);
  const url = fileUrl(tid, path);
  const media = kind === 'image' ? `<img src="${url}" alt="${esc(name)}">`
    : kind === 'video' ? `<video src="${url}" controls playsinline></video>`
    : kind === 'audio' ? `<audio src="${url}" controls></audio>`
    : kind === 'pdf' || kind === 'html' ? `<iframe src="${url}" title="${esc(name)}" ${kind === 'html' ? 'sandbox' : ''}></iframe>`
    : kind === 'file' ? '<div class="quiet">This kind of file cannot be shown here. Download it to open it.</div>'
    : '<div class="quiet">Loading…</div>';
  $('#viewSheet').innerHTML = `<header class="v-head"><div class="v-name">${icon(kind)}<div><b>${esc(name)}</b><small>${esc(tidy(threadRoot(th)))}/${esc(path)}</small></div></div>
    <div class="row"><button class="ghost" data-act="attach-path" data-path="${esc(path)}" data-tid="${tid}">Attach to a message</button><a class="ghost" href="${fileUrl(tid, path, true)}">Download</a><button class="icon" data-act="close-viewer" aria-label="Close">×</button></div></header>
    <div class="v-body k-${kind}" id="vBody">${media}</div>`;
  showOverlay('viewer', 'File preview: ' + name);
  if (kind !== 'markdown' && kind !== 'text') return;
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-599999' } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not open that file');
    const text = await r.text();
    const total = Number((/\/(\d+)$/.exec(r.headers.get('Content-Range') || '') || [])[1] || text.length);
    const more = total > 600000 ? `<div class="quiet">Showing the first 600 KB of ${fmtSize(total)}. Download the file for the rest.</div>` : '';
    if ($('#vBody')) $('#vBody').innerHTML = (kind === 'markdown' ? `<div class="md doc">${md(text, tid === S.cur ? th : null)}</div>` : `<pre class="pre">${esc(text)}</pre>`) + more;
  } catch (e) { if ($('#vBody')) $('#vBody').innerHTML = `<div class="quiet">${esc(e.message)}</div>`; }
}
function closeViewer() { hideOverlay('viewer'); $('#viewSheet').innerHTML = ''; }
async function openHandoff(id) {
  const task = S.tasks.get(id), name = task ? appName(task) : 'the app';
  const result = await api('POST', '/api/tasks/' + encodeURIComponent(id) + '/handoff', { action: 'open' });
  if (typeof result.prompt !== 'string') throw new Error('The app did not return a validated brief. Refresh this project and try again.');
  const copied = await copyText(result.prompt);
  if (!copied) {
    openModal('handoff-copy', `<h2>Copy the validated brief</h2><p class="sub-h">Copy this text, then paste it into ${esc(name)} and send.</p><textarea rows="12" readonly autofocus aria-label="Validated app brief">${esc(result.prompt)}</textarea><div class="row-end"><button class="btn" data-act="close-modal">Done</button></div>`);
  } else toast(result.opened ? `Brief copied. ${name} is opening: paste it there and send.` : `Brief copied. Open ${name}, paste it and send.`);
  return result;
}

// ---------------------------------------------------------------- modal ---
let modalKind = null;
let settingsEdit = null, threadEdit = null;
const overlayFocus = new Map();
function activeOverlay() {
  for (const id of ['viewer', 'modal']) { const el = $('#' + id); if (el && !el.hidden) return el; }
  return null;
}
function focusableElements(el) {
  if (!el || !el.querySelectorAll) return [];
  return $$('a[href], button, input, select, textarea, summary, iframe, audio[controls], video[controls], [tabindex]:not([tabindex="-1"])', el)
    .filter((node) => !node.disabled && !node.hidden && !(node.closest && node.closest('[hidden]')) && (!node.getClientRects || node.getClientRects().length));
}
function syncOverlayAccess() {
  const top = activeOverlay(), app = $('#app'), modal = $('#modal');
  if (app) app.inert = !!top;
  if (modal) modal.inert = !!top && top.id === 'viewer';
}
function showOverlay(id, label) {
  const el = $('#' + id);
  if (el.hidden) overlayFocus.set(id, document.activeElement);
  el.hidden = false;
  if (label && el.setAttribute) el.setAttribute('aria-label', label);
  syncOverlayAccess();
  const first = (el.querySelector && el.querySelector('[autofocus]')) || focusableElements(el)[0] || el;
  if (first.focus) first.focus();
}
function hideOverlay(id) {
  const el = $('#' + id); if (el) el.hidden = true;
  syncOverlayAccess();
  const top = activeOverlay(), previous = overlayFocus.get(id);
  overlayFocus.delete(id);
  const target = previous && previous.isConnected !== false && !previous.disabled && (!top || (top.contains && top.contains(previous))) ? previous : top ? focusableElements(top)[0] || top : $('#input');
  if (target && target.focus) target.focus();
}
function containOverlayFocus(e) {
  const top = activeOverlay();
  if (!top || e.key !== 'Tab') return false;
  const list = focusableElements(top), first = list[0], last = list[list.length - 1];
  if (!first) { e.preventDefault(); if (top.focus) top.focus(); return true; }
  const current = document.activeElement, outside = !list.includes(current);
  if (outside || (e.shiftKey ? current === first : current === last)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  return true;
}
const clone = (v) => JSON.parse(JSON.stringify(v));
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}
// Nested settings are patches; a lead provider and model are one atomic choice.
function changedFields(before, after) {
  const out = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === '_revision' || same(before && before[key], value)) continue;
    if (key === 'lead' && same((before && before[key]) ?? null, value ?? null)) continue;
    out[key] = key === 'lead' || key === 'connectionResources' ? clone(value) : value && typeof value === 'object' && !Array.isArray(value)
      ? changedFields((before && before[key]) || {}, value) : value;
  }
  return out;
}
function mergeFields(before, patch) {
  const out = clone(before);
  for (const [key, value] of Object.entries(patch)) out[key] = key === 'lead' || key === 'connectionResources' ? clone(value) : value && typeof value === 'object' && !Array.isArray(value)
    ? mergeFields(out[key] || {}, value) : value;
  return out;
}
function readSettingsForm() {
  const c = clone(settingsEdit.draft);
  const segVal = (name) => (($('[data-seg="' + name + '"] button.on') || {}).dataset || {}).v;
  const number = (i) => i.value === '' ? '' : Number(i.value);
  Object.assign(c, { defaultMachine: $('#sMachine').value, quality: segVal('quality'), access: segVal('access'), editPolicy: $('#sEditPolicy')?.value || c.editPolicy || 'single', maxParallel: $('#sMaxUnlimited')?.checked ? null : number($('#sMax')), taskTimeoutMin: $('#sTimeoutUnlimited')?.checked ? null : number($('#sTimeout')), lean: $('#sLean').checked });
  c.lead = readLeadForm('s');
  if ($('#sDecisions')) c.decisions = { ...c.decisions, enabled: $('#sDecisions').checked, keyRef: $('#sDecisionKey').value.trim(), maxCalls: Number($('#sDecisionCalls').value), maxRepairs: Number($('#sDecisionRepairs').value), timeoutSeconds: Number($('#sDecisionTimeout').value) };
  for (const i of $$('#sheet [data-k]')) (c.strengths[i.dataset.k] ||= {})[i.dataset.p] = number(i);
  for (const i of $$('#sheet [data-cm]')) c.claudeModels[i.dataset.cm] = i.value.trim();
  const providerInputs = $$('#sheet [data-prov]');
  c.disabledProviders = c.disabledProviders.filter((p) => !providerInputs.some((i) => i.dataset.prov === p && i.checked));
  for (const input of providerInputs) if (!input.checked && !c.disabledProviders.includes(input.dataset.prov)) c.disabledProviders.push(input.dataset.prov);
  c.local = { ...c.local, model: $('#sLocalModel').value, maxDifficulty: Number($('#sLocalMax').value) };
  c.muse = { ...c.muse, enabled: $('#sMuse').checked, model: $('#sMuseModel').value.trim() };
  c.notify = { ...c.notify, mac: $('#sNMac').checked, ntfy: $('#sPhoneEnabled') && !$('#sPhoneEnabled').checked ? '' : $('#sNtfy').value.trim() };
  if ($('#connectionList')) c.connections = readConnectionRows();
  return c;
}
function readThreadForm() {
  const strengths = {};
  for (const i of $$('#sheet [data-tk]')) if (i.value !== '') (strengths[i.dataset.tk] ||= {})[i.dataset.tp] = Number(i.value);
  const out = { cwd: $('#tCwd').value.trim(), machine: $('#tMachine').value, access: $('#tAccess').value, quality: $('#tQuality').value, lead: readLeadForm('t'), strengths };
  if ($('#tEditPolicy')) out.editPolicy = $('#tEditPolicy').value;
  else if (Object.hasOwn(threadEdit.draft, 'editPolicy')) out.editPolicy = threadEdit.draft.editPolicy;
  if ($('#tDecisions')) out.decisions = $('#tDecisions').value === '' ? null : $('#tDecisions').value === 'on';
  else if (Object.hasOwn(threadEdit.draft, 'decisions')) out.decisions = threadEdit.draft.decisions;
  if ($('#tTitle')) out.title = $('#tTitle').value.trim();
  else if (Object.hasOwn(threadEdit.draft, 'title')) out.title = threadEdit.draft.title;
  if ($('#threadConnections')) Object.assign(out, readProjectConnections());
  else for (const key of ['connections', 'connectionResources']) if (Object.hasOwn(threadEdit.draft, key)) out[key] = clone(threadEdit.draft[key]);
  return out;
}
function syncThreadDefaults() {
  if (modalKind !== 'thread' || !$('#tQuality')) return;
  $('#tQuality').options[0].textContent = 'Use app default (' + S.config.quality + ')';
  $('#tAccess').options[0].textContent = 'Use app default (' + ACCESS[S.config.access] + ')';
  $('#tMachine').options[0].textContent = 'Use app default: ' + ((S.machines.find((m) => m.id === (S.config.defaultMachine || S.hub.id)) || {}).name || 'hub');
  if ($('#tLead')) $('#tLead').options[0].textContent = 'Use app default (' + leadLabel(S.config.lead) + ')';
  if ($('#tEditPolicy')) $('#tEditPolicy').options[0].textContent = 'Use app default (' + editPolicyLabel(S.config.editPolicy) + ')';
  for (const input of $$('#sheet [data-tk]')) input.placeholder = 'App: ' + ((S.config.strengths[input.dataset.tk] || {})[input.dataset.tp] ?? 5);
}
function captureModalDraft() {
  if (modalKind === 'settings' && settingsEdit && $('#sProfile')) {
    settingsEdit.draft = readSettingsForm(); settingsEdit.profile = $('#sProfile').value;
    settingsEdit.tab = (($('.stabs button.on') || {}).dataset || {}).id || 'general';
    settingsEdit.expanded = $$('#sheet details[open]').map((d) => d.id);
    const secret = $('#serviceKeyValue');
    if (secret && settingsEdit.keyDraft?.connectionId === secret.dataset.connectionId) settingsEdit.keyDraft = { ...settingsEdit.keyDraft, value: secret.value };
    else if ($('#kName') && $('#kValue') && !settingsEdit.keyDraft?.connectionId) settingsEdit.keyDraft = { name: $('#kName').value, value: $('#kValue').value };
  }
  if (modalKind === 'thread' && threadEdit && $('#tCwd')) threadEdit.draft = readThreadForm();
}
function editorDirty(editor) {
  return !!editor && (!same(editor.base, editor.draft) || ('profile' in editor && editor.profile.trim() !== editor.profileBase.trim()));
}
function pendingSecret(editor) { return !!(editor && editor.keyDraft && editor.keyDraft.value); }
function pendingKeyNotice(editor) {
  return pendingSecret(editor) ? '<div class="edit-message"><p>A service key entry is not saved. Save it in its original connection, or cancel the key entry. Save changes only saves settings.</p><button type="button" class="link" data-act="connection-key-cancel">Cancel key entry</button></div>' : '';
}
// Which Settings tabs hold the unsaved part of a draft.
const TAB_FIELDS = { general: ['quality', 'lead', 'access', 'editPolicy', 'defaultMachine', 'lean', 'decisions', 'notify'], subs: ['disabledProviders', 'muse.enabled'], connections: ['connections'], advanced: ['maxParallel', 'taskTimeoutMin', 'claudeModels', 'local', 'muse.model', 'strengths'] };
function dirtyTabs(editor) {
  const out = new Set();
  if (!editor || !editor.base || !editor.draft) return out;
  const patch = changedFields(editor.base, editor.draft);
  for (const [tab, fields] of Object.entries(TAB_FIELDS)) {
    if (fields.some((f) => f.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), patch) !== undefined)) out.add(tab);
  }
  if ('profile' in editor && String(editor.profile || '').trim() !== String(editor.profileBase || '').trim()) out.add('you');
  if (pendingSecret(editor)) out.add('connections');
  return out;
}
function editorBusy() { return !!((settingsEdit && settingsEdit.saving) || (threadEdit && threadEdit.saving)); }
function receiveConfig(config, capture = true) {
  S.config = config;
  if (!settingsEdit || settingsEdit.saving) return;
  if (capture) captureModalDraft();
  if (!editorDirty(settingsEdit) && !pendingSecret(settingsEdit) && !settingsEdit.conflict) {
    settingsEdit.base = clone(config); settingsEdit.draft = clone(config); settingsEdit.conflict = false;
    if (modalKind === 'settings') redrawSettings();
  } else if (modalKind === 'settings' && settingsEdit.base._revision !== config._revision) {
    settingsEdit.conflict = true;
    const review = $('#reviewSettings'); if (review) review.hidden = false;
    editorMessage('Settings changed in another window. Your draft is kept. Review latest settings before saving.');
  }
}
function updateEditorStatus(capture = true) {
  if (capture) captureModalDraft();
  const editor = modalKind === 'settings' ? settingsEdit : modalKind === 'thread' ? threadEdit : null;
  const status = $('#editState'), save = $('#editSave');
  const dirty = editorDirty(editor);
  if (status && editor) { status.textContent = editor.saving ? 'Saving…' : dirty ? 'Unsaved changes' : pendingSecret(editor) ? 'Key entry not saved — use Save key now' : 'All changes saved'; status.classList.toggle('dirty', !editor.saving && (dirty || pendingSecret(editor))); }
  if (save && editor) save.disabled = editor.saving || (modalKind !== 'thread' && !dirty);
  // Mark each Settings tab that holds an unsaved change, so nothing is left behind on a tab you cannot see.
  if (modalKind === 'settings' && editor) {
    const changed = dirtyTabs(editor);
    for (const b of $$('.stabs button')) { b.classList.toggle('dirty', changed.has(b.dataset.id)); if (b.setAttribute) b.setAttribute('aria-label', b.textContent + (changed.has(b.dataset.id) ? ' (unsaved changes)' : '')); }
  }
  const count = $('#profileCount'); if (count) count.textContent = $('#sProfile').value.length + ' / 6,000 characters';
}
function openModal(kind, html) {
  $('#sheet')?.classList?.toggle('resources', kind === 'resources');
  if (editorBusy()) { toast('Wait for saving to finish'); return false; }
  captureModalDraft(); modalKind = kind; $('#sheet').innerHTML = html; $('#sheet').scrollTop = 0;
  const heading = $('#sheet h2');
  showOverlay('modal', heading ? heading.textContent : kind === 'thread' ? 'Project settings' : 'Switchboard dialog');
  return true;
}
function closeModal(force = false) {
  if (editorBusy()) return toast('Wait for saving to finish');
  captureModalDraft();
  const editor = modalKind === 'settings' ? settingsEdit : modalKind === 'thread' ? threadEdit : null;
  if (force !== true && (editorDirty(editor) || pendingSecret(editor)) && !confirm('Discard the unsaved changes in this form?')) return;
  if (modalKind === 'settings') settingsEdit = null;
  if (modalKind === 'thread') threadEdit = null;
  modalKind = null; hideOverlay('modal');
}
function editorMessage(text, bad = false) {
  const el = $('#editMessage'); if (!el) return;
  el.hidden = !text; el.textContent = text; el.className = 'edit-message' + (bad ? ' bad' : '');
  // A plain confirmation goes away once you move on; problems stay until fixed.
  if (el.dataset) el.dataset.transient = !bad && /^(Changes saved\.|Project settings saved\.|No changes to save\.)$/.test(text) ? '1' : '';
}
function clearTransientMessage() {
  const el = $('#editMessage');
  if (el && el.dataset && el.dataset.transient === '1') { el.hidden = true; el.dataset.transient = ''; }
}
function editorError(err, prefix = '') {
  editorMessage(prefix + err.message, true);
  for (const old of $$('#sheet .field-error')) old.remove();
  for (const old of $$('#sheet [aria-invalid]')) old.removeAttribute('aria-invalid');
  let first = null;
  for (const [name, message] of Object.entries(err.fields || {})) {
    const input = $$('#sheet [data-setting]').find((i) => i.dataset.setting === name || (name === 'lead' && i.dataset.setting === 'lead.provider'));
    if (!input) continue;
    input.setAttribute('aria-invalid', 'true');
    const note = document.createElement('small'); note.className = 'field-error'; note.textContent = message;
    input.insertAdjacentElement('afterend', note); first ||= input;
  }
  if (first) {
    const pane = first.closest('.spane'); if (pane) selectSettingsTab(pane.dataset.pane);
    for (let el = first.parentElement; el && el !== $('#sheet'); el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
    first.focus();
  }
  if (err.status === 409 && modalKind === 'settings') { settingsEdit.conflict = true; $('#reviewSettings').hidden = false; }
  if (err.status === 409 && modalKind === 'thread') {
    threadEdit.conflict = true; $('#reviewThread').hidden = false;
    const fields = Object.keys(err.fields || {});
    if (fields.some((name) => name === 'strengths' || name.startsWith('strengths.')) && $('#threadRouting')) $('#threadRouting').open = true;
    if (fields.some((name) => /^(connections|connectionResources)(\.|$)/.test(name)) && $('#threadConnections')) $('#threadConnections').open = true;
  }
}
function selectSettingsTab(id) {
  for (const b of $$('.stabs button')) { const selected = b.dataset.id === id; b.classList.toggle('on', selected); b.setAttribute?.('aria-selected', String(selected)); b.tabIndex = selected ? 0 : -1; }
  for (const p of $$('.spane')) p.hidden = p.dataset.pane !== id;
}
function savedOption(value, label, selected) { return '<option value="' + esc(value) + '"' + (value === selected ? ' selected' : '') + '>' + esc(label) + '</option>'; }
const CONNECTION_KINDS = { key: 'Service API key', cli: 'Command-line tool', plugin: 'AI provider tool or plugin', app: 'App or website hand-off' };
const CONNECTION_STATUS = { 'needs-key': 'Needs API key', 'needs-login': 'Needs sign-in', 'needs-setup': 'Needs setup', 'needs-check': 'Needs confirmation', 'needs-attention': 'Needs attention', ready: 'Setup ready' };
// Public metadata only. Secrets and diagnostic fields never enter configuration.
function connectionMetadata(value = {}) {
  return { id: value.id || '', name: value.name || '', service: value.service || '', kind: value.kind || 'key', account: value.account || '', machine: value.machine || 'hub', provider: value.provider || '', keyRef: value.keyRef || '', command: value.command || '', app: value.app || '', setup: value.setup || '', enabled: value.enabled !== false };
}
function readConnectionRows() {
  return $$('#sheet [data-connection-row]').map((row) => {
    const value = connectionMetadata({ id: row.dataset.connectionRow });
    for (const field of $$('[data-connection-field]', row)) value[field.dataset.connectionField] = field.type === 'checkbox' ? field.checked : field.value.trim();
    return value;
  });
}
function connectionState(connection) {
  const saved = (S.config.connections || []).find((row) => row.id === connection.id);
  if (!saved || !same(connectionMetadata(saved), connectionMetadata(connection))) return { status: 'draft', message: 'Save changes before checking this connection.', label: 'Unsaved setup' };
  const checked = (S.connections.connections || []).find((row) => row.id === connection.id && same(connectionMetadata(row), connectionMetadata(connection)));
  if (!connection.enabled) return { ...(checked || {}), status: 'disabled', label: 'Disabled', message: 'Projects keep their selection, but tasks cannot use this connection.' };
  return checked ? { ...checked, label: checked.verification?.status === 'verified' ? 'Account access verified' : checked.verification?.status === 'failed' ? 'Service test failed' : CONNECTION_STATUS[checked.status] || checked.status } : { status: 'needs-check', label: 'Not checked yet', message: 'Refresh connection status to inspect its setup.' };
}
function connectionFeedback(connection) {
  const feedback = settingsEdit?.connectionFeedback?.[connection.id];
  if (feedback && (feedback.signature !== JSON.stringify(connectionMetadata(connection)) || (feedback.needsSave && connectionState(connection).status !== 'draft'))) {
    delete settingsEdit.connectionFeedback[connection.id];
    return null;
  }
  return feedback;
}
function showConnectionFeedback(edit, connection, text, tone = 'info', needsSave = false) {
  (edit.connectionFeedback ||= {})[connection.id] = { signature: JSON.stringify(connectionMetadata(connection)), text, tone, needsSave };
  if (settingsEdit === edit) syncConnectionStatus();
}
function connectionMachineOptions(selected) {
  return savedOption('hub', (S.hub.name || 'Main computer') + ' — main computer', selected)
    + S.machines.filter((m) => m.id !== S.hub.id).map((m) => savedOption(m.id, m.name + (m.online ? '' : ' — offline'), selected)).join('')
    + (selected !== 'hub' && !S.machines.some((m) => m.id === selected) ? savedOption(selected, selected + ' — unavailable', selected) : '')
    + (selected === S.hub.id && selected !== 'hub' ? savedOption(selected, (S.hub.name || 'Main computer') + ' — main computer (saved ID)', selected) : '');
}
function connectionCheckLabel(c) { return c.service === 'elevenlabs' && c.kind === 'key' ? 'Test service access' : 'Check local setup'; }
function connectionVerificationText(state) {
  const v = state.verification;
  if (!v) return 'Service access has not been tested.';
  return (v.status === 'verified' ? 'Account access verified' : 'Service test failed') + (v.checkedAt ? ' · ' + whenT(v.checkedAt) : '') + '. ' + v.message + (v.accountId ? ' Account: ' + v.accountId + '.' : '') + (v.workspaceId ? ' Workspace: ' + v.workspaceId + '.' : '');
}
function connectionCard(connection, index) {
  const c = connectionMetadata(connection), state = connectionState(c), open = settingsEdit.expanded.includes('connection-' + c.id);
  const text = (key, label, placeholder = '', extra = '') => `<div class="field"><label for="cn-${c.id}-${key}">${label}</label><input type="text" id="cn-${c.id}-${key}" data-connection-field="${key}" data-setting="connections.${index}.${key}" value="${esc(c[key])}" placeholder="${esc(placeholder)}" ${extra}></div>`;
  const opts = (pairs, selected) => pairs.map(([value, label]) => savedOption(value, label, selected)).join('');
  const choice = (key, label, choices) => `<div class="field"><label for="cn-${c.id}-${key}">${label}</label><select id="cn-${c.id}-${key}" data-connection-field="${key}" data-setting="connections.${index}.${key}">${choices}</select></div>`;
  const feedback = connectionFeedback(c);
  return `<details class="settings-detail connection-card" id="connection-${c.id}" data-connection-row="${esc(c.id)}" ${open ? 'open' : ''}>
    <summary><span>${esc(c.name || 'New connection')}${c.account ? ' · ' + esc(c.account) : ''}</span><span class="connection-status" data-connection-status="${esc(c.id)}">${esc(state.label)}</span></summary>
    <small data-connection-message="${esc(c.id)}">${esc(state.message)}</small>
    <small data-connection-checked="${esc(c.id)}">${state.checkedAt ? 'Last checked ' + esc(whenT(state.checkedAt)) : ''}</small>
    ${choice('service', 'Service', opts([['', 'Choose a service / existing generic connection'], ['elevenlabs', 'ElevenLabs'], ['other', 'Other service or tool']], c.service))}
    ${text('name', 'Connection name', 'ElevenLabs — personal', 'maxlength="120" required')}
    ${choice('kind', 'Access method', opts(Object.entries(CONNECTION_KINDS), c.kind))}
    <small>A service is the product you want to use; a plugin, API key or installed tool is how an agent accesses it. AI providers and models are configured separately under AI providers.</small>
    ${text('account', 'Account label', 'Account, organization or email (optional)', 'maxlength="160"')}
    ${choice('machine', 'Available on', connectionMachineOptions(c.machine))}
    <div data-connection-kind="key" ${c.kind === 'key' ? '' : 'hidden'}><p>${c.keyRef && S.keys.includes(c.keyRef) ? 'Service key saved' : 'Service key needed'} · ${esc(c.name || 'this connection')}</p><button type="button" class="ghost" data-act="connection-key" data-id="${c.id}">Update service key</button>
      ${settingsEdit.keyDraft?.connectionId === c.id ? `<div class="service-key-editor"><label for="serviceKeyValue">New key for ${esc(c.name)}</label><input type="password" id="serviceKeyValue" data-connection-id="${c.id}" autocomplete="new-password" aria-describedby="serviceKeyHelp"><small id="serviceKeyHelp">${settingsEdit.keyDraft.signature !== JSON.stringify(c) ? "Connection details changed. Cancel key entry and review the service/account before entering a replacement. " : ""}Saved keys are never displayed. Updating saves immediately and clears the previous service test. ${esc((S.config.connections || []).filter((row) => row.keyRef === c.keyRef && row.id !== c.id).map((row) => row.name).length ? 'This key is also used by: ' + S.config.connections.filter((row) => row.keyRef === c.keyRef && row.id !== c.id).map((row) => row.name).join(', ') + '.' : '')} Key updates must be made on the main computer.</small><div class="actions"><button type="button" class="ghost" data-act="connection-key-save" data-id="${c.id}">Save service key now</button><button type="button" class="link" data-act="connection-key-cancel">Cancel key entry</button>${c.keyRef && S.keys.includes(c.keyRef) ? `<button type="button" class="link danger" data-act="connection-key-remove" data-id="${c.id}">Remove service key</button>` : ''}</div></div>` : ''}
      <details class="settings-detail"><summary>Advanced key reference</summary>${text('keyRef', 'Saved key name', 'SERVICE_API_KEY', 'maxlength="64" spellcheck="false" autocomplete="off"')}<small>Use an existing saved key or keep the automatically assigned name. Saving this reference does not replace the key value.</small></details></div>
    <div data-connection-kind="provider" ${c.kind === 'cli' || c.kind === 'plugin' ? '' : 'hidden'}>${choice('provider', 'Used through', opts([['', c.kind === 'plugin' ? 'Choose a subscription' : 'Other command-line tool'], ...CLOUD.map((p) => [p, LABEL[p]])], c.provider))}<small>Sign-in and plugin permissions belong to that provider. Switchboard does not copy its login.</small></div>
    <div data-connection-kind="cli" ${c.kind === 'cli' ? '' : 'hidden'}>${text('command', 'Command name', 'gh', 'maxlength="80" pattern="[A-Za-z0-9][A-Za-z0-9._+\\-]*" spellcheck="false"')}<small>A command name only, with no paths or arguments. Checking looks for the tool; it does not run this command or verify its account.</small></div>
    <div data-connection-kind="app" ${c.kind === 'app' ? '' : 'hidden'}>${choice('app', 'Desktop app', opts([['', 'Choose an app later'], ['muse-app', 'Muse app'], ['chatgpt-app', 'ChatGPT app']], c.app))}<small>Uses a prepared brief and returned report. A GUI-only app still needs a person or a supervised computer-control session; adding it does not create unattended automation.</small></div>
    <div class="field"><label for="cn-${c.id}-setup">Setup instructions</label><textarea id="cn-${c.id}-setup" data-connection-field="setup" data-setting="connections.${index}.setup" rows="3" maxlength="2000" placeholder="How to sign in or finish setup. Do not put passwords, tokens or keys here.">${esc(c.setup)}</textarea></div>
    <label class="check"><input type="checkbox" data-connection-field="enabled" ${c.enabled ? 'checked' : ''}> Available for projects to select</label>
    <small>Existing and future projects can choose this connection in their settings. Enabling it does not select it automatically for any project.</small>
    <div class="actions"><button type="button" class="ghost" data-act="connection-check" data-id="${c.id}" aria-describedby="connection-feedback-${c.id}" ${editorBusy() ? 'disabled' : ''}>${feedback?.tone === 'busy' ? 'Checking…' : connectionCheckLabel(c)}</button><button type="button" class="link danger" data-act="connection-remove" data-id="${c.id}">Remove connection</button></div>
    <p id="connection-feedback-${c.id}" class="connection-feedback ${feedback?.tone || 'info'}" data-connection-feedback="${c.id}" role="status" aria-live="polite" aria-atomic="true" ${feedback ? '' : 'hidden'}>${esc(feedback?.text || '')}</p>
    <small data-connection-verification="${c.id}">${esc(connectionVerificationText(state))}</small>
    <small>${c.service === 'elevenlabs' && c.kind === 'key' ? 'Test service access makes a read-only ElevenLabs account request. It does not generate audio or prove permission to every voice or operation.' : 'Local checks inspect installation and saved setup. Live service verification is not supported for this access method yet.'} Removing this connection does not sign out or delete a saved key.</small>
  </details>`;
}
function connectionDiscoveries() {
  const chosen = new Set((settingsEdit.draft.connections || []).map((c) => c.id));
  const available = (S.connections.discovered || []).filter((c) => !chosen.has(c.id));
  return available.length ? `<h3>Available to add</h3><small>Detected tools and saved key names. Adding one creates a draft connection; review its account and setup before saving.</small><ul class="connection-discoveries">${available.map((c) => `<li><div><b>${esc(c.name)}</b><small>${esc(c.reason || CONNECTION_KINDS[c.kind])}</small></div><button type="button" class="ghost" data-act="connection-import" data-id="${esc(c.id)}">Add</button></li>`).join('')}</ul>` : '<small>No additional connections detected. You can add one manually, including connections that still need setup.</small>';
}
function connectionsPane(c) {
  return `<small class="lead-s">Save a named connection once, then choose it in Project settings for each project. You can save unfinished setup and complete it later. Existing saved keys must also be added as connections and selected by the project.</small>
    <ol class="connection-steps"><li><b>Add and save a connection.</b> Name its service and account. Missing setup can wait.</li><li><b>Finish setup.</b> Add its protected key or sign in through its provider, then check setup. ${(c.connections || []).filter((row) => connectionState(row).status === 'ready').length} of ${(c.connections || []).length} connections currently ready.</li><li><b>Choose it for a project.</b> <button type="button" class="link" data-act="project-connections">${S.cur ? 'Open this project’s connections' : 'Create a project and choose connections'}</button></li></ol>
    <small class="connection-boundary">Project selection controls what Switchboard routes and passes to tasks. Native plugins, logins and their wider permissions stay with their provider; this is not an operating-system sandbox.</small>
    <div id="connectionKeyError" class="edit-message bad" role="status" ${S.connections.keyError ? '' : 'hidden'}>${esc(S.connections.keyError || '')}</div>
    <div class="actions"><button type="button" class="ghost" data-act="connection-add">Add connection</button><button type="button" class="ghost" data-act="connections-refresh">Refresh status and discovery</button></div>
    <div id="connectionReview"></div><div id="connectionList">${(c.connections || []).map(connectionCard).join('') || '<p class="hint-p">No shared connections saved yet.</p>'}</div>
    <div id="connectionDiscoveries">${connectionDiscoveries()}</div>
    <details class="settings-detail" id="connectionKeys" ${settingsEdit.expanded.includes('connectionKeys') ? 'open' : ''}><summary>Other saved keys — advanced</summary>
      <small class="lead-s">Use Update service key on the named connection above. These advanced controls also manage older keys not assigned to a connection. Values stay protected on the main computer and are never displayed. Add and Remove save immediately, separately from Save changes. Open this dashboard on the main computer to change keys.</small>
      <div id="keyList">${keyList()}</div><small>To add or replace a key, open its named connection and choose Update service key. An unassigned saved key can be added as a connection from Available to add.</small><small id="keyMessage" role="status"></small>
    </details>`;
}
function syncConnectionStatus() {
  if (modalKind !== 'settings' || !settingsEdit || !$('#connectionList')) return;
  const keyError = $('#connectionKeyError');
  if (keyError) { keyError.hidden = !S.connections.keyError; keyError.textContent = S.connections.keyError || ''; }
  for (const c of readConnectionRows()) {
    const state = connectionState(c);
    const label = $('[data-connection-status="' + c.id + '"]'), message = $('[data-connection-message="' + c.id + '"]'), checked = $('[data-connection-checked="' + c.id + '"]');
    if (label) label.textContent = state.label;
    if (message) message.textContent = state.message;
    if (checked) checked.textContent = state.checkedAt ? 'Last checked ' + whenT(state.checkedAt) : '';
    const verification = $('[data-connection-verification="' + c.id + '"]'); if (verification) verification.textContent = connectionVerificationText(state);
    const feedback = connectionFeedback(c), output = $('[data-connection-feedback="' + c.id + '"]');
    if (output) {
      output.hidden = !feedback; output.textContent = feedback?.text || '';
      output.className = 'connection-feedback ' + (feedback?.tone || 'info');
    }
    for (const button of $$('[data-act="connection-check"]')) if (button.dataset.id === c.id) {
      button.disabled = editorBusy(); button.textContent = feedback?.tone === 'busy' ? 'Checking…' : connectionCheckLabel(c);
    }
  }
}
async function refreshConnections(value) {
  value ||= await api('GET', '/api/connections');
  S.connections = value;
  if (value.revision && value.revision !== S.config._revision) receiveConfig(await api('GET', '/api/config'));
  syncConnectionStatus();
  if (modalKind === 'settings' && $('#connectionDiscoveries')) $('#connectionDiscoveries').innerHTML = connectionDiscoveries();
  return value;
}
async function checkConnection(id) {
  if (editorBusy()) return;
  captureModalDraft();
  const connection = (settingsEdit.draft.connections || []).find((c) => c.id === id);
  if (!connection) return;
  const edit = settingsEdit;
  if (connectionState(connection).status === 'draft') {
    showConnectionFeedback(edit, connection, 'Save changes first, then click ' + connectionCheckLabel(connection) + ' again. Saving applies all changes in this form. This check has not saved anything.', 'info', true);
    const save = $('#editSave');
    if (save && !save.disabled) { save.scrollIntoView?.({ block: 'nearest' }); save.focus(); }
    return;
  }
  const matchingRow = (view) => {
    const row = (view.connections || []).find((c) => c.id === id && same(connectionMetadata(c), connectionMetadata(connection)));
    if (!row) throw Object.assign(new Error('This connection changed. Review latest settings before checking its account and setup.'), { status: 409 });
    if (!row.fingerprint) throw new Error('The hub did not return a setup fingerprint. Check setup again after reconnecting.');
    return row;
  };
  const remote = connection.machine !== 'hub' && connection.machine !== S.hub.id;
  const live = connection.service === 'elevenlabs' && connection.kind === 'key';
  const outcome = (row) => (CONNECTION_STATUS[row.status] || row.status)
    + (remote ? ' (based on last reported computer setup)' : '') + ': ' + row.message
    + (remote ? ' A provider update was requested asynchronously. After sign-in changes, wait for a new computer report and check setup again.' : '');
  let checkedRow = null, refreshingCheckedView = false;
  const runCheck = async (body) => {
    const view = await api('POST', '/api/connections/' + encodeURIComponent(id) + '/check', body);
    checkedRow = matchingRow(view);
    refreshingCheckedView = true;
    await refreshConnections(view);
    refreshingCheckedView = false;
    return checkedRow;
  };
  setEditorSaving(edit, true);
  showConnectionFeedback(edit, connection, live ? 'Testing ElevenLabs account access with the saved service key… No audio is generated.' : remote ? 'Requesting a provider update from the selected computer… It reports asynchronously; this check may use its last reported setup. No task is being run.' : 'Refreshing provider sign-in and discovery… No task is being run.', 'busy');
  try {
    if (live) {
      const current = matchingRow(await refreshConnections());
      const row = await runCheck({ expectedFingerprint: current.fingerprint, mode: 'live' });
      showConnectionFeedback(edit, connection, connectionVerificationText(row), row.verification?.status === 'verified' ? 'ok' : 'bad');
      return;
    }
    const refreshed = await api('POST', '/api/refresh');
    if (refreshed.machines) S.machines = refreshed.machines;
    let row = matchingRow(await refreshConnections());
    showConnectionFeedback(edit, connection, (remote ? 'Checking last reported setup for ' : 'Checking setup for ') + connection.name + '…', 'busy');
    row = await runCheck({ expectedFingerprint: row.fingerprint });
    if (row.status === 'needs-check' && row.enabled && ['cli', 'plugin'].includes(row.kind)) {
      showConnectionFeedback(edit, connection, 'Last check: ' + outcome(row));
      const machineId = row.machine === 'hub' ? S.hub.id : row.machine;
      const machine = S.machines.find((m) => m.id === machineId);
      const provider = LABEL[row.provider] || row.command || 'the selected tool';
      const question = 'Have you personally finished setup for “' + row.name + '” in ' + provider + '?\n\nAccount: ' + (row.account || 'the intended account (no label saved)') + '\nMac: ' + (machine?.name || row.machine)
        + (remote ? '\n\nThis check uses the computer’s last reported provider state. A fresh computer report may still be pending after the update request. Personally verify setup on that computer before confirming.' : '')
        + '\n\nConfirm that you signed in to this account and completed this tool’s setup on that computer. OK records your confirmation. Switchboard has not tested the tool’s service access.';
      if (!confirm(question)) {
        showConnectionFeedback(edit, connection, 'Last check: not confirmed. ' + outcome(row) + ' Finish setup, then click Check setup again.');
        return;
      }
      showConnectionFeedback(edit, connection, 'Recording your setup confirmation…', 'busy');
      row = await runCheck({ expectedFingerprint: row.fingerprint, confirmed: true });
    }
    showConnectionFeedback(edit, connection, 'Last check: ' + outcome(row), row.status === 'ready' ? 'ok' : 'info');
  } catch (err) {
    editorError(err);
    if (refreshingCheckedView) {
      edit.conflict = true; $('#reviewSettings').hidden = false;
      showConnectionFeedback(edit, connection, 'Last check: ' + outcome(checkedRow) + ' The check completed, but refreshing settings failed: ' + err.message + ' Review latest settings before making further changes.', 'bad');
    } else showConnectionFeedback(edit, connection, 'Last check could not finish: ' + err.message, 'bad');
  }
  finally { setEditorSaving(edit, false); }
}
async function saveConnectionKey(id, remove = false) {
  if (editorBusy()) return;
  captureModalDraft();
  const edit = settingsEdit, connection = edit.draft.connections.find((row) => row.id === id);
  if (!connection) return;
  if (connectionState(connection).status === 'draft') return showConnectionFeedback(edit, connection, 'Save this connection before updating its service key.', 'info', true);
  const saved = (S.connections.connections || []).find((row) => row.id === id && same(connectionMetadata(row), connectionMetadata(connection)));
  if (!saved?.fingerprint) return showConnectionFeedback(edit, connection, 'Refresh connection status before updating this key.', 'bad');
  if (edit.keyDraft?.connectionId !== id || edit.keyDraft.signature !== JSON.stringify(connectionMetadata(connection)) || edit.keyDraft.fingerprint !== saved.fingerprint || edit.keyDraft.name !== connection.keyRef) return showConnectionFeedback(edit, connection, 'This connection changed after key entry began. Cancel key entry, review its service and account, then enter the key again.', 'bad');
  const input = $('#serviceKeyValue'), value = remove ? '' : input?.value || '';
  if (!remove && !value.trim()) return showConnectionFeedback(edit, connection, 'Enter the new service key for ' + connection.name + '.', 'info');
  const affected = S.config.connections.filter((row) => row.keyRef === connection.keyRef).map((row) => row.name);
  if (remove && !confirm('Remove the saved service key used by ' + affected.join(', ') + '? These connections will need a new key.')) return;
  if (!remove && affected.length > 1 && !confirm('Replace the shared service key for ' + affected.join(', ') + '? All listed connections will use the replacement and need a fresh service test.')) return;
  setEditorSaving(edit, true);
  let committed = false;
  try {
    const result = await api('PUT', '/api/connections/' + encodeURIComponent(id) + '/key', { expectedFingerprint: saved.fingerprint, value });
    committed = true; S.keys = result.keys;
    if (input) input.value = '';
    edit.keyDraft = { connectionId: id, name: connection.keyRef, fingerprint: saved.fingerprint, signature: JSON.stringify(connectionMetadata(connection)), value: '' };
    await refreshConnections(result);
    setEditorSaving(edit, false); redrawSettings();
    showConnectionFeedback(edit, connection, remove ? 'Service key removed. Connection records are kept for setup.' : 'Service key saved. Test service access to check the new credential.', 'ok');
  } catch (err) {
    editorError(err);
    showConnectionFeedback(edit, connection, (committed ? 'Key change saved; refreshing status failed: ' : 'Service key was not changed: ') + err.message, 'bad');
  } finally { if (edit.saving) setEditorSaving(edit, false); }
}
async function saveServiceKey(removeName) {
  if (editorBusy()) return;
  captureModalDraft();
  const name = removeName || $('#kName').value.trim(), value = removeName ? '' : $('#kValue').value;
  if (!removeName && (!name || !value)) { $('#keyMessage').textContent = 'Enter both a key name and its value. To delete a key, use Remove beside its name.'; return; }
  if (removeName && !confirm('Remove the saved key ' + removeName + '? Every connection using this key will need setup again.')) return;
  const edit = settingsEdit;
  setEditorSaving(edit, true);
  let saved = false;
  try {
    const result = await api('PUT', '/api/keys', { name, value });
    S.keys = result.keys; saved = true; $('#keyList').innerHTML = keyList();
    if (!removeName) { $('#kName').value = ''; $('#kValue').value = ''; edit.keyDraft = { name: '', value: '' }; }
    await refreshConnections();
    $('#keyMessage').textContent = removeName ? 'Key removed. Connection records were kept for setup.' : 'Key saved separately. Add or update a connection with this key name, Save changes, then select it in each project.';
  } catch (err) { $('#keyMessage').textContent = (saved ? 'Key change saved; refreshing connection status failed: ' : 'Key change was not saved: ') + err.message; }
  finally { setEditorSaving(edit, false); }
}
function addConnection(candidate) {
  captureModalDraft();
  const c = connectionMetadata(candidate || { id: 'connection-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7) });
  if (c.kind === 'key' && !c.keyRef) c.keyRef = 'SERVICE_' + c.id.replace(/[^a-z0-9]/gi, '_').slice(-36).toUpperCase() + '_KEY';
  if ((settingsEdit.draft.connections || []).some((row) => row.id === c.id)) return;
  (settingsEdit.draft.connections ||= []).push(c);
  settingsEdit.expanded.push('connection-' + c.id); settingsEdit.tab = 'connections';
  redrawSettings(); editorMessage('Connection added to this draft. Complete what you know, then Save changes. Missing setup can be finished later.');
  const name = $('#cn-' + c.id + '-name'); if (name) name.focus();
}
function rebaseConnections(before = [], wanted = [], latest = []) {
  const previous = new Map(before.map((c) => [c.id, c])), draft = new Map(wanted.map((c) => [c.id, c]));
  const result = new Map(latest.map((c) => [c.id, clone(c)]));
  for (const id of new Set([...previous.keys(), ...draft.keys()])) {
    if (same(previous.get(id), draft.get(id))) continue;
    if (draft.has(id)) result.set(id, clone(draft.get(id))); else result.delete(id);
  }
  return [...result.values()];
}
function connectionReview(before, wanted, latest) {
  const old = new Map((before || []).map((c) => [c.id, c])), draft = new Map((wanted || []).map((c) => [c.id, c])), saved = new Map((latest || []).map((c) => [c.id, c]));
  const conflicts = [...new Set([...old.keys(), ...draft.keys()])].filter((id) => !same(old.get(id), draft.get(id)) && !same(old.get(id), saved.get(id)) && !same(draft.get(id), saved.get(id)));
  return conflicts.map((id) => `<div class="edit-message"><b>${esc((draft.get(id) || old.get(id)).name || id)} changed elsewhere.</b><p>Your draft ${draft.has(id) ? 'keeps the complete connection record' : 'removes this connection'}. Review the latest saved record before saving.</p><details><summary>Latest saved connection</summary>${saved.has(id) ? connectionSummary(saved.get(id)) : '<p>Removed elsewhere.</p>'}</details></div>`).join('');
}
function connectionSummary(c) {
  const machine = (S.machines.find((m) => m.id === c.machine) || {}).name || (c.machine === 'hub' ? 'Main computer' : c.machine);
  const values = [['Name', c.name], ['Account', c.account || 'Not specified'], ['Connection method', CONNECTION_KINDS[c.kind] || c.kind], ['Available on', machine], ['Enabled', c.enabled ? 'Yes' : 'No'], ['Provider', c.provider && LABEL[c.provider]], ['Saved key name', c.keyRef], ['Command', c.command], ['App', c.app && (S.handoff[c.app] || {}).name || c.app], ['Setup instructions', c.setup]];
  return '<div class="facts connection-summary">' + values.filter(([, value]) => value).map(([label, value]) => '<div><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>').join('') + '</div>';
}
function openProjectConnections() {
  captureModalDraft();
  if (modalKind === 'settings' && (editorDirty(settingsEdit) || pendingSecret(settingsEdit))) return editorMessage('Save your connection changes and any key entry first, then open the project’s connections.', true);
  if (modalKind === 'settings') closeModal(true);
  if (!S.cur) return newProject();
  threadModal();
  const details = $('#threadConnections'); if (details) { details.open = true; const summary = $('summary', details); if (summary) summary.focus(); }
}
function projectConnectionsFields(c) {
  const selected = c.connections || [], rows = (S.config.connections || []).map(connectionMetadata);
  for (const id of selected) if (!rows.some((row) => row.id === id)) rows.push({ ...connectionMetadata({ id, name: id }), missing: true });
  return `<details class="settings-detail" id="threadConnections"><summary>Connections for this project${selected.length ? ' (' + selected.length + ')' : ''}</summary><small class="lead-s">Choose which shared connections this project may request. Nothing is selected automatically, including previously saved service keys. Tasks must request a selected connection before Switchboard passes its key or routes work through it.</small><small>Selection controls Switchboard routing and supplied credentials. Native plugins and logins keep their provider’s permissions; it is not an operating-system sandbox.</small>${rows.length ? rows.map((row) => `<div class="project-connection"><label class="check"><input type="checkbox" data-project-connection="${esc(row.id)}" ${selected.includes(row.id) ? 'checked' : ''}> ${esc(row.name)}${row.account ? ' · ' + esc(row.account) : ''}</label><small>${row.missing ? 'Unavailable — this saved connection was removed. Kept selected until you remove it.' : esc(connectionState(row).label + ' · ' + ((S.machines.find((m) => m.id === row.machine) || {}).name || (row.machine === 'hub' ? 'Main computer' : row.machine)))}</small><div data-project-resource-wrap="${esc(row.id)}" ${selected.includes(row.id) ? '' : 'hidden'}><label for="resource-${esc(row.id)}">Project resource instructions (optional)</label><textarea id="resource-${esc(row.id)}" data-project-resource="${esc(row.id)}" rows="2" maxlength="1000" placeholder="For example: use the Parent Care workspace or this repository. Do not include keys or passwords.">${esc((c.connectionResources || {})[row.id] || '')}</textarea></div></div>`).join('') : '<p>No shared connections yet. Add them in Settings → Connections, then return here.</p>'}<small>Resource instructions guide the agent; they do not change the service account’s actual permissions. Unavailable connections stay selected and explain setup problems instead of silently using another account.</small></details>`;
}
function readProjectConnections() {
  const connections = $$('#sheet [data-project-connection]').filter((input) => input.checked).map((input) => input.dataset.projectConnection).sort();
  const connectionResources = {};
  for (const input of $$('#sheet [data-project-resource]')) if (connections.includes(input.dataset.projectResource) && input.value.trim()) connectionResources[input.dataset.projectResource] = input.value.trim();
  return { connections, connectionResources };
}
function projectConnectionReviewValues(value) {
  if (!(value.connections || []).length) return '<p>No connections selected.</p>';
  return '<ul class="connection-review-list">' + value.connections.map((id) => {
    const connection = (S.config.connections || []).find((row) => row.id === id);
    const label = connection ? connection.name + (connection.account ? ' · ' + connection.account : '') : id + ' — unavailable';
    const resource = (value.connectionResources || {})[id];
    return '<li><b>' + esc(label) + '</b><p>' + (resource ? 'Resource instructions: ' + esc(resource) : 'No project resource instructions.') + '</p></li>';
  }).join('') + '</ul>';
}
function leadLabel(lead) {
  if (!lead) return 'Use app default';
  return (lead.provider === 'auto' ? 'Auto' : (LABEL[lead.provider] || lead.provider) + (lead.model ? ' · ' + lead.model : ' · provider default')) + (lead.effort ? ' · ' + lead.effort + ' reasoning' : '') + (lead.advisor ? lead.advisor === 'off' ? ' · advisor off' : ' · advisor: ' + lead.advisor : '');
}
function leadModels(provider) {
  const models = new Set();
  for (const machine of S.machines) {
    const cat = (machine.catalog || {})[provider];
    if (!machine.online || !cat || !cat.installed || !cat.authed) continue;
    for (const value of Object.values(cat.models || {})) for (const model of (Array.isArray(value) ? value : [value])) if (typeof model === 'string' && model) models.add(model);
    for (const model of Object.keys(cat.effortsByModel || {})) models.add(model);
  }
  return [...models].sort();
}
function leadModelOptions(provider, selected) {
  const models = leadModels(provider);
  return savedOption('', 'Provider default', selected)
    + models.map((model) => savedOption(model, model, selected)).join('')
    + (selected && !models.includes(selected) ? savedOption(selected, selected + ' — unavailable', selected) : '');
}
function leadEfforts(provider, model) {
  const levels = new Set();
  for (const machine of S.machines) {
    if (!machine.online) continue;
    for (const [id, cat] of Object.entries(machine.catalog || {})) {
      if ((provider !== 'auto' && id !== provider) || !['claude', 'codex', 'grok', 'gemini'].includes(id) || !cat.installed || !cat.authed) continue;
      const defaults = [...new Set(Object.values(cat.models || {}).flat().filter(Boolean))];
      const advertised = defaults.concat(Object.keys(cat.effortsByModel || {}));
      if (model && !advertised.includes(model)) continue;
      const supported = model ? cat.effortsByModel?.[model] || cat.efforts
        : defaults.length ? defaults.flatMap((name) => cat.effortsByModel?.[name] || cat.efforts || []) : cat.efforts;
      for (const effort of supported || []) levels.add(effort);
    }
  }
  return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].filter((level) => levels.has(level));
}
function leadEffortOptions(provider, model, selected) {
  const levels = leadEfforts(provider, model);
  return savedOption('', 'Automatic — follow the task', selected)
    + levels.map((level) => savedOption(level, { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum', ultra: 'Ultra' }[level], selected)).join('')
    + (selected && !levels.includes(selected) ? savedOption(selected, selected + ' — unavailable', selected) : '');
}
function syncLeadEfforts(prefix, clear = false) {
  const provider = $('#' + prefix + 'Lead')?.value || '', model = $('#' + prefix + 'LeadModel')?.value || '', effort = $('#' + prefix + 'LeadEffort');
  if (!effort) return;
  const selected = clear ? '' : effort.value;
  effort.innerHTML = leadEffortOptions(provider, model, selected); effort.value = selected;
  const wrap = $('#' + prefix + 'LeadEffortField'); if (wrap) wrap.hidden = !provider;
  syncLeadAdvisor(prefix);
}
function leadAdvisorOptions(provider, model, selected = '') {
  const models = new Set();
  if (provider === 'claude') for (const machine of S.machines) {
    const cat = machine.catalog?.[provider];
    if (!machine.online || !cat?.installed || !cat.authed) continue;
    for (const advisor of model ? cat.advisorModels?.[model] || [] : Object.values(cat.advisorModels || {}).flat()) models.add(advisor);
  }
  return savedOption('', 'Use Claude Code default', selected) + savedOption('off', 'Off for this PM', selected)
    + [...models].sort().map((name) => savedOption(name, name, selected)).join('')
    + (selected && selected !== 'off' && !models.has(selected) ? savedOption(selected, selected + ' — unavailable for this PM', selected) : '');
}
function syncLeadAdvisor(prefix, clear = false) {
  const provider = $('#' + prefix + 'Lead')?.value || '', model = $('#' + prefix + 'LeadModel')?.value || '';
  const input = $('#' + prefix + 'LeadAdvisor'), wrap = $('#' + prefix + 'LeadAdvisorField');
  if (wrap) wrap.hidden = provider !== 'claude';
  if (!input) return;
  const selected = clear ? '' : input.value;
  input.innerHTML = leadAdvisorOptions(provider, model, selected); input.value = selected;
}
function leadAdvisorField(prefix, lead) {
  const provider = lead?.provider || '';
  return `<div class="field" id="${prefix}LeadAdvisorField" ${provider !== 'claude' ? 'hidden' : ''}>
    <label for="${prefix}LeadAdvisor">PM advisor (optional)</label><div>
    <select id="${prefix}LeadAdvisor" data-setting="lead.advisor">${leadAdvisorOptions(provider, lead?.model || '', lead?.advisor || '')}</select>
    <small>Claude can consult this model while planning, applying changes and summarizing. The PM keeps the model selected above. Consultations add usage; Fable may use paid credits. Claude decides when to consult, so a selection does not prove a consultation occurred.</small>
    <small>The default follows Claude Code settings on the executing computer. Off overrides them for this PM. Workers keep their own Claude settings. Model choices require Claude Code 2.1.321 or later and account access. Other providers have no supported native advisor control here.</small>
    </div></div>`;
}
function leadHelp(provider) {
  if (!provider) return 'Follows the app’s Project Manager choice, including future changes. Applies to planning, assigned apply/verify steps and final summaries in new runs; worker routing is unchanged.';
  if (provider === 'auto') return 'Auto uses routing preferences and may switch providers or models when needed. Applies to planning, assigned apply/verify steps and final summaries in new runs; worker routing is unchanged.';
  return 'Uses only ' + (LABEL[provider] || provider) + '. If it or your chosen model cannot run, the Project Manager stops instead of switching. Provider default uses this provider’s normal model selection. Applies to planning, assigned apply/verify steps and final summaries in new runs; worker routing is unchanged.';
}
function leadFields(prefix, lead, thread = false) {
  const provider = lead ? lead.provider : thread ? '' : 'auto', model = (lead && lead.model) || '';
  const choices = (thread ? [['', 'Use app default (' + leadLabel(S.config.lead) + ')']] : [])
    .concat([['auto', 'Auto'], ['claude', LABEL.claude], ['codex', LABEL.codex], ['grok', LABEL.grok], ['gemini', LABEL.gemini]]);
  return `<p class="lead-s">The Project Manager is the AI that plans your work, delegates tasks to agents, reviews their results and writes the final response.</p><div class="field"><label for="${prefix}Lead">Project Manager</label><div><select id="${prefix}Lead" data-setting="lead.provider">${choices.map(([value, label]) => savedOption(value, label, provider)).join('')}</select><small id="${prefix}LeadHelp">${esc(leadHelp(provider))}</small></div></div>
    <div class="field" id="${prefix}LeadModelField" ${!provider || provider === 'auto' ? 'hidden' : ''}><label for="${prefix}LeadModel">Project Manager model</label><div><select id="${prefix}LeadModel" data-setting="lead.model">${leadModelOptions(provider, model)}</select><small>Models detected on online, signed-in computers. A saved unavailable model stays selected until you change it.</small></div></div>
    <div class="field" id="${prefix}LeadEffortField" ${!provider ? 'hidden' : ''}><label for="${prefix}LeadEffort">Manager reasoning</label><div><select id="${prefix}LeadEffort" data-setting="lead.effort">${leadEffortOptions(provider, model, lead?.effort || '')}</select><small>How much reasoning the Project Manager uses to plan, apply changes when assigned, and summarize. Choices come from the selected model's reported capabilities. With Auto, an explicit level limits which models can run. Automatic follows the task. Worker quality is separate.</small></div></div>${leadAdvisorField(prefix, lead)}`;
}
function readLeadForm(prefix) {
  const input = $('#' + prefix + 'Lead');
  if (!input) return prefix === 't' ? (threadEdit.draft.lead ?? null) : (settingsEdit.draft.lead || { provider: 'auto', model: '' });
  const provider = input.value;
  const advisor = provider === 'claude' ? $('#' + prefix + 'LeadAdvisor')?.value || '' : '';
  return provider ? { provider, model: provider === 'auto' ? '' : $('#' + prefix + 'LeadModel').value, effort: $('#' + prefix + 'LeadEffort')?.value || '', ...(advisor ? { advisor } : {}) } : null;
}
function changeLeadProvider(prefix) {
  const provider = $('#' + prefix + 'Lead').value;
  // Never carry an exact model over to another provider, Auto or inheritance.
  const model = $('#' + prefix + 'LeadModel');
  model.innerHTML = leadModelOptions(provider, ''); model.value = '';
  $('#' + prefix + 'LeadModelField').hidden = !provider || provider === 'auto';
  $('#' + prefix + 'LeadHelp').textContent = leadHelp(provider);
  syncLeadEfforts(prefix, true);
  syncLeadAdvisor(prefix, true);
  updateEditorStatus();
}
function syncLeadModels() {
  if (modalKind !== 'settings' && modalKind !== 'thread') return;
  const prefix = modalKind === 'thread' ? 't' : 's', provider = $('#' + prefix + 'Lead'), model = $('#' + prefix + 'LeadModel');
  if (provider && model) { model.innerHTML = leadModelOptions(provider.value, model.value); syncLeadEfforts(prefix); }
}
function leadReviewNote(input, previous, saved, chosen) {
  if (!input || same(previous ?? null, saved ?? null) || same(chosen ?? null, saved ?? null)) return;
  const note = document.createElement('small'); note.className = 'review-note';
  note.textContent = 'Saved elsewhere: ' + leadLabel(saved); input.insertAdjacentElement('afterend', note);
}
function machineOptions(selected, thread = false) {
  const normal = thread ? savedOption('', 'Use app default: ' + ((S.machines.find((m) => m.id === (S.config.defaultMachine || S.hub.id)) || {}).name || 'hub'), selected) : '';
  const rows = S.machines.map((m) => savedOption(thread || !m.isHub ? m.id : '', (thread ? 'Only ' : '') + m.name + (m.isHub ? ' (main computer)' : '') + (m.online ? '' : ' — offline'), selected)).join('');
  const missing = selected && selected !== 'any' && !S.machines.some((m) => (thread || !m.isHub ? m.id : '') === selected);
  return normal + rows + (missing ? savedOption(selected, selected + ' — unavailable', selected) : '') + (thread ? savedOption('any', 'Any computer, whichever is least busy', selected) : '');
}
function redrawSettings() { modalKind = null; settingsModal(); }
const EDIT_POLICIES = { single: 'One editing agent at a time — recommended', parallel: 'All agents may edit at once', manager: 'Only the Project Manager edits' };
function editPolicyLabel(value) { return EDIT_POLICIES[value || 'single'] || value; }
function editPolicyField(prefix, value, thread = false) {
  const choices = (thread ? [['', 'Use app default (' + editPolicyLabel(S.config.editPolicy) + ')']] : []).concat(Object.entries(EDIT_POLICIES));
  return `<div class="field"><label for="${prefix}EditPolicy">Who can edit files</label><div><select id="${prefix}EditPolicy" data-setting="editPolicy">${choices.map(([key, label]) => savedOption(key, label, value || (thread ? '' : 'single'))).join('')}</select><small>Applies when file editing is allowed. One editor keeps other agents free to read and research. All editors can make conflicting changes or overwrite work. Manager-only adds proposal and apply steps, uses more AI allowance, and can be slower. This controls Switchboard jobs sharing a folder, not other apps editing it.</small></div></div>`;
}
function limitField(id, setting, label, value, maximum, fallback) {
  return `<div class="field"><label for="${id}">${label}</label><div><label class="check"><input type="checkbox" id="${id}Unlimited" data-limit="${id}" ${value === null ? 'checked' : ''}> Unlimited</label><input type="number" id="${id}" data-setting="${setting}" min="1" max="${maximum}" step="1" ${value === null ? 'disabled' : 'required'} value="${value === null ? fallback : value}"></div></div>`;
}
function syncLimitInputs() {
  if (editorBusy()) return;
  for (const id of ['sMax', 'sTimeout']) { const input = $('#' + id), toggle = $('#' + id + 'Unlimited'); if (input && toggle) { input.disabled = toggle.checked; input.required = !toggle.checked; } }
  if ($('#sPhoneEnabled') && $('#sNtfy')) { $('#sNtfy').disabled = !$('#sPhoneEnabled').checked; $('#sNtfy').required = $('#sPhoneEnabled').checked; }
}
function setEditorSaving(editor, saving) {
  editor.saving = saving;
  for (const input of $$('#sheet input, #sheet select, #sheet textarea, #sheet button')) input.disabled = saving;
  // Controls were locked; the stored draft is authoritative after a save/check.
  if (!saving && editor === settingsEdit && editor.base._revision !== S.config._revision) receiveConfig(S.config, false);
  updateEditorStatus(false);
  if (!saving) { syncLimitInputs(); syncConnectionStatus(); }
}
function resetSettings(section) {
  captureModalDraft();
  const d = S.configDefaults, c = settingsEdit.draft;
  if (!Object.keys(d).length) return editorMessage('Recommended defaults are unavailable. Reconnect to the main computer and try again.', true);
  const keys = { general: ['quality', 'access', 'editPolicy', 'defaultMachine', 'lean', 'lead'], notify: ['notify'], providers: ['disabledProviders'], execution: ['maxParallel', 'taskTimeoutMin'], routing: ['strengths'] }[section];
  if (keys) for (const key of keys) c[key] = clone(d[key]);
  if (section === 'providers') c.muse.enabled = d.muse.enabled;
  if (section === 'models') { c.claudeModels = clone(d.claudeModels); c.local.model = d.local.model; c.local.maxDifficulty = d.local.maxDifficulty; c.muse.model = d.muse.model; }
  redrawSettings(); editorMessage('Recommended defaults restored in this draft. Save changes to apply them.');
}
function validateEditorForm() {
  const fields = {};
  for (const input of $$('#sheet [data-setting]')) if (input.validity && !input.validity.valid) fields[input.dataset.setting] = input.validationMessage;
  if (!Object.keys(fields).length) return true;
  editorError({ message: 'Please correct the highlighted fields.', fields }); return false;
}
async function saveSettings() {
  if (settingsEdit.saving || !validateEditorForm()) return;
  captureModalDraft();
  const edit = settingsEdit, patch = changedFields(edit.base, edit.draft);
  const hasConfig = Object.keys(patch).length > 0;
  let configSaved = false, profileSaved = false, saveError = null;
  setEditorSaving(edit, true); editorMessage('Saving…');
  try {
    if (hasConfig) {
      const saved = await api('PUT', '/api/config', { ...patch, _revision: edit.base._revision });
      S.config = saved; edit.base = clone(saved); edit.draft = clone(saved); edit.conflict = false; configSaved = true;
    }
    if (edit.profile.trim() !== edit.profileBase.trim()) {
      const saved = await api('PUT', '/api/profile', { text: edit.profile, expected: edit.profileBase });
      S.profile = saved.profile; edit.profile = saved.profile; edit.profileBase = saved.profile; profileSaved = true;
    }
  } catch (err) { saveError = err; }
  // Refresh is a diagnostic step after saving; its failure does not undo a save.
  // It must still run when the independent profile save fails.
  let refreshError = null;
  if (configSaved) editorMessage('App settings saved. Checking provider setup…');
  if (configSaved) try { await api('POST', '/api/refresh'); } catch (err) { refreshError = err; }
  if (configSaved && Object.hasOwn(patch, 'connections')) try { await refreshConnections(); } catch (err) { refreshError ||= err; }
  setEditorSaving(edit, false); redrawSettings(); draw('all');
  if (saveError) {
    const recheck = refreshError ? ' Provider recheck also failed: ' + refreshError.message + '. Use Recheck in the sidebar to try again.' : configSaved ? ' Provider setup was rechecked.' : '';
    editorError({ ...saveError, message: saveError.message + recheck }, configSaved ? 'App settings saved. Shared context was not saved: ' : 'Changes were not saved: ');
    if (saveError.status === 401 || (refreshError && refreshError.status === 401)) askToken();
    return;
  }
  editorMessage(refreshError ? 'Changes saved. Provider recheck failed: ' + refreshError.message + '. Use Recheck in the sidebar to try again.' : configSaved || profileSaved ? 'Changes saved.' : 'No changes to save.', !!refreshError);
  if (refreshError && refreshError.status === 401) askToken();
}
async function reviewLatestSettings() {
  if (editorBusy()) return;
  captureModalDraft();
  const edit = settingsEdit, patch = changedFields(edit.base, edit.draft), oldBase = edit.base;
  setEditorSaving(edit, true); editorMessage('Loading the latest saved settings…');
  try {
    const latest = await api('GET', '/api/state');
    if (settingsEdit !== edit) return;
    S.config = latest.config; S.profile = latest.profile; S.configDefaults = latest.configDefaults || S.configDefaults;
    edit.base = clone(latest.config); edit.draft = mergeFields(latest.config, patch); edit.conflict = false;
    if (Object.hasOwn(patch, 'connections')) edit.draft.connections = rebaseConnections(oldBase.connections, patch.connections, latest.config.connections);
    if (latest.connections) S.connections = latest.connections;
    const ownProfile = edit.profile.trim() !== edit.profileBase.trim();
    const profileConflict = ownProfile && latest.profile.trim() !== edit.profileBase.trim();
    if (!ownProfile) { edit.profile = latest.profile; edit.profileBase = latest.profile; }
    else if (!profileConflict) edit.profileBase = latest.profile;
    setEditorSaving(edit, false); redrawSettings();
    editorMessage('Latest saved settings loaded. Your edits are kept. Review any changed values below, then Save changes.');
    const get = (obj, name) => name.split('.').reduce((v, key) => v && v[key], obj);
    for (const input of $$('#sheet [data-setting]')) {
      const name = input.dataset.setting, previous = get(oldBase, name), saved = get(latest.config, name);
      if (name === 'profile' || name.startsWith('lead.') || same(previous, saved) || same(get(edit.draft, name), saved)) continue;
      const note = document.createElement('small'); note.className = 'review-note';
      note.textContent = 'Saved elsewhere: ' + (Array.isArray(saved) ? saved.join(', ') || 'none' : String(saved)); input.insertAdjacentElement('afterend', note);
    }
    leadReviewNote($('#sLead'), oldBase.lead, latest.config.lead, edit.draft.lead);
    const connectionNote = $('#connectionReview');
    if (connectionNote && Object.hasOwn(patch, 'connections')) connectionNote.innerHTML = connectionReview(oldBase.connections, patch.connections, latest.config.connections);
    if (profileConflict) {
      edit.latestProfile = latest.profile;
      const note = document.createElement('div'); note.id = 'profileConflict'; note.className = 'edit-message';
      note.innerHTML = '<b>Shared context changed elsewhere.</b><p>Review the latest saved text before choosing which version to keep.</p><details><summary>Latest saved text</summary><pre></pre></details><div class="row"><button type="button" class="ghost" data-act="profile-use-latest">Use latest text</button><button type="button" class="ghost" data-act="profile-keep-draft">Replace with my draft on Save</button></div>';
      note.querySelector('pre').textContent = latest.profile; $('#sProfile').insertAdjacentElement('beforebegin', note); selectSettingsTab('you');
    }
  } catch (err) {
    if (settingsEdit !== edit) return;
    setEditorSaving(edit, false); editorError(err, 'Could not load the latest settings: ');
    if (err.status === 401) askToken();
  } finally {
    if (edit.saving) {
      edit.saving = false;
      if (settingsEdit === edit && modalKind === 'settings') setEditorSaving(edit, false);
    }
  }
}
function threadSettingsValues(th) {
  return { ...(typeof th.title === 'string' ? { title: th.title } : {}), cwd: th.cwd || '', machine: th.machine || '', access: th.access || '', editPolicy: th.editPolicy || '', quality: th.quality || '', lead: th.lead ? { ...clone(th.lead), effort: th.lead.effort || '' } : null, strengths: clone(th.strengths || {}), connections: [...(th.connections || [])].sort(), connectionResources: clone(th.connectionResources || {}) };
}
function redrawThreadSettings(id) { modalKind = null; threadModal(id); }
// Only cells edited in this window replace the latest saved override map.
// Clearing a previously set cell is an edit too; untouched new cells survive.
function rebaseStrengths(before, draft, latest) {
  const out = clone(latest);
  for (const kind of new Set([...Object.keys(before), ...Object.keys(draft)])) {
    const old = before[kind] || {}, wanted = draft[kind] || {};
    for (const provider of new Set([...Object.keys(old), ...Object.keys(wanted)])) {
      if (same(old[provider], wanted[provider])) continue;
      if (Object.hasOwn(wanted, provider)) (out[kind] ||= {})[provider] = wanted[provider];
      else if (out[kind]) { delete out[kind][provider]; if (!Object.keys(out[kind]).length) delete out[kind]; }
    }
  }
  return out;
}
async function reviewLatestThreadSettings() {
  if (editorBusy()) return;
  captureModalDraft();
  const edit = threadEdit, oldBase = edit.base, wanted = clone(edit.draft);
  const { strengths, ...patch } = changedFields(oldBase, wanted);
  const ownConnections = !same(oldBase.connections || [], wanted.connections || []) || !same(oldBase.connectionResources || {}, wanted.connectionResources || {});
  if (ownConnections) { patch.connections = clone(wanted.connections || []); patch.connectionResources = clone(wanted.connectionResources || {}); }
  setEditorSaving(edit, true); editorMessage('Loading the latest project settings…');
  try {
    const latest = (await api('GET', '/api/threads/' + edit.id)).thread;
    if (threadEdit !== edit) return;
    S.threads.set(edit.id, latest); edit.base = threadSettingsValues(latest);
    edit.draft = { ...mergeFields(edit.base, patch), strengths: rebaseStrengths(oldBase.strengths, wanted.strengths, edit.base.strengths) };
    edit.conflict = false;
    setEditorSaving(edit, false); redrawThreadSettings(edit.id);
    editorMessage('Latest project settings loaded. Your edited Project Manager choice, connections with resource instructions, and changed routing cells are kept. Other values follow the latest settings. Review the values, then Save changes to apply your draft.');
    leadReviewNote($('#tLead'), oldBase.lead, edit.base.lead, edit.draft.lead);
    if (ownConnections && (!same(oldBase.connections || [], edit.base.connections) || !same(oldBase.connectionResources || {}, edit.base.connectionResources))) {
      const detail = $('#threadConnections');
      if (detail) {
        detail.open = true;
        const note = document.createElement('div'); note.className = 'edit-message';
        note.innerHTML = '<b>Project connections changed elsewhere.</b><p>Your draft keeps its complete selection and resource instructions. Review the latest saved connections before saving:</p>' + projectConnectionReviewValues(edit.base);
        detail.insertAdjacentElement('afterbegin', note);
      }
    }
    const details = $('#threadRouting'); if (details && !same(oldBase.strengths, wanted.strengths)) details.open = true;
    for (const input of $$('#sheet [data-tk]')) {
      const { tk, tp } = input.dataset;
      const previous = (oldBase.strengths[tk] || {})[tp], saved = (edit.base.strengths[tk] || {})[tp], chosen = (edit.draft.strengths[tk] || {})[tp];
      if (same(previous, saved) || same(chosen, saved)) continue;
      const note = document.createElement('small'); note.className = 'review-note';
      note.textContent = 'Saved elsewhere: ' + (saved === undefined ? 'App default' : saved); input.insertAdjacentElement('afterend', note);
    }
  } catch (err) {
    if (threadEdit !== edit) return;
    setEditorSaving(edit, false); editorError(err, 'Could not load the latest project settings: ');
    if (err.status === 401) askToken();
  } finally {
    if (edit.saving) { edit.saving = false; if (threadEdit === edit && modalKind === 'thread') setEditorSaving(edit, false); }
  }
}
async function saveThreadSettings() {
  if (threadEdit.saving || !validateEditorForm()) return;
  captureModalDraft(); const edit = threadEdit, patch = changedFields(edit.base, edit.draft);
  if (!same(edit.base.strengths, edit.draft.strengths)) {
    patch.strengths = edit.draft.strengths; patch.expectedStrengths = edit.base.strengths;
  }
  if (!same(edit.base.lead ?? null, edit.draft.lead ?? null)) patch.expectedLead = clone(edit.base.lead ?? null);
  if (!same(edit.base.connections || [], edit.draft.connections || []) || !same(edit.base.connectionResources || {}, edit.draft.connectionResources || {})) {
    patch.connections = clone(edit.draft.connections || []); patch.connectionResources = clone(edit.draft.connectionResources || {});
    patch.expectedConnections = clone(edit.base.connections || []); patch.expectedConnectionResources = clone(edit.base.connectionResources || {});
  }
  setEditorSaving(edit, true);
  try {
    if (Object.keys(patch).length) {
      const saved = await api('PATCH', '/api/threads/' + edit.id, patch);
      S.threads.set(edit.id, saved); edit.base = threadSettingsValues(saved); edit.draft = clone(edit.base); edit.conflict = false;
    }
    setEditorSaving(edit, false); closeModal(true);
    // Metadata-chip openers are replaced on redraw; the header button stays put.
    $('#threadSettings')?.focus();
    loadRecent(edit.id); draw('all');
  } catch (err) { setEditorSaving(edit, false); editorError(err); if (err.status === 401) askToken(); }
}
function restartModal(impact) {
  const runs = impact.interruptedRuns || [];
  openModal('restart', '<h2>Review hub restart</h2><p class="sub-h">The dashboard reconnects when the main computer is running again.</p>'
    + '<p>' + impact.running + ' running agent(s) will be stopped. ' + impact.waiting + ' waiting plan(s) will be interrupted.</p>'
    + (runs.length ? '<p>These runs have work that will be interrupted; their saved history and results stay available:</p><ul>' + runs.map((r) => '<li>' + esc(r.title) + ' — ' + esc(r.status) + '</li>').join('') + '</ul>' : '<p>No runs are currently affected.</p>')
    + '<p>' + impact.handoffs + ' open app hand-off(s) stay available after restart.</p>'
    + (editorDirty(settingsEdit) ? '<p>Your unsaved Settings draft is kept in this page. It has not been applied.</p>' : '')
    + '<div id="restartError" class="edit-message bad" role="status" hidden></div><div class="row-end"><button type="button" class="ghost" data-act="return-settings">Back to settings</button><button type="button" class="btn" data-act="confirm-restart" data-revision="' + esc(impact.revision) + '">Restart now</button></div>');
}
window.addEventListener('beforeunload', (e) => { captureModalDraft(); if (editorDirty(settingsEdit) || pendingSecret(settingsEdit) || editorDirty(threadEdit) || editorBusy()) { e.preventDefault(); e.returnValue = ''; } });
function closeModalIf(kind) { if (modalKind === kind) closeModal(); }
function askToken() {
  if (modalKind === 'token') return;
  openModal('token', `<h2>Sign in to this hub</h2><p class="sub-h">Paste the link's token. On the main computer, run <code>switchboard link</code> to see it.</p>
    <form data-form="token"><input type="password" id="tok" placeholder="Hub token" autocomplete="off"><div class="row-end"><button class="btn">Sign in</button></div></form>`);
}
const seg = (name, cur, items) => `<div class="seg" data-seg="${name}" role="group" aria-label="Default ${name === 'quality' ? 'worker quality' : 'access'}">${items.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === cur}" class="${v === cur ? 'on' : ''}">${l}</button>`).join('')}</div>`;

function settingsModal(tab) {
  captureModalDraft();
  if (!settingsEdit) settingsEdit = { base: clone(S.config), draft: clone(S.config), profileBase: S.profile, profile: S.profile, tab: 'general', expanded: [] };
  const edit = settingsEdit, c = edit.draft;
  const decision = { enabled: false, keyRef: 'DECISIONS_API_KEY', maxCalls: 12, maxRepairs: 1, timeoutSeconds: 10, ...c.decisions };
  tab = tab || edit.tab;
  const hub = S.machines.find((m) => m.isHub);
  const localModels = (((hub || {}).catalog || {}).local || {}).available || [];
  const currentModel = (c.local || {}).model || '';
  const modelOptions = savedOption('', 'Automatic: the largest that fits comfortably', currentModel)
    + localModels.map((m) => savedOption(m.name, m.name + ' (' + m.gb + ' GB)', currentModel)).join('')
    + (currentModel && !localModels.some((m) => m.name === currentModel) ? savedOption(currentModel, currentModel + ' — not found on hub', currentModel) : '');
  const cols = CLOUD.filter((p) => p !== 'muse' || (c.muse && c.muse.enabled));
  const tabs = [['general', 'App defaults'], ['subs', 'AI providers'], ['connections', 'Connections'], ['advanced', 'Advanced'], ['you', 'Shared context'], ['hub', 'Main computer']];
  const pane = (id) => tab === id ? '' : 'hidden';
  const reset = (id) => `<button type="button" class="link reset" data-act="settings-reset" data-id="${id}">Restore recommended defaults</button>`;
  const details = (id) => `id="${id}" ${edit.expanded.includes(id) ? 'open' : ''}`;
  openModal('settings', `<h2>Settings</h2>
    <p class="sub-h">These apply to every project unless that project sets its own in Project settings. A dot on a tab means it has unsaved changes.</p>
    <div class="tabs stabs" role="tablist" aria-label="Settings sections">${tabs.map(([k, l]) => `<button type="button" role="tab" aria-selected="${k === tab}" tabindex="${k === tab ? 0 : -1}" data-act="stab" data-id="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div>
    <form data-form="settings" novalidate>
    <div id="editMessage" class="edit-message" role="status" hidden></div>
    ${pendingKeyNotice(edit)}
    <div class="spane" data-pane="general" ${pane('general')}>
      ${leadFields('s', c.lead)}
      <div class="field"><label id="defaultQualityLabel">Worker quality</label><div data-setting="quality">${seg('quality', c.quality, [['economy', 'Economy'], ['balanced', 'Balanced'], ['max', 'Max quality']])}<small>Used when the next run starts. Economy selects lower worker model tiers; Max quality steps them up. Balanced follows each task's difficulty. The Project Manager's reasoning is set separately above.</small></div></div>
      <div class="field"><label>Default access</label><div data-setting="access">${seg('access', c.access, [['read', 'Read only'], ['edit', 'Edit files']])}<small>Edit files lets agents write and run commands inside the project's folder. Full auto is granted separately to each project in Project settings.</small></div></div>
      ${editPolicyField('s', c.editPolicy)}
      <div class="field"><label for="sMachine">Preferred Computer</label><div><select id="sMachine" data-setting="defaultMachine">${machineOptions(c.defaultMachine || '')}</select><small>Used unless the project chooses a computer. A project with a working folder stays on one computer. For other projects, another computer may take over when this subscription cannot run here.</small></div></div>
      <div class="field"><label>Extra tools</label><div><label class="check"><input type="checkbox" id="sLean" data-setting="lean" ${c.lean ? 'checked' : ''}> Skip personal plugins and connectors for routine tasks</label><small>Claude and ChatGPT can reduce AI usage by loading fewer tools. Gemini blocks MCP use for routine tasks; its native customizations may still load. Tasks requesting a project connection can load that provider’s tools within its permissions. Grok is unaffected. ChatGPT skips its personal command-line configuration, which can include other preferences.</small></div></div>
      ${reset('general')}
      <h3>Decision checks</h3>
      <div class="field"><label for="sDecisions">OpenAI Decisions</label><div><label class="check"><input type="checkbox" id="sDecisions" data-setting="decisions.enabled" ${decision.enabled ? 'checked' : ''}> Help select context, reasoning effort and completion checks</label><small>Optional, separately billed API access. Relevant project text and worker results are sent to OpenAI. Planning and workers keep their subscription sign-ins. This default applies to new runs; each project can override on or off. Unavailable or uncertain checks use the existing workflow. Model assessments supplement actual verification.</small></div></div>
      <div class="field"><label for="sDecisionKey">Protected key name</label><div><input id="sDecisionKey" data-setting="decisions.keyRef" value="${esc(decision.keyRef)}" required><small>Use DECISIONS_API_KEY in protected service keys or the hub environment. Secure setup can also save OPENAI_API_KEY in the app's private .env.local, which is read only for Decisions and never exported to workers. ${S.decisions?.ready && S.decisions.keyRef === decision.keyRef ? 'A key is configured in ' + esc(S.decisions.source || 'protected storage') + '; service access requires an actual request.' : 'No key has been confirmed for this name.'}</small><button type="button" class="link" data-act="decisions-key">Add or update the protected key</button></div></div>
      <div class="field"><label for="sDecisionCalls">Calls per run</label><input type="number" id="sDecisionCalls" data-setting="decisions.maxCalls" min="1" max="40" step="1" required value="${decision.maxCalls}"></div>
      <div class="field"><label for="sDecisionRepairs">Automatic corrections</label><div><input type="number" id="sDecisionRepairs" data-setting="decisions.maxRepairs" min="0" max="2" step="1" required value="${decision.maxRepairs}"><small>0 checks and reports gaps. Up to 2 focused corrections can reuse an eligible local worker within existing permissions. App handoffs, connected services, system access and manager-only edits need deliberate follow-up.</small></div></div>
      <div class="field"><label for="sDecisionTimeout">Seconds per check</label><input type="number" id="sDecisionTimeout" data-setting="decisions.timeoutSeconds" min="1" max="30" step="1" required value="${decision.timeoutSeconds}"></div>
      <h3>Notifications</h3>
      <div class="field"><label>On the main computer</label><label class="check"><input type="checkbox" id="sNMac" data-setting="notify.mac" ${c.notify.mac ? 'checked' : ''}> Show a notification banner</label></div>
      <div class="field"><label>On your phone</label><div><label class="check"><input type="checkbox" id="sPhoneEnabled" ${c.notify.ntfy ? 'checked' : ''}> Send notifications through ntfy</label><small>Uses the separate ntfy app for iPhone or Android. <a href="https://docs.ntfy.sh/subscribe/phone/" target="_blank" rel="noopener noreferrer">Set up the phone app</a>, then subscribe to the same topic name you enter below.</small><label for="sNtfy">ntfy topic name</label><input type="text" id="sNtfy" data-setting="notify.ntfy" value="${esc(c.notify.ntfy || '')}" placeholder="Your notification topic" ${c.notify.ntfy ? '' : 'disabled'}><small>Use up to 64 letters, numbers, underscores or hyphens. Choose a hard-to-guess name: anyone who knows an unprotected topic can subscribe. The project name and a short task preview/status are sent to ntfy.sh. Uncheck to turn phone notifications off.</small></div></div>
      ${reset('notify')}
    </div>
    <div class="spane" data-pane="subs" ${pane('subs')}>
      <small class="lead-s">Choose which subscriptions may receive tasks. Open a subscription in the sidebar for its installation, sign-in and test results on each computer.</small>
      <div class="field"><label>Allow tasks</label><div class="checks" data-setting="disabledProviders">${PROVIDERS.filter((p) => p !== 'muse').map((p) => `<label class="check"><input type="checkbox" data-prov="${p}" ${c.disabledProviders.includes(p) ? '' : 'checked'}> ${LABEL[p]}</label>`).join('')}</div></div>
      <div class="field"><label>Muse Code</label><div><label class="check"><input type="checkbox" id="sMuse" data-setting="muse.enabled" ${c.muse.enabled ? 'checked' : ''}> Give worker tasks to Muse Code</label><small>Muse Code is the separately installed command-line agent. It never leads or joins read-only projects. The Muse app still uses manual hand-offs.</small></div></div>
      <small class="lead-s">Local Ollama only takes easy, tool-free tasks and stays out of Max quality. Its model is selected under Advanced.</small>
      ${reset('providers')}
    </div>
    <div class="spane" data-pane="advanced" ${pane('advanced')}>
      <small class="lead-s">The recommended defaults are a good starting point. These controls tune how work is assigned and run.</small>
      <details class="settings-detail" ${details('executionOptions')}><summary>Parallel work and time limits</summary>
        ${limitField('sMax', 'maxParallel', 'Agents at once', c.maxParallel, 12, 4)}
        ${limitField('sTimeout', 'taskTimeoutMin', 'Minutes per task', c.taskTimeoutMin, 600, 45)}
        <small>Unlimited removes this Switchboard limit; provider limits and computer capacity still apply. Unlimited agents can use your allowance quickly or overwhelm the computer. Unlimited duration can leave stuck work running until you stop it. Editing limits still apply. Agents already working keep their time limit; newly launched attempts use the new setting.</small>
        ${reset('execution')}
      </details>
      <details class="settings-detail" ${details('modelOptions')}><summary>Models</summary>
        <small class="lead-s">Model names below configure the main computer. Other computers use their own installed model settings. Work eligibility and routing preferences apply across the hub.</small>
        <div class="field"><label for="sLocalModel">Ollama on the main computer</label><div><select id="sLocalModel" data-setting="local.model">${modelOptions}</select><small>${localModels.length ? 'Only models found on the main computer are listed.' : 'No models detected on the main computer. A saved choice is kept until you change it.'}</small></div></div>
        <div class="field"><label for="sLocalMax">Hardest local task</label><select id="sLocalMax" data-setting="local.maxDifficulty">${[[1, '1: trivial only'], [2, '2: simple (recommended)'], [3, '3: normal work']].map(([v, l]) => savedOption(String(v), l, String(c.local.maxDifficulty))).join('')}</select></div>
        <div class="field"><label for="sMuseModel">Muse Code model</label><div><input type="text" id="sMuseModel" data-setting="muse.model" maxlength="80" value="${esc(c.muse.model || '')}" placeholder="Empty: Muse Code's default"></div></div>
        <h3>Claude model for each level</h3>
        ${['fast', 'balanced', 'deep', 'frontier'].map((t) => `<div class="field"><label for="cm-${t}">${t[0].toUpperCase() + t.slice(1)}</label><input type="text" id="cm-${t}" data-setting="claudeModels.${t}" data-cm="${t}" required value="${esc(c.claudeModels[t] || '')}"></div>`).join('')}
        <small>ChatGPT and Grok models are read from their own tools.</small>${reset('models')}
      </details>
      <details class="settings-detail" ${details('routingOptions')}><summary>Default routing preferences</summary>
        <small class="lead-s">0–10 sets a preference, not a guarantee. Availability, access, task needs, usage, workload and your feedback also affect the choice. The Project Manager row applies when Project Manager is Auto. A project can override individual scores in Project settings.</small>
        <div class="table-scroll"><table><tr><th>Task</th>${cols.map((p) => `<th>${LABEL[p]}</th>`).join('')}</tr>
        ${KINDS.map((k) => `<tr><td>${k === 'plan' ? 'Project Manager (planning)' : k}</td>${cols.map((p) => k === 'plan' && p === 'muse' ? '<td>—</td>' : `<td><input type="number" min="0" max="10" step="any" required aria-label="${k} preference for ${LABEL[p]}" data-setting="strengths.${k}.${p}" data-k="${k}" data-p="${p}" value="${(c.strengths[k] || {})[p] ?? 5}"></td>`).join('')}</tr>`).join('')}</table></div>
        ${reset('routing')}
      </details>
    </div>
    <div class="spane" data-pane="you" ${pane('you')}>
      <small class="lead-s">Shared context for every project: your projects, tools and preferences. The Project Manager can add lasting facts. Agents cannot read your chats in the other apps.</small>
      <textarea id="sProfile" data-setting="profile" rows="14" maxlength="6000" aria-label="Shared context">${esc(edit.profile)}</textarea><small id="profileCount"></small>
    </div>
    <div class="spane" data-pane="connections" ${pane('connections')}>${connectionsPane(c)}</div>
    <div class="spane" data-pane="hub" ${pane('hub')}>
      <p><b>${esc(S.hub.name || 'This computer')}</b> is your main computer: it runs Switchboard, coordinates the Project Manager and agents on connected computers, and stores Switchboard's shared projects, history, settings and protected service keys.</p><p>Preferred Computer chooses where tasks run. It does not move the main computer or transfer saved data. Moving Switchboard to another computer will need a separate transfer process.</p>
      <div class="facts"><div><span>Version</span><b>${esc(S.hub.version || '')}</b></div><div><span>Running on</span><b>${esc(S.hub.name || '')}</b></div><div><span>Started</span><b>${S.hub.startedAt ? esc(whenT(S.hub.startedAt)) : ''}</b></div><div><span>Running as login service</span><b>${S.hub.service ? 'Yes' : 'No — this process was started manually'}</b></div></div>
      <div class="row" style="margin-top:14px"><button type="button" class="ghost" data-act="restart-hub">Review restart</button><small>See exactly which work would be interrupted before restarting.</small></div>
      <div class="row" style="margin-top:10px"><button type="button" class="ghost" data-act="news">What's new</button></div>
    </div>
    <div class="editor-footer"><span id="editState" role="status"></span><button type="button" class="ghost" id="reviewSettings" data-act="settings-review" ${edit.conflict ? '' : 'hidden'}>Review latest settings</button><button type="button" class="ghost" data-act="close-modal">Close</button><button class="btn" id="editSave" title="Save changes (⌘S)">Save changes</button></div></form>`);
  if (edit.keyDraft?.connectionId && $('#serviceKeyValue')) $('#serviceKeyValue').value = edit.keyDraft.value || '';
  else if (edit.keyDraft && !edit.keyDraft.connectionId && $('#kName') && $('#kValue')) { $('#kName').value = edit.keyDraft.name; $('#kValue').value = edit.keyDraft.value; }
  syncLimitInputs();
  updateEditorStatus();
}
function keyList() {
  return S.keys.length ? `<ul class="keys">${S.keys.map((k) => `<li><code>${esc(k)}</code><button type="button" class="link danger" data-act="key-del" data-id="${esc(k)}">Remove</button></li>`).join('')}</ul>` : '<p class="hint-p">No keys saved.</p>';
}

function threadModal(threadId) {
  const th = S.threads.get(typeof threadId === 'string' ? threadId : S.cur);
  if (!th) return toast('Create a project to choose its settings');
  captureModalDraft();
  if (threadEdit && threadEdit.id !== th.id) {
    if (editorDirty(threadEdit) && !confirm('Discard the unsaved settings for the other project?')) return;
    threadEdit = null;
  }
  if (!threadEdit) {
    const base = threadSettingsValues(th);
    threadEdit = { id: th.id, base, draft: clone(base) };
  }
  const c = threadEdit.draft;
  const o = savedOption;
  openModal('thread', `<h2>Project settings</h2><p class="sub-h">These choices apply to this project only. Anything left on “Use app default” follows Settings, including later changes.</p>
    <form data-form="thread" novalidate>
    <div id="editMessage" class="edit-message" role="status" hidden></div>
    <div class="field"><label for="tTitle">Project name</label><input type="text" id="tTitle" data-setting="title" value="${esc(c.title || th.title || 'New project')}" maxlength="80" required></div>
    <div class="field"><label for="tCwd">Working folder</label><div><input type="text" id="tCwd" data-setting="cwd" value="${esc(c.cwd)}" placeholder="Empty: this project's own folder"><small>A full path on the computer that runs the work, for example ~/code/my-app. Empty uses that computer's Switchboard workspace folder.</small></div></div>
    <div class="field"><label for="tMachine">Runs on</label><div><select id="tMachine" data-setting="machine">${machineOptions(c.machine, true)}</select><small>A working folder belongs to one computer; “Any computer” only applies without a working folder. Files are not copied between computers.</small></div></div>
    <div class="field"><label for="tAccess">Agents may</label><div><select id="tAccess" data-setting="access">${o('', 'Use app default (' + (ACCESS[S.config.access] || 'Edit files') + ')', c.access)}${o('read', 'Read only: read files and search the web', c.access)}${o('edit', 'Edit files: write and run commands in the folder', c.access)}${o('full', 'System access (Full auto): eligible workers outside the folder', c.access)}</select><small>System access applies only to this project. ChatGPT stays workspace-restricted; eligible Claude/Grok workers can use system access. Agents already working keep their launch permissions.</small></div></div>
    ${editPolicyField('t', c.editPolicy, true)}
    ${leadFields('t', c.lead, true)}
    <div class="field"><label for="tDecisions">Decision checks</label><div><select id="tDecisions" data-setting="decisions">${o('', 'Use app default (' + (S.config.decisions?.enabled ? 'on' : 'off') + ')', c.decisions == null ? '' : c.decisions ? 'on' : 'off')}${o('on', 'On — separately billed OpenAI Decisions', c.decisions === true ? 'on' : '')}${o('off', 'Off', c.decisions === false ? 'off' : '')}</select><small>Applies when a new run starts. The key and bounded call/correction limits come from App defaults.</small></div></div>
    <div class="field"><label for="tQuality">Worker quality</label><div><select id="tQuality" data-setting="quality">${o('', 'Use app default (' + S.config.quality + ')', c.quality)}${o('economy', 'Economy', c.quality)}${o('balanced', 'Balanced', c.quality)}${o('max', 'Max quality', c.quality)}</select><small>Applies to workers in future runs. Project Manager reasoning is set separately above.</small></div></div>
    ${projectConnectionsFields(c)}
    <details class="settings-detail" id="threadRouting"><summary>Routing preferences for this project</summary>
      <small class="lead-s">Set only the scores this project needs to change. Blank follows the live app default shown as a placeholder. Zero is the weakest preference, not an off switch. The Project Manager row applies when Project Manager is Auto. These are preferences, not guarantees: availability, task needs, usage, access and feedback also matter. Eligible easy, tool-free work still prefers the local model.</small>
      <div class="table-scroll"><table class="thread-routing"><tr><th>Task</th>${CLOUD.map((p) => `<th>${LABEL[p]}</th>`).join('')}</tr>
      ${KINDS.map((k) => `<tr><td>${k === 'plan' ? 'Project Manager' : k}</td>${CLOUD.map((p) => k === 'plan' && p === 'muse' ? '<td>—</td>' : `<td><input type="number" min="0" max="10" step="any" data-setting="strengths.${k}.${p}" data-tk="${k}" data-tp="${p}" aria-label="${k} preference for ${LABEL[p]}" value="${(c.strengths[k] || {})[p] ?? ''}" placeholder="App: ${(S.config.strengths[k] || {})[p] ?? 5}"></td>`).join('')}</tr>`).join('')}</table></div>
      <button type="button" class="link reset" data-act="thread-routing-reset">Use app routing defaults for all tasks</button>
    </details>
    <div class="editor-footer"><span id="editState" role="status"></span><button type="button" class="ghost" id="reviewThread" data-act="thread-review" ${threadEdit.conflict ? '' : 'hidden'}>Review latest settings</button><button type="button" class="ghost" data-act="close-modal">Close</button><button class="btn" id="editSave" title="Save changes (⌘S)">Save changes</button></div></form>`);
  updateEditorStatus();
}
// Shown once after an upgrade, to people who already have threads.
const NEWS = {
  id: '0.2',
  title: 'Switchboard 0.2',
  intro: 'Your projects and files carried over. The short version of what changed:',
  items: [
    ['Agents can run commands', 'At Edit files, Claude and ChatGPT now run commands inside the project\'s folder without waiting for an approval nobody could give. When a task needs more, you get one question, and Full auto is granted to that project only.'],
    ['Send while it works', 'A new message can replace the work in progress, wait behind it, or run beside it, and only one run writes in a folder at a time.'],
    ['Nothing gets cut off', 'Long results are saved whole in the project\'s folder. The Files tab opens reports, images, audio and video from any computer, and you can drop files onto a project.'],
    ['Each project keeps its work together', 'The Project tab keeps its goal, the Project Manager\'s notes, and a checklist of what is waiting on you. Answers end with a next step you can send in one tap.'],
    ['Schedules', 'Ask for something "every morning" and the main computer runs it, then tells you when it finished or needs you.'],
    ['Settings worth a look', 'Shared context: what the Project Manager should know in every project. Connections: shared services, tools and protected keys that each project can choose. Main computer: restart after an update.'],
    ['Muse', 'The Project Manager can hand a step to the Muse app with the brief ready to paste, and picks up Muse\'s report. Muse Code can be added as a fourth subscription.'],
  ],
};
function whatsNew() {
  localStorage.setItem('sb.news', NEWS.id);
  openModal('news', `<h2>${MARK} ${NEWS.title}</h2><p class="sub-h">${NEWS.intro}</p>
    <ul class="news">${NEWS.items.map(([b, t]) => `<li><b>${b}</b><span>${t}</span></li>`).join('')}</ul>
    <div class="row-end"><button class="btn" data-act="close-modal" autofocus>Got it</button></div>`);
}
function handModal(taskId) {
  const t = S.tasks.get(taskId);
  if (!t) return;
  const name = esc(appName(t));
  openModal('hand', `<h2>What did ${name} say?</h2><p class="sub-h">Paste ${name}'s reply and the Project Manager carries on from it. Leave it empty if ${name} did the step and there is nothing to add.</p>
    <form data-form="handback" data-id="${t.id}"><textarea id="hbText" rows="9" autofocus placeholder="Paste the reply here"></textarea>
    <div class="row-end"><button type="button" class="ghost" data-act="close-modal">Cancel</button><button class="btn">This step is done</button></div></form>`);
}
function scheduleModal(sid) {
  const s = sid ? S.schedules.get(sid) : { text: '', repeat: 'day', at: '08:00', dow: 1, hours: 6, date: '', enabled: true };
  if (!s) return;
  const o = (v, l, cur) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${l}</option>`;
  openModal('schedule', `<h2>${sid ? 'Edit schedule' : 'Add a schedule'}</h2><p class="sub-h">The main computer sends this to the Project Manager in this project at the times you pick, whether or not this page is open.</p>
    <form data-form="schedule" data-id="${sid || ''}">
    <div class="field"><label>What to do</label><div><textarea id="scText" rows="4" autofocus placeholder="For example: Make today's Short from the next topic in topics.md and tell me when it is ready to review.">${esc(s.text)}</textarea><small>Write it so it makes sense by itself each time.</small></div></div>
    <div class="field"><label>How often</label><div><select id="scRepeat">${o('day', 'Every day', s.repeat)}${o('weekday', 'Weekdays', s.repeat)}${o('week', 'Once a week', s.repeat)}${o('hours', 'Every few hours', s.repeat)}${o('once', 'Once', s.repeat)}</select></div></div>
    <div class="field" data-when="day weekday week once"><label>At</label><div><input type="time" id="scAt" value="${esc(s.at)}"><small>The main computer's own clock.</small></div></div>
    <div class="field" data-when="week"><label>On</label><div><select id="scDow">${DAYS.map((d, i) => o(i, d, s.dow)).join('')}</select></div></div>
    <div class="field" data-when="hours"><label>Every</label><div><input type="number" id="scHours" min="1" max="168" value="${s.hours}"><small>Hours between runs.</small></div></div>
    <div class="field" data-when="once"><label>Date</label><div><input type="date" id="scDate" value="${esc(s.date)}"><small>Leave empty for the next time that hour comes round.</small></div></div>
    <div class="field"><label></label><div><label class="check"><input type="checkbox" id="scOn" ${s.enabled ? 'checked' : ''}> On</label></div></div>
    <div class="row-end"><button type="button" class="ghost" data-act="close-modal">Cancel</button><button class="btn">${sid ? 'Save' : 'Add schedule'}</button></div></form>`);
  syncWhen();
}
function syncWhen() {
  const r = $('#scRepeat'); if (!r) return;
  for (const f of $$('#sheet [data-when]')) f.hidden = !f.dataset.when.split(' ').includes(r.value);
}
let subProvider = null;
function subModal(p) {
  subProvider = p;
  const st = providerState(p);
  const wk = (S.usage.week || {})[p] || { input: 0, output: 0, tasks: 0 };
  const apps = (S.apps || {})[p] || [];
  const rows = S.machines.map((m) => {
    const c = (m.catalog || {})[p];

    const installed = !!(c && c.installed), signedIn = !!(c && c.authed);
    const models = c && c.models ? Object.entries(c.models).map(([t, v]) => t + ': ' + [].concat(v)[0]).join(', ') : '';
    const cmd = c && c.hint ? (/:\s/.test(c.hint) ? c.hint.replace(/^[^:]*:\s*/, '') : '') : '';
    const success = c && (c.lastSuccess || (c.lastTest && c.lastTest.ok ? c.lastTest : null));
    const last = c && c.lastTest;
    return `<div class="provider-check"><b>${esc(m.name)}${m.online ? '' : ' — offline'}</b>
      <div class="facts"><div><span>Installed</span><b>${installed ? 'Yes' : 'No'}</b></div><div><span>${p === 'local' ? 'Running detected' : 'Sign-in detected'}</span><b>${signedIn ? 'Yes' : 'No'}</b></div><div><span>Last successful test</span><b>${success ? esc(whenT(success.at)) + (success.model ? ' · ' + esc(success.model) : '') : 'Not tested successfully yet'}</b></div></div>
      ${last && !last.ok ? `<p class="field-error">Last test failed ${esc(whenT(last.at))}: ${esc(last.error || 'No successful reply')}</p>` : ''}
      ${models ? `<small>${esc(models)}</small>` : ''}
      ${c && c.hint && m.online ? (cmd ? `<div class="copy" style="margin-top:6px"><code>${esc(cmd)}</code><button type="button" class="ghost" data-act="copy">Copy</button></div><small>Run this in Terminal on ${esc(m.name)}, then press Recheck.</small>` : `<small>${esc(c.hint)}</small>`) : ''}
      <button type="button" class="ghost" data-act="test-sub" data-id="${p}" data-machine="${esc(m.id)}" ${m.online && installed && signedIn ? '' : 'disabled'}>Test on ${esc(m.name)}</button>
    </div>`;
  }).join('');
  const museApp = (S.handoff['muse-app'] || {}).installed;
  const muse = p !== 'muse' ? '' : `<div class="card-note"><div><b>The Muse app</b><p>${museApp ? 'Installed on the main computer.' : 'Not found on the main computer.'} It is built to be talked to and has no command line, so Switchboard cannot start it working. The Project Manager hands it one step at a time instead, for things only it can do (acting in your computer apps and on sites you are signed in to): the brief is copied for you to paste, and Muse's report comes back into the project.</p></div></div>
    <div class="card-note"><div><b>Muse Code</b><p>Meta's command-line agent, which takes worker tasks like Claude, ChatGPT and Grok. It is a separate install with its own sign-in and plan at dev.meta.ai.</p><p>To add it: install with <code>curl -fsSL https://dev.meta.ai/install.sh | sh</code>, run <code>muse</code> once to sign in, press Recheck, then switch it on here and press Test.</p></div>
    <div class="row"><label class="check"><input type="checkbox" id="museOn" ${(S.config.muse || {}).enabled ? 'checked' : ''}> Give worker tasks to Muse Code</label></div></div>`;
  openModal('sub', `<h2 class="p-${p}"><i class="lamp ${st.cls}"></i>${LABEL[p]}</h2><p class="sub-h">${p === 'local' ? 'A model running on your own computer through Ollama. ' : ''}${esc(st.text)}. ${fmtTok(wk.input + wk.output)} tokens over the last 7 days in ${wk.tasks} run${wk.tasks === 1 ? '' : 's'}.</p>
    ${muse}${p === 'gemini' ? '<div class="card-note"><div><b>Google subscription through Antigravity</b><p>Install Antigravity CLI 1.5.9 or newer and run <code>agy</code> once to sign in with Google. Recheck lists your available Gemini models; Test sends a short prompt using your plan allowance. Switchboard disables automatic AI-credit fallback for its calls.</p><p>Native Nano Banana image tasks need Edit files. Commands need System access. Video and music use supervised Google Flow or Gemini web-app connections selected for the project. These have separate quotas; account sign-in and generation are not verified by discovering an app.</p></div></div>' : ''}${rows}
    ${apps.length ? `<div class="field"><label>Connected apps</label><div><div class="apps">${apps.map((a) => `<span class="pill">${esc(a)}</span>`).join('')}</div><small>Its workers have used these, so the Project Manager can send work that needs them here.</small></div></div>` : ''}
    <small>${p === 'local' ? 'A test sends one short prompt to the local model.' : 'A test sends one short prompt through your subscription and uses a small amount of its allowance.'} Sign-in detection alone does not prove that a task will succeed.</small>
    <div id="testOut" class="test-out" role="status" hidden></div>
    <div class="row-end"><button type="button" class="ghost" data-act="recheck">Recheck</button><button type="button" class="btn" data-act="close-modal">Done</button></div>`);
}
async function shareModal() {
  let s = null;
  try { s = await api('GET', '/api/share'); } catch {}
  if (!s) return openModal('share', `<h2>Add a computer</h2><p class="sub-h">Open Switchboard on the main computer itself (${esc(S.hub.name || '')}) to get its link. The link is only shown there.</p><div class="row-end"><button class="btn" data-act="close-modal">OK</button></div>`);
  const join = `~/.local/bin/switchboard join "${s.url}"`;
  openModal('share', `<h2>Add a computer</h2><p class="sub-h">One computer is the hub and holds every project. Other computers, and your phone, open the same live view. A computer can also lend its own signed-in subscriptions.</p>
    ${s.lan ? '' : '<div class="setup" style="max-width:none"><b>Main computer is private to this computer right now.</b> Stop it and start it again with network sharing:<code>switchboard hub --lan</code></div>'}
    <h3>See this same view on another device</h3>
    <div class="copy"><code id="shareUrl">${esc(s.url)}</code><button type="button" class="ghost" data-act="copy">Copy</button></div>
    <small>Open it in a browser on the same network. The link is the key to your agents, so treat it like a password. Away from home, Tailscale on both devices lets the same link work with this computer's Tailscale name in place of the .local name.</small>
    <div class="row" style="margin-top:10px"><button type="button" class="ghost" data-act="new-link">Make a new link</button><small style="margin:0">The old one stops working at once; other devices then need the new one.</small></div>
    <h3>Let that computer run agents too</h3>
    <ol class="steps"><li>Copy the <code>switchboard</code> folder to the other computer and run <code>./install.sh</code> inside it. In the installer, choose <b>No</b> for <b>Start at login</b> and <b>Start the dashboard now</b>. This computer will join your existing hub.</li><li>In Terminal there, run:<div class="copy" style="margin-top:6px"><code id="shareJoin">${esc(join)}</code><button type="button" class="ghost" data-act="copy">Copy</button></div></li><li>It appears under Connections, and its signed-in subscriptions join the pool. Keep that Terminal open while it lends its agents.</li></ol>
    <div class="row-end"><button class="btn" data-act="close-modal">Done</button></div>`);
}

// ---------------------------------------------------------- attachments ---
function drawAttach() {
  const box = $('#attached');
  box.hidden = !S.attach.length;
  box.innerHTML = S.attach.map((a, i) => `<span class="att ${a.busy ? 'busy' : ''}">${icon(a.kind || kindOf(a.name))}${esc(a.name)}${a.busy ? '' : `<button type="button" data-act="unattach" data-id="${i}" aria-label="Remove">×</button>`}</span>`).join('');
}
function composerDraft() {
  const key = S.cur || 'new';
  if (!S.drafts.has(key)) S.drafts.set(key, { text: '', attach: [], quality: null, intent: 'auto', revision: 0 });
  return S.drafts.get(key);
}
function captureComposer(edited = false) {
  const draft = composerDraft();
  const input = $('#input');
  if (input) { if (edited || draft.text !== input.value) draft.revision = (draft.revision || 0) + 1; draft.text = input.value; }
  draft.attach = S.attach; draft.quality = S.draftQuality;
  if ($('#sendIntent')) draft.intent = $('#sendIntent').value || 'auto';
  return draft;
}
function restoreComposer() {
  const draft = composerDraft(), input = $('#input');
  S.attach = draft.attach; S.draftQuality = draft.quality;
  if ($('#sendIntent')) $('#sendIntent').value = draft.intent || 'auto';
  if (input) { input.value = draft.text; input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight || 0, 220) + 'px'; }
  drawAttach();
}
let creatingThread = null;
async function ensureThread() {
  if (S.cur) return S.cur;
  if (creatingThread) return creatingThread;
  const draft = captureComposer();
  creatingThread = (async () => {
    const th = await api('POST', '/api/threads', { quality: draft.quality || '' });
    S.threads.set(th.id, th); S.msgs.set(th.id, []);
    S.drafts.set(th.id, draft);
    if (S.drafts.get('new') === draft) S.drafts.delete('new');
    // A delayed create must not navigate away from a project opened meanwhile.
    if (!S.cur) { setCur(th.id); S.draftQuality = null; }
    return th.id;
  })();
  try { return await creatingThread; } finally { creatingThread = null; }
}
async function newProject() {
  if (activeOverlay() || editorBusy()) return;
  selectThread(null);
  try {
    const tid = await ensureThread();
    draw('all');
    if (S.cur === tid) { threadModal(tid); editorMessage('Project created. Choose its name, folder, connections and Project Manager before sending its first task.'); }
  } catch (err) { toast(err.message); }
}
async function addFiles(fileList) {
  const list = [...fileList].slice(0, 20);
  if (!list.length) return;
  const draft = captureComposer();
  let tid;
  try { tid = await ensureThread(); } catch (e) { return toast(e.message); }
  for (const f of list) {
    const slot = { name: f.name, busy: true };
    draft.attach.push(slot); if (S.cur === tid) { S.attach = draft.attach; drawAttach(); }
    try {
      const r = await fetch(`/api/threads/${tid}/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'That file could not be attached');
      Object.assign(slot, { path: j.path, name: j.name, kind: j.kind, busy: false });
    } catch (e) { const index = draft.attach.indexOf(slot); if (index >= 0) draft.attach.splice(index, 1); toast(e.message); }
    if (S.cur === tid) { S.attach = draft.attach; drawAttach(); }
  }
  loadRecent(tid);
  draw('all');
}

// -------------------------------------------------------------- actions ---
function setCur(tid) {
  S.cur = tid;
  if (tid) localStorage.setItem('sb.cur', tid); else localStorage.removeItem('sb.cur');
}
function selectThread(tid) {
  captureComposer();
  if (tid !== S.cur) { S.showN = 40; S.fileIndex = new Set(); S.filesVer++; S.dir = { tid: null, path: '', entries: null }; }
  setCur(tid);
  restoreComposer();
  S.unseen.delete(tid);
  S.sel = null; $('#detail').hidden = true; S.scope = 'thread';
  setRailOpen(false, false);
  stickNext = true;
  draw('all');
  if (tid) loadThread(tid);
  if (window.matchMedia('(min-width: 761px)').matches) $('#input').focus();
}
async function send(text, quick) {
  if (S.sending) return false;
  if (!S.ready && S.everConnected) { toast('Reconnect to the main computer before sending. Your draft is kept.'); return false; }
  text = String(text || '').trim();
  const files = quick ? [] : S.attach.filter((a) => a.path).map((a) => a.path);
  if (!text && !files.length) return;
  if (!quick && S.attach.some((a) => a.busy)) return toast('Still attaching a file');
  const draft = captureComposer(), submittedRevision = draft.revision, submittedFiles = [...draft.attach], intent = quick ? 'auto' : draft.intent || 'auto';
  S.sending = true; $('#send').disabled = true;
  try {
    const tid = await ensureThread();
    await api('POST', `/api/threads/${tid}/messages`, { text, files, intent });
    if (!quick) {
      if (composerDraft() === draft) captureComposer();
      if (draft.revision === submittedRevision) { draft.text = ''; draft.intent = 'auto'; }
      draft.attach = draft.attach.filter((slot) => !submittedFiles.includes(slot));
      if (composerDraft() === draft) restoreComposer();
    }
    stickNext = true; draw('all');
    return true;
  } catch (e) { toast(e.message); return false; }
  finally { S.sending = false; $('#send').disabled = false; draw('all'); }
}
function showPane(pane) {
  S.pane = pane; S.sel = null; $('#detail').hidden = true; syncDetail();
  setBoardOpen(true);
  drawBoard();
}
function setRailOpen(open, restore = true) {
  const rail = $('#rail'), backdrop = $('#railBackdrop'), toggle = $('#toggleRail');
  rail.classList.toggle('open', open);
  if (open && $('#board')) $('#board').classList.remove('open');
  syncDrawers();
  if (backdrop) backdrop.hidden = !open;
  if (toggle && toggle.setAttribute) toggle.setAttribute('aria-expanded', String(open));
  if (open) { const close = $('#closeRail'); if (close) close.focus(); }
  else if (restore && toggle) toggle.focus();
}

document.addEventListener('toggle', (e) => {
  if (!e.target.isConnected) return;
  if (e.target.dataset?.run) S.runDisclosure.set(e.target.dataset.run, e.target.open);
  const key = e.target.dataset?.disclosure; if (key) { if (e.target.open) S.open.add(key); else S.open.delete(key); }
}, true);
document.addEventListener('click', (e) => {
  if (e.target === $('#modal') && modalKind !== 'token') return closeModal();
  if (e.target === $('#viewer')) return closeViewer();
  const segBtn = e.target.closest('[data-seg] button');
  if (segBtn) { for (const b of segBtn.parentElement.children) { b.classList.toggle('on', b === segBtn); b.setAttribute('aria-pressed', String(b === segBtn)); } clearTransientMessage(); updateEditorStatus(); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const { act, id } = el.dataset;
  if (act === 'del-thread') {
    e.stopPropagation(); e.preventDefault();
    const th = S.threads.get(id);
    if (th && confirm(`Delete "${th.title}" and its agents' history? Files the agents made stay on disk.`)) guard(api('DELETE', `/api/threads/${id}`));
    return;
  }
  if (act === 'resolve-project') { if (id && id !== S.cur) selectThread(id); return showPane('project'); }
  if (act === 'resources') return resourceModal();
  if (act === 'resource-tab') { resourceModal(id); $(`[data-act="resource-tab"][data-id="${id}"]`)?.focus(); return; }
  if (act === 'app-defaults') return settingsModal('general');
  if (act === 'decisions-key') {
    captureModalDraft(); const name = settingsEdit.draft.decisions?.keyRef || 'DECISIONS_API_KEY';
    settingsModal('connections');
    if ($('#kName')) $('#kName').value = name;
    $('#kValue')?.focus(); return;
  }
  if (act === 'archive-project') return guard(api('PATCH', `/api/threads/${id}`, { archived: el.dataset.archived === 'true' }).then(() => toast(el.dataset.archived === 'true' ? 'Archived. Active work and schedules are unchanged.' : 'Project restored.')));
  if (act === 'connection-setup') {
    settingsModal('connections');
    const row = id && document.getElementById('connection-' + id);
    if (row) { row.open = true; $('summary', row)?.focus(); row.scrollIntoView?.({ block: 'center' }); }
    return;
  }
  if (act === 'inspect-run') { S.open.add('run:' + id); S.runDisclosure.set(id, true); showPane('agents'); const row = $$('[data-run]').find((r) => r.dataset.run === id); row?.scrollIntoView?.({block:'nearest'}); return; }
  if (act === 'view-answer' || act === 'review-approval') return guard(revealRunMessage(id, act === 'review-approval'));

  if (act === 'file-origin') {
    const task = [...S.tasks.values()].find((t)=>t.threadId===S.cur && t.report===el.dataset.path);
    if (task) return openTask(task.id);
    showPane('agents'); return toast('Only saved task reports have a direct work link. Other files are shown in the project run history.');
  }
  if (act === 'thread') return selectThread(id);
  if (act === 'task') return openTask(id);
  if (act === 'close-detail') return closeDetail();
  if (act === 'tab') { S.tab = id; drawDetailHead(); $(`[data-act="tab"][data-id="${id}"]`)?.focus(); return drawDetailBody(); }
  if (act === 'think') return el.classList.toggle('open');
  if (act === 'pane') return showPane(id);
  if (act === 'scope') { S.scope = id; return drawBoard(); }
  if (act === 'fmode') { S.fmode = id; if (id === 'folders' && S.dir.tid !== S.cur) return loadDir(''); return drawBoard(); }
  if (act === 'open-dir') { S.fmode = 'folders'; return loadDir(el.dataset.path || ''); }
  if (act === 'open-file') { if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); return openFile(el.dataset.path, el.dataset.tid); }
  if (act === 'close-viewer') return closeViewer();
  if (act === 'attach-path') {
    if (el.dataset.tid !== S.cur) return toast('Open that project to attach its files');
    const p = el.dataset.path;
    if (!S.attach.some((a) => a.path === p)) S.attach.push({ path: p, name: p.split('/').pop(), kind: kindOf(p) });
    drawAttach(); closeViewer(); return $('#input').focus();
  }
  if (act === 'unattach') { S.attach.splice(Number(id), 1); return drawAttach(); }
  if (act === 'pick-files') return $('#filePick').click();
  if (act === 'expand') { S.open.add(id); return draw('all'); }
  if (act === 'earlier') { S.showN += 40; return draw('all'); }
  if (act === 'say') return send(el.dataset.text, true);
  if (act === 'approve') return guard(api('POST', `/api/runs/${id}/approve`, { choice: el.dataset.choice, approvalId: el.dataset.approval || undefined }));
  if (act === 'escalate') return guard(api('POST', `/api/runs/${id}/escalate`));
  if (act === 'fb') return guard(api('POST', `/api/runs/${id}/feedback`, { v: Number(el.dataset.v) }));
  if (act === 'hand-open') {
    el.disabled = true; return guard(openHandoff(id)).finally(() => { el.disabled = false; });
  }
  if (act === 'hand-reply') return handModal(id);
  if (act === 'hand-skip') return guard(api('POST', `/api/tasks/${id}/handoff`, { action: 'skip' }));
  if (act === 'stop-task') return guard(api('POST', `/api/tasks/${S.sel}/cancel`));
  if (act === 'stop-run') return guard(api('POST', `/api/runs/${id}/cancel`));
  if (act === 'retry-task') return guard(api('POST', `/api/tasks/${S.sel}/retry`, { provider: ($('#rProv') || {}).value || '', model: ($('#rModel') || {}).value || '', effort: ($('#rEff') || {}).value || '' }).then(() => { S.events.delete(S.sel); S.bodies.delete(S.sel); openTask(S.sel); }));
  if (act === 'example') { $('#input').value = el.dataset.text; $('#input').dispatchEvent(new Event('input')); return $('#input').focus(); }
  if (act === 'sub') return subModal(id);

  if (act === 'recheck') {
    el.disabled = true;
    return api('POST', '/api/refresh').then(() => { if (modalKind === 'sub') subModal(subProvider); toast('Checked again'); }, (err) => toast(err.message)).finally(() => { el.disabled = false; });
  }
  if (act === 'test-sub') {
    const out = $('#testOut'), machine = S.machines.find((m) => m.id === el.dataset.machine);
    el.disabled = true; out.hidden = false; out.className = 'test-out'; out.textContent = 'Sending ' + LABEL[id] + ' a one-line test on ' + (machine ? machine.name : el.dataset.machine) + '…';
    return api('POST', '/api/providers/' + id + '/test', { machine: el.dataset.machine }).then((r) => {
      if (machine && machine.catalog[id]) { machine.catalog[id].lastTest = r; if (r.ok) machine.catalog[id].lastSuccess = r; }
      if (modalKind !== 'sub' || subProvider !== id) return;
      subModal(id); const result = $('#testOut'); result.hidden = false; result.className = 'test-out ' + (r.ok ? 'ok' : 'bad');
      result.textContent = r.ok ? 'Works on ' + r.machine + '. ' + LABEL[id] + ' answered in ' + fmtDur(r.ms) + (r.model ? ' using ' + r.model : '') + '.' : 'Test failed on ' + (r.machine || (machine && machine.name) || 'this computer') + ': ' + (r.error || 'No answer');
    }, (err) => { if (out.isConnected) { out.className = 'test-out bad'; out.textContent = err.message; } }).finally(() => { el.disabled = false; });
  }
  if (act === 'thread-modal') return threadModal();
  if (act === 'connections-settings') return settingsModal('connections');
  if (act === 'project-connections') { if (id && id !== S.cur) selectThread(id); return openProjectConnections(); }
  if (act === 'continue-project') {
    if (id !== S.cur) return;
    return send('I have updated the project setup and checklist. Review what is ready and continue the work from the current saved state.', true);
  }
  if (act === 'retry-failed') {
    const steps = failedSteps(S.runs.get(id));
    if (!steps.length) return;
    el.disabled = true;
    return (async () => {
      let started = 0, lastError = null;
      for (const step of steps) {
        try { await api('POST', '/api/tasks/' + encodeURIComponent(step.id) + '/retry', {}); started++; } catch (err) { lastError = err; }
      }
      toast(started ? `Running ${started === 1 ? 'that step' : started + ' steps'} again` + (lastError ? `. ${steps.length - started} could not start: ${lastError.message}` : '') : `Could not run it again: ${lastError ? lastError.message : 'nothing to retry'}`);
      stickNext = true; draw('all');
    })().finally(() => { if (el.isConnected) el.disabled = false; });
  }
  if (act === 'retry-specific') { el.disabled = true; return guard(api('POST', '/api/tasks/' + encodeURIComponent(id) + '/retry', {}).then(() => openTask(id))).finally(() => { el.disabled = false; }); }
  if (act === 'close-modal') return closeModal();
  if (act === 'stab') { selectSettingsTab(id); el.focus?.(); captureModalDraft(); clearTransientMessage(); $('#sheet').scrollTop = 0; return; }
  if (act === 'settings-reset') return resetSettings(id);
  if (act === 'settings-review') return reviewLatestSettings();
  if (act === 'connection-add') return addConnection();
  if (act === 'connection-import') { const candidate = (S.connections.discovered || []).find((c) => c.id === id); if (candidate) return addConnection(candidate); return; }
  if (act === 'connections-refresh') {
    el.disabled = true;
    return refreshConnections().then(() => editorMessage('Connection status and available tools refreshed. Your unsaved settings are kept.'), (err) => editorMessage(err.message, true)).finally(() => { el.disabled = false; });
  }
  if (act === 'connection-check') return checkConnection(id);
  if (act === 'connection-remove') {
    captureModalDraft();
    if (settingsEdit.keyDraft?.connectionId === id) {
      if (settingsEdit.keyDraft.value && !confirm('Discard the unsaved service key and remove this connection from the draft?')) return;
      settingsEdit.keyDraft = null;
    }
    settingsEdit.draft.connections = (settingsEdit.draft.connections || []).filter((c) => c.id !== id);
    redrawSettings(); editorMessage('Connection removed from this draft. Save changes to apply. Projects that selected it will show it as unavailable; its login and saved key are kept.'); return;
  }
  if (act === 'connection-key') {
    captureModalDraft(); const row = (settingsEdit.draft.connections || []).find((c) => c.id === id);
    if (!row) return;
    if (connectionState(row).status === 'draft') { showConnectionFeedback(settingsEdit, row, 'Save changes before updating this connection’s service key.', 'info', true); $('#editSave')?.focus(); return; }
    if (settingsEdit.keyDraft?.value && settingsEdit.keyDraft.connectionId !== id) return editorMessage('Save or clear the key you are entering before choosing another connection.', true);
    const saved = (S.connections.connections || []).find((c) => c.id === id && same(connectionMetadata(c), connectionMetadata(row)));
    if (!saved?.fingerprint) return showConnectionFeedback(settingsEdit, row, 'Refresh connection status before updating its key.', 'bad');
    if (settingsEdit.keyDraft?.value && (settingsEdit.keyDraft.fingerprint !== saved.fingerprint || settingsEdit.keyDraft.signature !== JSON.stringify(connectionMetadata(row)))) return showConnectionFeedback(settingsEdit, row, 'The connection changed. Cancel key entry and review its service/account before re-entering the key.', 'bad');
    settingsEdit.keyDraft = { connectionId: id, name: row.keyRef, fingerprint: saved.fingerprint, signature: JSON.stringify(connectionMetadata(row)), value: settingsEdit.keyDraft?.value || '' };
    if (!settingsEdit.expanded.includes('connection-' + id)) settingsEdit.expanded.push('connection-' + id);
    redrawSettings(); $('#serviceKeyValue')?.focus(); return;
  }
  if (act === 'connection-key-save') return saveConnectionKey(id);
  if (act === 'connection-key-remove') return saveConnectionKey(id, true);
  if (act === 'connection-key-cancel') { captureModalDraft(); settingsEdit.keyDraft = null; redrawSettings(); return; }
  if (act === 'thread-review') return reviewLatestThreadSettings();
  if (act === 'thread-routing-reset') { for (const input of $$('#sheet [data-tk]')) input.value = ''; updateEditorStatus(); return; }
  if (act === 'profile-use-latest' || act === 'profile-keep-draft') {
    if (act === 'profile-use-latest') $('#sProfile').value = settingsEdit.latestProfile;
    settingsEdit.profileBase = settingsEdit.latestProfile; delete settingsEdit.latestProfile;
    $('#profileConflict').remove(); updateEditorStatus(); editorMessage('Profile choice recorded in this draft. Save changes to apply it.'); return;
  }
  if (act === 'copy') { const code = el.parentElement.querySelector('code'); return copyText(code.textContent).then((ok) => toast(ok ? 'Copied' : 'Select the text and copy it')); }
  if (act === 'new-link') {
    if (!confirm('Make a new link? Other devices will need it to get back in.')) return;
    return guard(api('POST', '/api/token').then((r) => { $('#shareUrl').textContent = r.url; $('#shareJoin').textContent = `~/.local/bin/switchboard join "${r.url}"`; toast('New link made'); }));
  }
  if (act === 'key-add') return saveServiceKey();
  if (act === 'key-del') return saveServiceKey(id);
  if (act === 'news') return whatsNew();

  if (act === 'restart-hub') return guard(api('GET', '/api/restart').then(restartModal));
  if (act === 'return-settings') return settingsModal('hub');
  if (act === 'confirm-restart') {
    el.disabled = true;
    return api('POST', '/api/restart', { confirm: true, impactRevision: el.dataset.revision }).then(() => { closeModal(); toast('Restarting the hub…'); }, (err) => {
      if (err.status === 423 && err.impact) return restartModal(err.impact);
      const note = $('#restartError'); if (note) { note.hidden = false; note.textContent = err.message; }
    }).finally(() => { el.disabled = false; });
  }
  if (act === 'need-del') return guard(api('POST', `/api/threads/${S.cur}/needs`, { id, remove: true }));
  if (act === 'sched-new') return S.cur ? scheduleModal() : toast('Open a project first');
  if (act === 'sched-edit') return scheduleModal(id);
  if (act === 'sched-toggle') return guard(api('PATCH', `/api/schedules/${id}`, { enabled: el.dataset.on === '1' }));
  if (act === 'sched-run') return guard(api('POST', `/api/schedules/${id}/run`).then(() => toast('Started')));
  if (act === 'sched-del') { if (confirm('Delete this schedule?')) guard(api('DELETE', `/api/schedules/${id}`)); }
});
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'rProv') { const model = $('#rModel'); if (model) { model.disabled = !el.value; model.innerHTML = leadModelOptions(el.value, '').replace('Provider default', 'Automatic model'); } return; }
  if (el.id === 'sendIntent') { captureComposer(true); return; }
  if (el.id === 'projectFilter') { S.projectFilter = el.value; return drawRail(); }
  if (el.id === 'sLead' || el.id === 'tLead') return changeLeadProvider(el.id[0]);
  if (el.id === 'sLeadModel' || el.id === 'tLeadModel') { syncLeadEfforts(el.id[0], true); updateEditorStatus(); return; }
  if (el.dataset.limit || el.id === 'sPhoneEnabled') { syncLimitInputs(); updateEditorStatus(); return; }
  if (el.dataset.connectionField === 'service') {
    captureModalDraft();
    const row = settingsEdit.draft.connections.find((c) => c.id === el.closest('[data-connection-row]').dataset.connectionRow);
    if (row.service === 'elevenlabs' && !row.name.trim()) row.name = 'ElevenLabs';
    redrawSettings(); return;
  }
  if (el.dataset.connectionField === 'kind') {
    captureModalDraft();
    const row = settingsEdit.draft.connections.find((c) => c.id === el.closest('[data-connection-row]').dataset.connectionRow);
    if (row.kind !== 'key') row.keyRef = '';
    else if (!row.keyRef) row.keyRef = 'SERVICE_' + row.id.replace(/[^a-z0-9]/gi, '_').slice(-36).toUpperCase() + '_KEY';
    if (row.kind !== 'cli') row.command = '';
    if (row.kind !== 'app') row.app = '';
    if (!['cli', 'plugin'].includes(row.kind)) row.provider = '';
    redrawSettings(); return;
  }
  if (el.dataset.projectConnection) {
    const wrap = $('[data-project-resource-wrap="' + el.dataset.projectConnection + '"]'); if (wrap) wrap.hidden = !el.checked;
  }
  if (el.closest('#sheet')) updateEditorStatus();
  if (el.dataset.connectionField) syncConnectionStatus();
  if (el.dataset.need) return guard(api('POST', `/api/threads/${S.cur}/needs`, { id: el.dataset.need, done: el.checked }));
  if (el.dataset.sched) {
    const id = el.dataset.sched, previous = S.schedules.get(id)?.enabled ?? !el.checked;
    el.disabled = true;
    return api('PATCH', `/api/schedules/${id}`, { enabled: el.checked }).then((schedule) => {
      S.schedules.set(id, schedule); el.checked = schedule.enabled; drawBoard();
    }, (err) => { el.checked = S.schedules.get(id)?.enabled ?? previous; toast(err.message); }).finally(() => { el.disabled = false; });
  }
  if (el.dataset.field && S.cur) {
    const tid = S.cur, key = el.dataset.field, value = el.value;
    const draft = S.projectEdits.get(tid) || {}; draft[key] = value; S.projectEdits.set(tid, draft);
    return guard(api('PATCH', `/api/threads/${tid}`, { [key]: value }).then((saved) => {
      if (S.projectEdits.get(tid)?.[key] === value) { delete draft[key]; if (!Object.keys(draft).length) S.projectEdits.delete(tid); }
      if (saved?.id) S.threads.set(tid, saved); toast('Saved'); draw('all');
    }).catch((err) => { toast('Not saved. Your text is kept here; edit the field and try again. ' + err.message); }));
  }
  if (el.id === 'scRepeat') return syncWhen();
  if (el.id === 'museOn') {
    const enabled = el.checked; el.disabled = true;
    return api('PUT', '/api/config', { muse: { enabled }, _revision: S.config._revision }).then(async (cfg) => {
      S.config = cfg;
      try { await api('POST', '/api/refresh'); toast(enabled ? 'Muse is on' : 'Muse is off'); }
      catch (err) { toast('Muse setting saved; recheck failed: ' + err.message); }
    }, (err) => { el.checked = !enabled; toast('Muse setting was not saved: ' + err.message); }).finally(() => { el.disabled = false; });
  }
  if (el.id === 'filePick') { addFiles(el.files); el.value = ''; }
});
document.addEventListener('input', (e) => { if (e.target.id === 'projectSearch') { S.projectQuery = e.target.value; drawRail(); return; } if (e.target.closest('#sheet')) { clearTransientMessage(); updateEditorStatus(); } if (e.target.dataset.connectionField) syncConnectionStatus(); });
document.addEventListener('focusout', () => setTimeout(() => { if (S.pane === 'project') drawBoard(); }, 0));
document.addEventListener('submit', (e) => {
  e.preventDefault();
  const kind = e.target.dataset.form;
  if (e.target.id === 'composer') return send($('#input').value);
  if (kind === 'token') {
    return fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: $('#tok').value.trim() }) })
      .then((r) => { if (!r.ok) throw new Error('That token was not accepted'); closeModal(); connect(); }).catch((err) => toast(err.message));
  }
  if (kind === 'handback') {
    return guard(api('POST', `/api/tasks/${e.target.dataset.id}/handoff`, { action: 'done', text: $('#hbText').value }).then(closeModal));
  }
  if (kind === 'need') {
    const v = $('#needNew').value.trim();
    if (!v) return;
    $('#needNew').value = ''; $('#needNew').blur();
    return guard(api('POST', `/api/threads/${S.cur}/needs`, { text: v }));
  }
  if (kind === 'thread') return saveThreadSettings();
  if (kind === 'schedule') {
    const body = { text: $('#scText').value, repeat: $('#scRepeat').value, at: $('#scAt').value || '08:00', dow: Number($('#scDow').value), hours: Number($('#scHours').value), date: $('#scDate').value, enabled: $('#scOn').checked };
    const sid = e.target.dataset.id;
    return guard((sid ? api('PATCH', `/api/schedules/${sid}`, body) : api('POST', '/api/schedules', { ...body, threadId: S.cur })).then(() => { closeModal(); showPane('project'); }));
  }
  if (kind === 'settings') return saveSettings();
});

$('#newThread').onclick = newProject;
$('#openSettings').onclick = () => settingsModal();
$('#openShare').onclick = shareModal;
if ($('#openResources')) $('#openResources').onclick = () => { setRailOpen(false, false); resourceModal(); };
if ($('#openActivity')) $('#openActivity').onclick = () => { setRailOpen(false, false); S.scope = 'all'; showPane('agents'); };
window.addEventListener('resize', syncDrawers);
document.addEventListener('toggle', (e) => { if (e.target.dataset?.run) { const key = 'run:' + e.target.dataset.run; if (e.target.open) S.open.add(key); else S.open.delete(key); } }, true);
$('#threadSettings').onclick = threadModal;
$('#refresh').onclick = (e) => { e.stopPropagation(); guard(api('POST', '/api/refresh').then(() => toast('Checked again'))); };
$('#toggleRail').onclick = () => setRailOpen(!$('#rail').classList.contains('open'));
$('#closeRail').onclick = () => setRailOpen(false);
$('#railBackdrop').onclick = () => setRailOpen(false);
$('#toggleBoard').onclick = () => setBoardOpen(!$('#board').classList.contains('open'));
$('#closeBoard').onclick = () => setBoardOpen(false);
$('#boardTabs').onclick = (e) => { const b = e.target.closest('button'); if (b) showPane(b.dataset.b); };
$('#attach').onclick = () => $('#filePick').click();
$('#quality').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (S.cur) guard(api('PATCH', `/api/threads/${S.cur}`, { quality: b.dataset.q })); else { S.draftQuality = b.dataset.q; drawChat(); }
};
$('#title').onchange = (e) => { if (S.cur && e.target.value.trim()) guard(api('PATCH', `/api/threads/${S.cur}`, { title: e.target.value })); e.target.blur(); };
const input = $('#input');
input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 220) + 'px'; captureComposer(true); });
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); } });
input.addEventListener('paste', (e) => { const f = [...(e.clipboardData || {}).files || []]; if (f.length) { e.preventDefault(); addFiles(f); } });
document.addEventListener('keydown', (e) => {
  if (containOverlayFocus(e) || containDrawerFocus(e)) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!activeOverlay()) newProject(); return; }
  // ⌘S saves the open settings form; ⌘, opens Settings, as in other computer apps.
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && (modalKind === 'settings' || modalKind === 'thread')) {
    e.preventDefault(); const save = $('#editSave'); if (save && !save.disabled) save.click(); return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); if (!activeOverlay()) settingsModal(); return; }
  if (e.target.closest && e.target.closest('.stabs[role="tablist"], #dTabs') && ['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) {
    const parent = e.target.closest('[role="tablist"]'), tabs = $$('[role="tab"]', parent), current = tabs.indexOf(e.target);
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault(); tabs[index]?.click(); return;
  }
  if (e.target.closest && e.target.closest('#boardTabs') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    const tabs = $$('#boardTabs button'), current = tabs.indexOf(e.target);
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault(); showPane(tabs[index].dataset.b); tabs[index].focus(); return;
  }
  if (e.key === 'Enter' && e.target.matches && e.target.matches('a[data-act="thread"]')) selectThread(e.target.dataset.id);
  if (e.key === 'Escape') {
    if (!$('#viewer').hidden) closeViewer();
    else if (!$('#modal').hidden) { if (modalKind !== 'token') closeModal(); }
    else if ($('#rail').classList.contains('open')) setRailOpen(false);
    else if (S.sel) closeDetail();
    else if ($('#board').classList.contains('open')) setBoardOpen(false);
  }
});
// Dropping files anywhere on the conversation attaches them.
let dragDepth = 0;
const hasFiles = (e) => [...((e.dataTransfer || {}).types || [])].includes('Files');
const chat = $('#chat');
chat.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('#drop').hidden = false; });
chat.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
chat.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop').hidden = true; });
chat.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; $('#drop').hidden = true; addFiles(e.dataTransfer.files); });

(async function boot() {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (token) {
    try { await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }); } catch {}
    history.replaceState(null, '', location.pathname);
  }
  draw('all');
  connect();
})();
