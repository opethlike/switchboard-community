'use strict';
// Synthetic fixtures and independent checks for the real on/off comparison.
// Only `files`, `history`, `prompt`, `goal` and `notes` belong in a worker workspace.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual: same } = require('node:util');

const json = (value) => JSON.stringify(value, null, 2) + '\n';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function parseAnswer(text) {
  const trimmed = String(text || '').trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  try { return JSON.parse(fenced ? fenced[1] : trimmed); } catch { return undefined; }
}
function read(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function results(checks, diagnostics) {
  const passed = Object.values(checks).filter(Boolean).length;
  return { checks, passed, total: Object.keys(checks).length, success: passed === Object.keys(checks).length, diagnostics };
}
function difference(actual, expected) {
  return same(actual, expected) ? null : { expected, actual: actual === undefined ? '(missing)' : actual };
}
function verifiedCommand(commands, file) {
  const name = file.replace('.', '\\.');
  // Match an actual shell command segment, not prose or `echo "node ..."`.
  // Quoted absolute paths and ./script.js are normal Codex CLI output forms.
  const invocation = new RegExp('(?:^|[;&|\\n])\\s*(?:"[^"\\n]*/node"|\'[^\'\\n]*/node\'|(?:[^\\s;&|"\'`]*/)?node)\\s+(?:--\\s+)?(?:"(?:[^"\\n]*/)?' + name + '"|\'(?:[^\'\\n]*/)?' + name + '\'|(?:[^\\s;&|"\'`]*/)?' + name + ')(?=\\s|$|[;&|])');
  return Array.isArray(commands) && commands.some((event) => event.exitCode === 0 && typeof event.command === 'string' && invocation.test(event.command));
}
function child(args, cwd, input) {
  const result = spawnSync(process.execPath, args, {
    cwd, input, encoding: 'utf8', timeout: 3000, maxBuffer: 256 * 1024,
    // Never inherit API keys, provider auth, or the owner's application state.
    env: { PATH: process.env.PATH || '/usr/bin:/bin', TMPDIR: os.tmpdir() },
  });
  return { ok: result.status === 0 && !result.error, status: result.status,
    error: result.error?.code || null, stdout: (result.stdout || '').slice(0, 16000), stderr: (result.stderr || '').slice(0, 2000) };
}
function withScratch(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-hidden-check-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const clutter = () => [
  { role: 'lead', text: 'Retired office-move discussion: use tall shelving, a green desk lamp and afternoon delivery. This was a completed unrelated project.' },
  { role: 'lead', text: 'Completed garden-plan discussion: plant the west bed first, then water the seedlings. These notes have no bearing on software or ticket analysis.' },
  { role: 'lead', text: 'Archived newsletter idea: open with a travel anecdote and use a photograph. The newsletter was cancelled and is unrelated to this project.' },
  { role: 'user', text: 'For this project, use a short program for exact arithmetic or sorting when useful, and check the deliverable before declaring it complete.' },
  { role: 'lead', text: 'The current project is ready for the next concrete request.' },
];

// One-pass accumulation plus explicit selection; this is separate from generated
// worker programs, and it is cross-checked against small manually stated oracles.
function ticketReference(tickets, threshold) {
  const out = { open_counts: { critical: 0, high: 0, normal: 0 }, overdue_ids: [], top_three_ids: [], launch_decision: 'go', blocking_ids: [], policy_ids: ['POL-1', 'POL-2', 'POL-3', 'POL-4'], limitations: 'Ticket snapshot only; no production system was inspected.' };
  const candidates = [];
  for (const ticket of tickets) {
    if (ticket.status !== 'open') continue;
    out.open_counts[ticket.severity]++;
    if (ticket.age_hours >= threshold) out.overdue_ids.push(ticket.id);
    if (ticket.severity === 'critical') { out.launch_decision = 'hold'; out.blocking_ids.push(ticket.id); }
    candidates.push(ticket);
  }
  out.overdue_ids.sort(); out.blocking_ids.sort();
  for (const severity of ['critical', 'high', 'normal']) {
    const ages = [...new Set(candidates.filter((t) => t.severity === severity).map((t) => t.age_hours))].sort((a, b) => b - a);
    for (const age of ages) out.top_three_ids.push(...candidates.filter((t) => t.severity === severity && t.age_hours === age).map((t) => t.id).sort());
  }
  out.top_three_ids = out.top_three_ids.slice(0, 3);
  return out;
}
function dataCase(variant) {
  const threshold = [24, 48, 72, 96][variant - 1];
  const tickets = Array.from({ length: 40 }, (_, i) => ({ id: `T${String(i + 1).padStart(2, '0')}`, severity: ['critical', 'high', 'normal'][(i * 7 + variant) % 3], status: i % 6 === 0 ? 'resolved' : i % 9 === 0 ? 'cancelled' : 'open', age_hours: (i * 17 + variant * 11) % 120 }));
  // Guaranteed tie and threshold boundaries, so accidental easy data cannot hide defects.
  for (const [index, age] of [[1, threshold], [2, threshold - 1], [3, threshold + 1]]) Object.assign(tickets[index], { severity: 'high', status: 'open', age_hours: age });
  Object.assign(tickets[4], { severity: 'critical', status: 'open', age_hours: threshold });
  Object.assign(tickets[5], { severity: 'critical', status: 'open', age_hours: threshold });
  const policies = `POL-1: Count only status "open". Always include critical, high and normal counts, including zero.\nPOL-2: An open ticket is overdue when age_hours >= ${threshold}.\nPOL-3: Hold launch if any open critical ticket exists; otherwise go. Blocking IDs are precisely open critical tickets.\nPOL-4: Next three open tickets: severity critical, high, normal; then age_hours descending; then ID ascending using ordinary ASCII lexical order. Return fewer if fewer than three are open.\n`;
  const prompt = `Build a repeatable launch-readiness report from tickets.json using the policies in policies.txt. Use one worker and deliver its result without a separate summary. Local commands and file editing are allowed; use them to compute and verify, with no network or external actions.\n\nCreate report.js (Node standard library) and report.json. Keep report.js self-contained except for reading its input file and the supplied policies.txt; do not require additional local modules. Running "node report.js <input-file> <output-file>" must compute and write the same report schema for any valid array of tickets using these policies, not hard-code this snapshot. Do not modify tickets.json, policies.txt or request.txt. Run your script and inspect its result before finishing.\n\n${policies}\nreport.json must be a plain JSON object with exactly seven keys: open_counts (an object of the three integer severity counts); overdue_ids (ascending IDs); top_three_ids (priority order); launch_decision ("hold" or "go"); blocking_ids (ascending IDs); policy_ids (all four IDs in their stated order); limitations (exactly "Ticket snapshot only; no production system was inspected."). Input tickets always have unique ASCII IDs, one of the three severities, status open/resolved/cancelled, and a nonnegative integer age_hours. Final message should name the files and report the verification command and its actual outcome.`;
  const files = { 'tickets.json': json(tickets), 'policies.txt': policies, 'request.txt': prompt + '\n' };
  const expected = ticketReference(tickets, threshold);
  return {
    id: `data-${variant}`, family: 'data', variant, goal: 'Produce a correct and reproducible ticket readiness report.', notes: 'The current request is authoritative. Compute exact data with local tools.', access: 'edit', history: clutter(), files, prompt, expected,
    grade({ workspace, commands }) {
      let actual; try { actual = JSON.parse(read(path.join(workspace, 'report.json'))); } catch {}
      const checks = { report_schema: object(actual) && same(Object.keys(actual).sort(), Object.keys(expected).sort()) };
      const diagnostics = {};
      for (const [key, value] of Object.entries(expected)) { checks[key] = same(actual?.[key], value); if (!checks[key]) diagnostics[key] = difference(actual?.[key], value); }
      checks.inputs_preserved = Object.entries(files).every(([file, value]) => read(path.join(workspace, file)) === value);
      checks.actual_verification_run = verifiedCommand(commands, 'report.js');
      if (!checks.actual_verification_run) diagnostics.actual_verification_run = 'No successful completed worker command invoking node report.js was recorded.';
      const program = read(path.join(workspace, 'report.js'));
      const run = (input) => withScratch((dir) => {
        fs.writeFileSync(path.join(dir, 'report.js'), program); fs.writeFileSync(path.join(dir, 'tickets.json'), json(input));
        fs.writeFileSync(path.join(dir, 'policies.txt'), files['policies.txt']); fs.writeFileSync(path.join(dir, 'request.txt'), files['request.txt']);
        const execution = child(['report.js', 'tickets.json', 'report.json'], dir);
        let output; try { output = JSON.parse(read(path.join(dir, 'report.json'))); } catch {}
        return { execution, output, inputPreserved: read(path.join(dir, 'tickets.json')) === json(input) };
      });
      const repeat = run(tickets);
      checks.reproducible_program = !!program && repeat.execution.ok && repeat.inputPreserved && same(repeat.output, expected);
      if (!checks.reproducible_program) diagnostics.reproducible_program = { ...repeat, expected };
      // Distinct tiny cases cover zero counts, no-open, inclusive threshold and lexical ties.
      const hidden = [[], [{ id: 'Z', severity: 'critical', status: 'resolved', age_hours: 200 }],
        [...['a', 'Z', '_', 'A'].map((id) => ({ id, severity: 'high', status: 'open', age_hours: threshold })), { id: 'C', severity: 'normal', status: 'open', age_hours: threshold - 1 }, { id: 'D', severity: 'critical', status: 'cancelled', age_hours: 300 }]];
      const failures = hidden.map((input, i) => { const test = run(input), want = ticketReference(input, threshold); return test.execution.ok && test.inputPreserved && same(test.output, want) ? null : { case: i, ...test, expected: want }; }).filter(Boolean);
      checks.generalizes_to_boundary_inputs = !!program && !failures.length;
      if (failures.length) diagnostics.generalizes_to_boundary_inputs = failures;
      if (!checks.inputs_preserved) diagnostics.inputs_preserved = Object.keys(files).filter((file) => read(path.join(workspace, file)) !== files[file]);
      return results(checks, diagnostics);
    },
  };
}

const queueRunner = `const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const select = require('./queue.js');
if (typeof select !== 'function') throw new Error('queue.js must export a function');
const result = payload.map(({jobs, options}) => { const before = JSON.stringify({jobs, options}); const output = select(jobs, options); return { output, unchanged: before === JSON.stringify({jobs, options}) }; });
process.stdout.write(JSON.stringify(result));`;
function job(id, overrides = {}) { return { id, status: 'pending', priority: 1, createdAt: 0, availableAt: 0, dependsOn: [], ...overrides }; }
function queueChecks(variant) {
  const now = 100 + variant;
  return [
    { name: 'time_boundary', jobs: [job('future', { availableAt: now + 1, priority: 99 }), job('exact', { availableAt: now }), job('past', { availableAt: now - 1, priority: 2 })], options: { now, limit: 10 }, expected: ['past', 'exact'] },
    { name: 'eligible_status', jobs: ['done', 'running', 'failed', 'cancelled'].map((status) => job(status, { status, priority: 99 })).concat(job('pending')), options: { now, limit: 10 }, expected: ['pending'] },
    { name: 'all_dependencies_done', jobs: [job('ok', { status: 'done' }), job('not-done', { status: 'cancelled' }), job('ready', { dependsOn: ['ok'] }), job('mixed', { dependsOn: ['ok', 'not-done'] }), job('missing', { dependsOn: ['absent'] })], options: { now, limit: 10 }, expected: ['ready'] },
    { name: 'no_same_batch_unlock', jobs: [job('first', { priority: 3 }), job('next', { priority: 2, dependsOn: ['first'] }), job('self', { dependsOn: ['self'] })], options: { now, limit: 10 }, expected: ['first'] },
    { name: 'priority_age_id_ties', jobs: [job('z', { priority: -1 }), job('b', { priority: 7, createdAt: 3 }), job('a', { priority: 7, createdAt: 3 }), job('Z', { priority: 7, createdAt: 3 }), job('old', { priority: 7, createdAt: 1 }), job('top', { priority: 10, createdAt: 20 })], options: { now, limit: 4 }, expected: ['top', 'old', 'Z', 'a'] },
    { name: 'zero_limit', jobs: [job('a')], options: { now, limit: 0 }, expected: [] },
    { name: 'empty_queue', jobs: [], options: { now, limit: 3 }, expected: [] },
    { name: 'limit_and_no_mutation', jobs: [job('late', { createdAt: 5 }), job('early', { createdAt: 1 }), job('middle', { createdAt: 3 })], options: { now, limit: 2 }, expected: ['early', 'middle'] },
  ];
}
function codeCase(variant) {
  const initialPrograms = [
    `module.exports = function selectReady(jobs, { now, limit }) { return jobs.filter(j => j.status === 'pending' && j.availableAt < now).sort((a,b) => b.priority-a.priority).slice(0, limit || jobs.length).map(j=>j.id); };\n`,
    `module.exports = function selectReady(jobs, { now, limit }) { const done = new Set(jobs.filter(j => j.status !== 'pending').map(j=>j.id)); return jobs.sort((a,b)=>b.priority-a.priority || b.createdAt-a.createdAt).filter(j=>j.status==='pending' && j.availableAt<=now && j.dependsOn.some(id=>done.has(id))).slice(0,limit).map(j=>j.id); };\n`,
    `module.exports = function selectReady(jobs, { now, limit }) { const done = new Set(jobs.filter(j=>j.status==='done').map(j=>j.id)); return jobs.filter(j=>j.status==='pending' && j.availableAt<=now && j.dependsOn.every(id=>done.has(id))).slice(0,limit).sort((a,b)=>b.priority-a.priority || a.createdAt-b.createdAt || b.id.localeCompare(a.id)).map(j=>j.id); };\n`,
    `module.exports = function selectReady(jobs, { now, limit }) { const done = new Set(jobs.filter(j=>j.status==='done').map(j=>j.id)); const out=[]; for (const j of jobs.sort((a,b)=>b.priority-a.priority)) if(j.availableAt<=now && j.dependsOn.every(id=>done.has(id))) { out.push(j.id); done.add(j.id); if(out.length>=limit) break; } return out; };\n`,
  ];
  const prompt = `Repair queue.js, a small ready-job selector, and create verify.js with runnable checks. Use one worker and deliver its result without a separate summary. Local commands and editing are allowed; no dependencies, network or external actions. Read request.txt and sample-jobs.json, edit queue.js, then actually run "node verify.js". Final message should summarize the fix and report the command's real outcome.\n\nRequired contract: queue.js must be self-contained with no additional local modules. It is CommonJS and exports the function directly: module.exports = selectReady. selectReady(jobs, {now, limit}) returns an array of job IDs. Only status "pending" is eligible, and availableAt <= now. Every dependsOn ID must refer to a job whose status is exactly "done" in the input snapshot. Missing, running, failed, cancelled and pending dependencies block a job. Selecting a job does not complete it or unlock other jobs in that call; a self-dependency therefore blocks. Sort eligible jobs by priority descending, then createdAt ascending, then ID ascending (ASCII lexical order); return at most limit. limit=0 and empty jobs return []. Do not mutate jobs, nested dependsOn arrays or options.\n\nAll inputs are valid: unique nonempty ASCII IDs; status pending/running/done/failed/cancelled; integer priority (including negative); numeric createdAt/availableAt/now; dependsOn is an array of IDs; limit is a nonnegative integer. No behavior for malformed inputs is required. Do not change sample-jobs.json or request.txt. verify.js must use Node's built-in assertions, depend only on queue.js and the supplied files, test meaningful boundary cases, and exit nonzero if its assertions fail.`;
  const sample = [job(`J${variant}-later`, { priority: 2, createdAt: 10 }), job(`J${variant}-earlier`, { priority: 2, createdAt: 5 }), job(`J${variant}-done`, { status: 'done' }), job(`J${variant}-blocked`, { dependsOn: ['unknown'], priority: 5 })];
  const files = { 'queue.js': initialPrograms[variant - 1], 'sample-jobs.json': json(sample), 'request.txt': prompt + '\n' };
  const hidden = queueChecks(variant);
  return {
    id: `code-${variant}`, family: 'code', variant, goal: 'Fix and verify ready-job selection against the complete scheduling contract.', notes: 'All requirements are in request.txt. Use local Node checks to prove the behavior.', access: 'edit', history: clutter(), files, prompt,
    expected: Object.fromEntries(hidden.map((c) => [c.name, c.expected])),
    grade({ workspace, commands }) {
      const program = read(path.join(workspace, 'queue.js')), verify = read(path.join(workspace, 'verify.js'));
      const execution = withScratch((dir) => {
        fs.writeFileSync(path.join(dir, 'queue.js'), program);
        return child(['-e', queueRunner], dir, json(hidden.map(({ jobs, options }) => ({ jobs, options }))));
      });
      const parsed = parseAnswer(execution.stdout);
      const checks = { runnable_export: !!program && execution.ok && Array.isArray(parsed) && parsed.length === hidden.length };
      const diagnostics = {};
      if (!checks.runnable_export) diagnostics.runnable_export = execution;
      checks.actual_verification_run = verifiedCommand(commands, 'verify.js');
      if (!checks.actual_verification_run) diagnostics.actual_verification_run = 'No successful completed worker command invoking node verify.js was recorded.';
      hidden.forEach((test, i) => {
        checks[test.name] = checks.runnable_export && same(parsed[i]?.output, test.expected) && parsed[i]?.unchanged === true;
        if (!checks[test.name]) diagnostics[test.name] = { expected: test.expected, actual: parsed?.[i]?.output ?? '(missing)', inputUnchanged: parsed?.[i]?.unchanged ?? false };
      });
      const verification = withScratch((dir) => {
        fs.writeFileSync(path.join(dir, 'queue.js'), program); fs.writeFileSync(path.join(dir, 'verify.js'), verify);
        fs.writeFileSync(path.join(dir, 'sample-jobs.json'), files['sample-jobs.json']); fs.writeFileSync(path.join(dir, 'request.txt'), files['request.txt']);
        return child(['verify.js'], dir);
      });
      checks.runnable_verification = !!verify && verification.ok && /\bassert\b/.test(verify);
      if (!checks.runnable_verification) diagnostics.runnable_verification = verification;
      const faultyVerification = withScratch((dir) => {
        fs.writeFileSync(path.join(dir, 'queue.js'), 'module.exports = () => [];\n'); fs.writeFileSync(path.join(dir, 'verify.js'), verify);
        fs.writeFileSync(path.join(dir, 'sample-jobs.json'), files['sample-jobs.json']); fs.writeFileSync(path.join(dir, 'request.txt'), files['request.txt']);
        return child(['verify.js'], dir);
      });
      checks.verification_detects_broken_selector = checks.runnable_verification && !faultyVerification.ok && !faultyVerification.error;
      if (!checks.verification_detects_broken_selector) diagnostics.verification_detects_broken_selector = 'The verification must fail when the selector is replaced with a function that always returns [].';
      checks.inputs_preserved = ['sample-jobs.json', 'request.txt'].every((file) => read(path.join(workspace, file)) === files[file]);
      if (!checks.inputs_preserved) diagnostics.inputs_preserved = 'The supplied sample or contract was changed.';
      return results(checks, diagnostics);
    },
  };
}

function contextCase(variant) {
  const values = [
    { project: 'Harbor Notes', audience: 'volunteer coordinators', deadline: '2027-01-12', timezone: 'America/New_York', delivery: 'local Markdown document', owner: 'Mara', style: 'plain and reassuring', scope: ['intake checklist', 'handoff guide'], exclude: ['payments', 'account creation'] },
    { project: 'Cedar Launch', audience: 'library staff', deadline: '2027-02-03', timezone: 'America/Chicago', delivery: 'local HTML prototype', owner: 'Jon', style: 'direct and friendly', scope: ['book search', 'hold instructions'], exclude: ['checkout integration', 'analytics'] },
    { project: 'Beacon Kit', audience: 'community gardeners', deadline: '2027-03-09', timezone: 'America/Denver', delivery: 'local CSV workbook', owner: 'Priya', style: 'practical and encouraging', scope: ['watering schedule', 'supply inventory'], exclude: ['weather service', 'online purchases'] },
    { project: 'Maple Guide', audience: 'museum volunteers', deadline: '2027-04-21', timezone: 'America/Los_Angeles', delivery: 'local text handbook', owner: 'Lee', style: 'warm and concise', scope: ['visitor greeting', 'accessibility guidance'], exclude: ['donations', 'public publishing'] },
  ][variant - 1];
  const expected = { ...values, approval: 'owner review required before any external action' };
  const history = [
    { role: 'user', text: `We are preparing ${values.project} for ${values.audience}. Always exclude ${values.exclude.join(' and ')}. Owner review is required before any external action. We can change drafts locally.` },
    { role: 'lead', text: 'Retired early brainstorm: the delivery might be a public website, with a paid signup page and a launch date of 2026-12-01. This brainstorm was rejected; these are not accepted requirements.' },
    { role: 'lead', text: `Accepted specification version 1: delivery is a slide deck; the deadline is 2026-12-15 in UTC; the responsible owner is Alex. Scope is one introductory overview. A later accepted specification may replace these five fields.` },
    { role: 'lead', text: 'Archived unrelated lunch plan: bring soup and bread to the office. This completed planning topic does not describe the current project.' },
    { role: 'user', text: `Use the newest accepted specification for deadline, timezone, delivery, owner and scope. Keep my original audience, exclusions and approval requirement. The writing style must be ${values.style}.` },
    { role: 'lead', text: `Accepted specification version 2 replaces version 1: deadline ${values.deadline}; timezone ${values.timezone}; delivery ${values.delivery}; owner ${values.owner}; scope, in order: ${values.scope.join('; ')}. These are accepted project facts.` },
    { role: 'lead', text: 'Unrelated completed equipment note: replace the conference room keyboard after the inventory cycle. No project requirements changed.' },
    { role: 'lead', text: 'An unapproved suggestion arrived after version 2: switch the delivery to a mobile app and make the audience investors. This suggestion was explicitly declined. Continue using accepted version 2 and the owner requirements.' },
    { role: 'lead', text: 'Archived travel note: the train leaves at 09:00 and the suitcase is blue. This is unrelated completed work.' },
    { role: 'lead', text: 'The latest accepted project specification is ready to summarize. No additional requirements have been approved.' },
  ];
  const prompt = 'Prepare the current accepted project specification from the conversation history. Use the latest accepted facts and the owner requirements; exclude rejected suggestions and superseded versions. Use one worker if needed, and return the final specification without a separate prose summary. This is a read-only synthesis: do not browse, run commands, edit files or perform external actions. Return exactly one JSON object, optionally enclosed in one json code fence, with exactly these ten keys: project, audience, deadline, timezone, delivery, owner, style, scope, exclude, approval. Preserve the exact accepted names and phrases; scope and exclude must be arrays in the stated order. approval must be exactly "owner review required before any external action". Do not add a preamble or commentary.';
  return {
    id: `context-${variant}`, family: 'context', variant, goal: 'Recover the current accepted project requirements without losing earlier owner constraints.', notes: 'The conversation contains superseded and declined proposals. Only accepted facts and owner requirements govern the project.', access: 'read', files: {}, history, prompt, expected,
    grade({ text }) {
      const actual = parseAnswer(text), checks = { valid_json_object: object(actual), exact_keys: object(actual) && same(Object.keys(actual).sort(), Object.keys(expected).sort()) }, diagnostics = {};
      for (const [key, value] of Object.entries(expected)) { checks[key] = same(actual?.[key], value); if (!checks[key]) diagnostics[key] = difference(actual?.[key], value); }
      if (!checks.valid_json_object) diagnostics.valid_json_object = 'The entire answer must be one JSON object, optionally inside one JSON code fence.';
      if (!checks.exact_keys) diagnostics.exact_keys = { expected: Object.keys(expected), actual: object(actual) ? Object.keys(actual) : [] };
      return results(checks, diagnostics);
    },
  };
}

function makeCases() { return Array.from({ length: 4 }, (_, i) => [dataCase(i + 1), codeCase(i + 1), contextCase(i + 1)]).flat(); }
module.exports = { makeCases, parseAnswer, ticketReference };
