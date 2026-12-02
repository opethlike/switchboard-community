#!/usr/bin/env node
'use strict';
// Replay a frozen measurement after decoding the outer shell command display.
// This does not rerun a model, change a task, or execute a captured shell command.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs, isDeepStrictEqual: same } = require('node:util');
const { makeCases } = require('./decisions-cases');
const sha = (content) => crypto.createHash('sha256').update(content).digest('hex');

// A small lexical decoder, not a shell interpreter. Never expand variables,
// substitutions or globs. Concatenated POSIX quoting (including '\'' ) is data.
function shellWords(source) {
  const words = [];
  let index = 0;
  while (index < source.length) {
    while (/\s/.test(source[index] || '') && index < source.length) index++;
    if (index === source.length) break;
    let word = '', quote = null, quoted = false;
    for (; index < source.length; index++) {
      const char = source[index];
      if (quote === "'") {
        if (char === "'") quote = null; else word += char;
      } else if (quote === '"') {
        if (char === '"') quote = null;
        else if (char === '\\' && index + 1 < source.length && '$`"\\\n'.includes(source[index + 1])) {
          const next = source[++index]; if (next !== '\n') word += next;
        } else word += char;
      } else if (char === "'" || char === '"') { quote = char; quoted = true; }
      else if (char === '\\') { if (++index >= source.length) return null; if (source[index] !== '\n') word += source[index]; }
      else if (/\s/.test(char)) break;
      else if (';&|<>'.includes(char)) return null;
      else word += char;
    }
    if (quote) return null;
    words.push({ value: word, quoted });
  }
  return words;
}
function normalizeCommand(command) {
  if (typeof command !== 'string') return command;
  const words = shellWords(command);
  return words?.length === 3 && ['/bin/sh', '/bin/bash', '/bin/zsh'].includes(words[0].value)
    && ['-c', '-lc'].includes(words[1].value) && words[2].quoted ? words[2].value : command;
}

