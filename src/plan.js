'use strict';
// Reading what the lead agent and the workers hand back.
//
// The lead is asked for one bare JSON object. Models sometimes wrap it in prose,
// write it twice with second thoughts in between, or slip in a stray character.
// This is forgiving about all of that, and never passes raw JSON on to the user.
const { resolve } = require('./handoff');
const { validateCatalog } = require('./connections');

const KINDS = ['plan', 'code', 'review', 'research', 'writing', 'analysis', 'data', 'creative', 'quick'];
const NEEDS = ['none', 'files', 'shell', 'system'];
const USE = { claude: 'claude', anthropic: 'claude', chatgpt: 'codex', codex: 'codex', openai: 'codex', gpt: 'codex', grok: 'grok', xai: 'grok', gemini: 'gemini', google: 'gemini', antigravity: 'gemini', muse: 'muse', meta: 'muse' };
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const criteria = (v) => Array.isArray(v) ? v.map((s) => str(s, 500)).filter(Boolean).slice(0, 8) : [];

// Every top-level {...} in the text, found by matching brackets outside strings.
// An object cut off mid-way is closed so that as much as possible survives.
function objectsIn(raw) {
  const out = [];
  let stack = [], start = -1, inStr = false, esc = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (!stack.length) { if (c === '{') { start = i; stack = ['}']; } continue; }
    if (c === '"') inStr = true;
    else if (c === '{') stack.push('}');
    else if (c === '[') stack.push(']');
    else if (c === '}' || c === ']') {
      if (stack[stack.length - 1] === c) stack.pop();
      if (!stack.length) { out.push(raw.slice(start, i + 1)); start = -1; }
    }
  }
  if (stack.length && start >= 0) out.push(raw.slice(start) + (inStr ? '"' : '') + stack.reverse().join(''));
  return out;
}

// Fix the slips that make otherwise good JSON unreadable: raw line breaks inside
// strings, full-width punctuation between values, and trailing commas.
function repair(s) {
  let out = '', inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { esc = false; out += c; }
      else if (c === '\\') { esc = true; out += c; }
      else if (c === '"') { inStr = false; out += c; }
      else if (c === '\n') out += '\\n';
      else if (c === '\t') out += '\\t';
      else if (c < ' ') out += c === '\r' ? '' : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
      else out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; }
    else if (c === '，' || c === '、') out += ',';
    else if (c === '：') out += ':';
    else if (c === '}' || c === ']') out = out.replace(/,\s*$/, '') + c;
    else out += c;
  }
  return out;
}
function tryParse(s) {
  try { return JSON.parse(s); } catch {}
  try { return JSON.parse(repair(s)); } catch {}
  return null;
}
const planLike = (o) => o && typeof o === 'object' && !Array.isArray(o) && (typeof o.reply === 'string' || Array.isArray(o.tasks));