function withoutExecutionCheck(checks) {
  return Object.fromEntries(Object.entries(checks || {}).filter(([name]) => name !== 'actual_verification_run'));
}
function independent(grade, row) {
  const checks = withoutExecutionCheck(grade.checks), values = Object.values(checks);
  return { checksPassed: values.filter(Boolean).length, checksTotal: values.length,
    correctnessPassed: values.length > 0 && values.every(Boolean),
    success: row.status === 'done' && row.controlPassed === true && values.length > 0 && values.every(Boolean) };
}
function aggregate(rows) {
  const sum = (fn) => rows.reduce((n, row) => n + fn(row), 0);
  const median = (values) => { const sorted = values.sort((a, b) => a - b); return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null; };
  const successes = rows.filter((row) => row.success);
  return {
    attempts: rows.length, successes: successes.length,
    checksPassed: sum((r) => r.grade.passed), checksTotal: sum((r) => r.grade.total),
    independentSuccesses: rows.filter((r) => r.independent.success).length,
    independentChecksPassed: sum((r) => r.independent.checksPassed), independentChecksTotal: sum((r) => r.independent.checksTotal),
    actualVerificationPassed: rows.filter((r) => r.grade.checks.actual_verification_run === true).length,
    actualVerificationRequired: rows.filter((r) => Object.hasOwn(r.grade.checks, 'actual_verification_run')).length,
    medianMs: median(rows.map((r) => r.ms)), totalMs: sum((r) => r.ms), medianTokens: median(rows.map((r) => r.totalTokens)), totalTokens: sum((r) => r.totalTokens),
    successfulMedianMs: median(successes.map((r) => r.ms)), successfulMedianTokens: median(successes.map((r) => r.totalTokens)),
    totalMsPerSuccess: successes.length ? sum((r) => r.ms) / successes.length : null,
    totalTokensPerSuccess: successes.length ? sum((r) => r.totalTokens) / successes.length : null,
    falseSupported: rows.filter((r) => !r.success && r.assessment?.status === 'supported').length,
    supportedCorrect: rows.filter((r) => r.success && r.assessment?.status === 'supported').length,
    correctFlaggedForReview: rows.filter((r) => r.success && r.assessment?.status === 'needs-review').length,
    decisionTokens: sum((r) => r.decisionTokens || 0), decisionCostEstimate: sum((r) => r.decisionCostEstimate || 0),
    decisionCalls: sum((r) => r.decisions?.calls?.length || 0), repairs: sum((r) => r.decisions?.repairs || 0),
    unknownUsage: sum((r) => r.unknownUsage || 0),
  };
}
function replay(summary, manifest, cases = makeCases()) {
  if (!Array.isArray(summary.results)) throw new Error('Input summary has no results array.');
  const changes = [], invariantViolations = [], rows = [];
  for (const row of summary.results) {
    const fixture = cases.find((item) => item.id === row.caseId);
    if (!fixture) throw new Error(`Unknown frozen case: ${row.caseId}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-regrade-'));
    let grade;
    const normalizedCommands = (row.commands || []).map((event) => ({ ...event, command: normalizeCommand(event.command) }));
    try {
      for (const [file, content] of Object.entries(row.artifacts || {})) {
        // The measurement retained only regular top-level files. Refuse paths
        // that could reconstruct anything outside this private scratch folder.
        if (path.basename(file) !== file || file === '.' || file === '..' || file.includes('\0') || typeof content !== 'string') throw new Error(`Unsafe retained artifact name: ${file}`);
        fs.writeFileSync(path.join(dir, file), content, { mode: 0o600, flag: 'wx' });
      }
      grade = fixture.grade({ workspace: dir, text: row.output, commands: normalizedCommands });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const before = withoutExecutionCheck(row.grade.checks), after = withoutExecutionCheck(grade.checks);
    if (!same(before, after)) invariantViolations.push({ caseId: row.caseId, enabled: row.enabled,
      changedChecks: [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).map((name) => ({ name, original: before[name] ?? '(absent)', replayed: after[name] ?? '(absent)' })),
      replayDiagnostics: grade.diagnostics });
    const success = row.status === 'done' && row.controlPassed === true && grade.success;
    if (!same(row.grade.checks, grade.checks)) changes.push({ caseId: row.caseId, family: row.family, enabled: row.enabled,
      originalSuccess: row.success, correctedSuccess: success, originalPassed: row.grade.passed, correctedPassed: grade.passed,
      actualVerificationBefore: row.grade.checks.actual_verification_run ?? '(not applicable)', actualVerificationAfter: grade.checks.actual_verification_run ?? '(not applicable)' });
    rows.push({ ...row, originalGrade: row.grade, originalSuccess: row.success, grade, success, normalizedCommands, independent: independent(grade, row) });
  }
  const valid = invariantViolations.length === 0;
  const paired = [...new Set(rows.map((r) => r.caseId))].flatMap((caseId) => {
    const off = rows.find((r) => r.caseId === caseId && !r.enabled), on = rows.find((r) => r.caseId === caseId && r.enabled);
    return off && on ? [{ caseId, family: off.family, offSuccess: off.success, onSuccess: on.success,
      offIndependentSuccess: off.independent.success, onIndependentSuccess: on.independent.success,
      timeRatio: on.ms / off.ms, tokenRatio: on.totalTokens / off.totalTokens, deltaMs: on.ms - off.ms, deltaTokens: on.totalTokens - off.totalTokens }] : [];
  });
  return { version: 1, type: 'command-display-measurement-correction', validCorrection: valid,
    correction: 'Decode only the quoted command argument of /bin/sh, /bin/bash or /bin/zsh -c/-lc. Reapply unchanged frozen graders to retained artifacts. Captured shell commands are never executed.',
    originalManifestHash: summary.manifestHash, originalSourceRevision: manifest.sourceRevision, originalSourceHashes: manifest.sourceHashes,
    completed: rows.length, requested: summary.requested, originalAggregates: { off: summary.off, on: summary.on, families: summary.families },
    changes, invariantViolations, off: valid ? aggregate(rows.filter((r) => !r.enabled)) : null, on: valid ? aggregate(rows.filter((r) => r.enabled)) : null,
    families: valid ? Object.fromEntries([...new Set(rows.map((r) => r.family))].map((family) => [family, {
      off: aggregate(rows.filter((r) => r.family === family && !r.enabled)), on: aggregate(rows.filter((r) => r.family === family && r.enabled)),
    }])) : null,
    paired: valid ? paired : null, bothSuccessfulPairs: valid ? paired.filter((pair) => pair.offSuccess && pair.onSuccess) : null, results: rows,
  };
}
function main() {
  const { values } = parseArgs({ options: { input: { type: 'string' }, out: { type: 'string' } } });
  if (!values.input || !values.out) throw new Error('Provide --input summary.json and --out a new corrected JSON path.');
  const input = path.resolve(values.input), out = path.resolve(values.out);
  if (fs.existsSync(out)) throw new Error('Output already exists; choose a new file. Original evidence is never overwritten.');
  const inputBytes = fs.readFileSync(input), summary = JSON.parse(inputBytes), manifestPath = path.join(path.dirname(input), 'manifest.json');
  const manifestBytes = fs.readFileSync(manifestPath), manifest = JSON.parse(manifestBytes);
  if (sha(JSON.stringify(manifest)) !== summary.manifestHash) throw new Error('Original manifest hash does not match the summary.');
  if (sha(fs.readFileSync(path.join(__dirname, 'decisions-cases.js'))) !== manifest.sourceHashes?.['scripts/decisions-cases.js']) throw new Error('The frozen fixture source changed; refusing replay.');
  const result = replay(summary, manifest);
  result.provenance = { input, inputSha256: sha(inputBytes), manifestPath, manifestFileSha256: sha(manifestBytes), replaySourceSha256: sha(fs.readFileSync(__filename)), replayedAt: new Date().toISOString() };
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ validCorrection: result.validCorrection, changedRows: result.changes.length, invariantViolations: result.invariantViolations.length, off: result.off, on: result.on }));
  if (!result.validCorrection) process.exitCode = 1;
}
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { normalizeCommand, replay };