function extract(raw) {
  const found = objectsIn(raw).map(tryParse).filter(planLike);
  if (found.length) return found[found.length - 1];        // the last one is the one it settled on
  // Still JSON-shaped but beyond repair: rescue the reply rather than show code.
  if (/^\s*(```\w*\s*)?\{/.test(raw) && /"reply"\s*:/.test(raw)) {
    const m = /"reply"\s*:\s*"((?:[^"\\]|\\[\s\S])*)"/.exec(raw);
    if (m) { try { return { reply: JSON.parse(`"${m[1].replace(/\n/g, '\\n').replace(/\r/g, '')}"`), tasks: [], salvaged: true }; } catch {} }
  }
  return null;
}

function parseSchedule(s) {
  if (!s || typeof s !== 'object' || typeof s.prompt !== 'string' || !s.prompt.trim()) return null;
  const every = { day: 'day', daily: 'day', weekday: 'weekday', weekdays: 'weekday', week: 'week', weekly: 'week', hours: 'hours', hour: 'hours', hourly: 'hours', once: 'once' }[String(s.every || 'day').toLowerCase()] || 'day';
  const at = /^(\d{1,2}):(\d\d)$/.exec(String(s.at || ''));
  const hh = at ? Math.min(23, Number(at[1])) : 9;
  const mm = at ? Math.min(59, Number(at[2])) : 0;
  return {
    text: s.prompt.trim().slice(0, 4000), repeat: every, at: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    hours: Math.max(1, Math.min(168, Math.round(Number(s.hours)) || 6)), dow: Math.max(0, Math.min(6, Math.round(Number(s.day ?? s.dow)) || 1)),
    date: /^\d{4}-\d\d-\d\d$/.test(String(s.date || '')) ? s.date : '',
  };
}

function parsePlan(text) {
  const raw = String(text || '');
  const obj = extract(raw);
  const empty = { title: '', reply: '', tasks: [], successCriteria: [], synthesize: false, inFlight: 'keep', options: [], next: '', goal: '', notes: '', needsUser: undefined, remember: '', schedule: null, connectionRequests: [], connectionRequestsInvalid: false, salvaged: false };
  if (!obj) {
    const invalid = /^\s*(```\w*\s*)?[{[]/.test(raw) || /["“](?:reply|tasks|in_flight|synthesize)["”]\s*[:：]/.test(raw);
    const invalidReason = invalid ? (objectsIn(raw).some((s) => tryParse(s) !== null) ? 'schema' : 'json') : undefined;
    return { ...empty, reply: invalid ? '' : raw.trim(), invalid, invalidReason };
  }
  const connectionRequests = [];
  let connectionRequestsInvalid = false;
  if (obj.connection_requests !== undefined) {
    if (!Array.isArray(obj.connection_requests) || obj.connection_requests.length > 8) connectionRequestsInvalid = true;
    else for (const [i, raw] of obj.connection_requests.entries()) {
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ['id', 'enabled'].some((key) => Object.hasOwn(raw, key))) throw new Error('Not request metadata');
        connectionRequests.push(validateCatalog([{ ...raw, id: `request-${i}`, enabled: false }])[0]);
      } catch { connectionRequestsInvalid = true; }
    }
  }
  const seen = new Set();
  const tasks = [];
  for (const [i, t] of (Array.isArray(obj.tasks) ? obj.tasks : []).slice(0, 8).entries()) {
    if (!t || typeof t.prompt !== 'string' || !t.prompt.trim()) continue;
    let tid = String(t.id || `t${i + 1}`);
    if (seen.has(tid)) tid = `${tid}_${i}`;
    seen.add(tid);
    // "use" names either a subscription (for an app connected to it) or an app
    // the user runs themselves, which turns the task into a hand-off.
    const app = resolve(t.use);
    const needs = app ? 'none' : NEEDS.includes(t.needs) ? t.needs : t.needs_files ? 'files' : 'none';
    tasks.push({
      id: tid, title: String(t.title || `Task ${i + 1}`), prompt: t.prompt,
      kind: KINDS.includes(t.kind) && t.kind !== 'plan' ? t.kind : 'analysis',
      difficulty: Math.max(1, Math.min(5, Math.round(Number(t.difficulty)) || 3)),
      dependsOn: (Array.isArray(t.depends_on) ? t.depends_on : []).map(String),
      connections: t.connections === undefined ? [] : Array.isArray(t.connections) && t.connections.length <= 100 && t.connections.every((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) ? [...new Set(t.connections)] : ['!invalid-connection-list'],
      needs, needsFiles: needs !== 'none', app,
      use: app ? '' : USE[String(t.use || '').toLowerCase().trim()] || '',
      continues: app ? '' : str(t.continue ?? t.continues, 16).toLowerCase(),
      criteria: criteria(t.done_when),
    });
  }
  for (const t of tasks) t.dependsOn = t.dependsOn.filter((d) => seen.has(d) && d !== t.id);
  const list = (v, n, max) => (Array.isArray(v) ? v.map((x) => str(typeof x === 'string' ? x : x && (x.text || x.label), max)).filter(Boolean).slice(0, n) : []);
  return {
    title: str(obj.title, 80), reply: typeof obj.reply === 'string' ? obj.reply : '', tasks, successCriteria: criteria(obj.success_criteria), synthesize: !!obj.synthesize,
    inFlight: ['keep', 'stop', 'after'].includes(obj.in_flight) ? obj.in_flight : 'keep',
    options: list(obj.options, 4, 90), next: str(obj.next, 220), goal: str(obj.goal, 320), notes: str(obj.notes, 1800),
    needsUser: Array.isArray(obj.needs_user) ? list(obj.needs_user, 8, 280) : undefined,
    connectionRequests, connectionRequestsInvalid,
    remember: str(obj.remember, 300), schedule: parseSchedule(obj.schedule), salvaged: !!obj.salvaged,
  };
}

// Workers may end with "Next step: ..." and flag "Needs you: ..." lines. Lift
// those out so the dashboard can turn them into a button and a checklist.
const LABELLED = (label) => new RegExp(`^\\s*(?:[-*>]\\s*)?(?:\\*\\*|__)?${label}(?:\\*\\*|__)?\\s*[:：-]\\s*(?:\\*\\*|__)?\\s*(.+?)\\s*$`, 'i');
function liftNotes(text) {
  const lines = String(text || '').replace(/\s+$/, '').split('\n');
  const needs = [];
  let next = '';
  const reNext = LABELLED('next step');
  const reNeed = LABELLED('needs you');
  // The next step only counts when it closes the message.
  for (let i = lines.length - 1, seenText = 0; i >= 0 && seenText < 3; i--) {
    if (!lines[i].trim()) continue;
    const m = reNext.exec(lines[i]);
    if (m) { next = m[1].replace(/[*_`]+$/g, '').trim().slice(0, 220); lines.splice(i, 1); break; }
    seenText++;
  }
  for (const l of lines) {
    const m = reNeed.exec(l);
    if (!m || needs.length >= 5) continue;
    const need = m[1].replace(/[*_]+$/g, '').trim();
    const plain = need.replace(/[*_`]/g, '').trim();
    // Only standalone no-action replies are empty; longer requests stay intact.
    if (plain && !/^(?:none|nothing|n\/a|no\s+action\s+(?:needed|required))[.!]*$/i.test(plain)) needs.push(need.slice(0, 280));
  }
  return { text: lines.join('\n').replace(/\s+$/, ''), next, needs };
}

module.exports = { parsePlan, liftNotes, objectsIn, repair, KINDS, NEEDS };
