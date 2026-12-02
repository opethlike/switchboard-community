'use strict';
/* Pure, shared presentation rules. Runtime records are the source of truth;
   a completed agent response is never evidence that a user's goal was verified. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Workspace = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ACTIVE = new Set(['planning', 'waiting', 'working', 'synthesizing', 'queued']);
  const TERMINAL = new Set(['done', 'failed', 'cancelled', 'skipped']);
  const list = (value) => Array.isArray(value) ? value.filter(Boolean) : [];
  const timestamp = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  const latestTime = (record) => Math.max(...['updatedAt', 'endedAt', 'startedAt', 'createdAt', 'lastActivityAt'].map((key) => timestamp(record && record[key])));
  const runOrder = (a, b) => timestamp(b.createdAt) - timestamp(a.createdAt) || latestTime(b) - latestTime(a) || String(b.id || '').localeCompare(String(a.id || ''));
  const connectionFailure = (task) => /connection|plugin|sign.in|account|credential|setup|api key/i.test(String(task && task.error || ''));
  const isActive = (run) => !!run && !run.cancelled && !run.replaced && ACTIVE.has(run.status);
  function tasksFor(run, tasks) {
    if (!run) return [];
    const ids = new Set(list(run.taskIds));
    // A listed ID cannot accidentally expose a task from another project/run.
    return list(tasks).filter((task) => (!task.runId || task.runId === run.id)
      && (!task.threadId || !run.threadId || task.threadId === run.threadId)
      && (ids.size ? ids.has(task.id) : !!run.id && task.runId === run.id));
  }
  function approvalState(run, approval) {
    const a = approval || run && run.approval;
    if (!a) return { actionable: false, label: 'No approval requested' };
    if (a.expired) return { actionable: false, label: 'Approval expired' };
    if (a.choice) return { actionable: false, label: a.choice === 'allow' ? 'Access allowed' : a.choice === 'limited' ? 'Continued without extra access' : 'Approval cancelled' };
    if (!run) return { actionable: false, label: 'Approval no longer available' };
    if (run.replaced) return { actionable: false, label: 'Superseded by a newer request' };
    if (run.cancelled || run.status === 'cancelled') return { actionable: false, label: 'Approval cancelled' };
    if (TERMINAL.has(run.status)) return { actionable: false, label: 'Approval expired when this run ended' };
    const current = run.approval;
    if (current && current.expired) return { actionable: false, label: 'Approval expired' };
    if (run.status !== 'waiting' || !current || current.choice) return { actionable: false, label: 'Approval no longer pending' };
    if ((a.want && current.want !== a.want) || (a.have && current.have !== a.have)
      || (a.id && current.id && a.id !== current.id)) return { actionable: false, label: 'Superseded by a newer approval' };
    return { actionable: true, label: 'Needs your approval' };
  }
  function runSummary(run, tasks) {
    run = run || {};
    const all = tasksFor(run, tasks);
    const workers = all.filter((task) => task.role === 'worker' || !task.role);
    const counts = { total: workers.length, finished: 0, failed: 0, skipped: 0, cancelled: 0, running: 0, queued: 0, handoff: 0 };
    for (const task of workers) {
      const key = task.status === 'done' ? 'finished' : task.status === 'running' && task.waiting ? 'queued' : task.status;
      if (Object.prototype.hasOwnProperty.call(counts, key)) counts[key]++;
    }
    const result = {
      status: run.status || 'unknown', label: 'Status unavailable', tone: 'neutral',
      detail: 'Open the run to inspect its recorded state.', action: 'view-run',
      runId: run.id || null, taskId: null, counts, requiresAction: false, automatic: false,
      activeCount: all.filter((task) => task.status === 'running' && !task.waiting).length,
      lastActivity: Math.max(latestTime(run), ...all.map(latestTime)),
    };
    const set = (fields) => Object.assign(result, fields);
    if (run.replaced) return set({ label: 'Superseded', detail: 'A newer request replaced this work. Files already written remain available.' });
    if (run.cancelled || run.status === 'cancelled') return set({ label: 'Stopped', detail: 'This run will not resume automatically. Files already written remain available.' });
    if (approvalState(run).actionable) return set({ label: 'Needs your approval', tone: 'attention', detail: 'Work is paused. Review the requested access before continuing.', action: 'review-approval', requiresAction: true });
    const handoff = all.find((task) => task.status === 'handoff');
    if (isActive(run) && handoff) return set({ label: result.activeCount ? 'Working · handoff needed' : 'Needs an app handoff', tone: 'attention', detail: 'An assisted app step needs you. After its report returns, dependent work can continue automatically.', action: 'handoff', taskId: handoff.id || null, requiresAction: true });
    const failures = all.filter((task) => task.status === 'failed');
    const blocked = failures.find(connectionFailure);
    if (isActive(run)) {
      const pending = all.filter((task) => task.status === 'queued' || task.status === 'running' && task.waiting);
      if (result.activeCount) return set({ label: run.status === 'planning' ? 'Planning' : run.status === 'synthesizing' ? 'Writing the summary' : failures.length ? 'Working · some steps failed' : 'Working', tone: failures.length ? 'attention' : 'working', detail: `${result.activeCount} agent${result.activeCount === 1 ? ' is' : 's are'} running. ${failures.length ? 'Open this run to inspect failed steps while other work continues.' : 'No action is needed unless an approval or setup request appears.'}`, automatic: true });
      const waiting = pending.map((task) => String(task.waiting || '').toLowerCase()).join(' ');
      if (/slot|capacity/.test(waiting)) return set({ label: 'Waiting for capacity', tone: 'working', detail: 'Queued work will start automatically when an agent slot becomes available.', automatic: true });
      if (/folder|writer/.test(waiting)) return set({ label: 'Waiting for the working folder', tone: 'working', detail: 'Another run is using this folder. Work continues automatically when it is safe to write.', automatic: true });
      if (/earlier|previous|another run/.test(waiting) || (list(run.after).length && (run.intent === 'queue' || pending.length))) return set({ label: 'Queued after earlier work', tone: 'working', detail: 'This run will continue automatically after the earlier run finishes.', automatic: true });
      if (/depend|step/.test(waiting) || pending.some((task) => list(task.dependsOn).length)) return set({ label: 'Waiting for another step', tone: 'working', detail: 'Dependent work continues automatically when its required steps finish successfully.', automatic: true });
      if (blocked) return set({ label: 'Needs connection setup', tone: 'attention', detail: 'A required connection could not be used. Review the blocked step before retrying.', action: 'resolve-setup', taskId: blocked.id || null, requiresAction: true });
      return set({ label: run.status === 'planning' ? 'Planning' : run.status === 'synthesizing' ? 'Writing the summary' : 'Waiting for work to start', tone: 'working', detail: 'The hub is coordinating this run. Open its steps for the latest recorded activity.', automatic: true });
    }
    // Only the final synthesis attempt is evidence for legacy records. A
    // failed planner or an earlier synthesis followed by success is not.
    const synths = all.filter((task) => task.role === 'lead' && task.sys === 'synth');
    const ids = list(run.taskIds);
    const finalSynth = synths.slice().sort((a, b) => ids.length
      ? ids.indexOf(b.id) - ids.indexOf(a.id)
      : timestamp(b.createdAt) - timestamp(a.createdAt))[0];
    const summaryFailed = run.summaryFailed === true || (run.summaryFailed === undefined
      && finalSynth && finalSynth.status === 'failed' && counts.finished > 0);
    if (run.status === 'done' && summaryFailed) return set({ label: 'Results ready · summary failed', tone: 'attention',
      detail: `${counts.finished} of ${counts.total} worker responses finished, but the Project Manager could not write the final summary. Review the saved worker results and any failed steps; these results are not proof of a verified outcome.`,
      action: 'view-run', taskId: null, requiresAction: true });
    if (run.status === 'failed' || failures.length || counts.skipped || counts.cancelled) {
      const task = blocked || failures[0] || workers.find((item) => ['skipped', 'cancelled'].includes(item.status));
      return set({ label: blocked ? 'Needs connection setup' : 'Finished with issues', tone: 'attention', detail: blocked ? 'A required connection blocked this run. Review setup and project selection before retrying.' : `${counts.finished} of ${counts.total} worker steps finished. Review failures and any saved outputs before retrying.`, action: blocked ? 'resolve-setup' : 'retry', taskId: task && task.id || null, requiresAction: true });
    }
    if (run.status === 'done') return set({ label: workers.length ? 'Steps finished' : 'Reply ready', tone: 'complete', detail: workers.length ? `${counts.finished} of ${counts.total} worker steps finished. Read the result for what was created, verified, or still needs work.` : 'The Project Manager has replied. A reply is not proof that an external action or project goal was completed.', action: 'review-result' });
    return result;
  }
  function projectStatus(thread, runs, tasks, online = true) {
    thread = thread || {};
    const ownRuns = list(runs).filter((run) => !!thread.id && run.threadId === thread.id).sort(runOrder);
    const active = ownRuns.filter(isActive);
    const summaries = active.map((run) => runSummary(run, tasks));
    const attention = summaries.find((summary) => summary.requiresAction);
    const running = summaries.find((summary) => summary.activeCount > 0);
    const chosen = attention || running || summaries[0] || runSummary(ownRuns[0], tasks);
    const openNeeds = list(thread.needs).filter((need) => !need.done);
    const result = { ...chosen, activeCount: summaries.reduce((sum, summary) => sum + summary.activeCount, 0), activeRuns: active.length,
      lastActivity: Math.max(latestTime(thread), ...ownRuns.map(latestTime), ...list(tasks).filter((task) => task.threadId === thread.id).map(latestTime)) };
    if (!ownRuns.length) Object.assign(result, { label: 'Ready to start', tone: 'neutral', detail: 'Describe the result you want. No work is running yet.', action: 'none', runId: null, taskId: null, requiresAction: false, automatic: false });
    if (active.length > 1) result.detail = `${active.length} runs in progress; ${result.activeCount} agent${result.activeCount === 1 ? '' : 's'} running. ${result.detail}`;
    if (!active.length && openNeeds.length && !result.requiresAction) Object.assign(result, { label: 'Needs your attention', tone: 'attention', detail: `${openNeeds.length} open setup item${openNeeds.length === 1 ? '' : 's'} or reminder${openNeeds.length === 1 ? '' : 's'}. Checking an item does not restart work.`, action: 'resolve-setup', requiresAction: true });
    if (thread.archived && !active.length) result.detail = 'Archived project. Its files and history are preserved. ' + result.detail;
    if (!online) Object.assign(result, { label: 'Connection lost · status may be stale', tone: 'attention', detail: 'Reconnecting to the main computer. Work may still be running on the computer; do not assume it stopped.', action: 'none', requiresAction: false, automatic: false, stale: true });
    return result;
  }
  function connectionLabel(connection) {
    const c = connection || {};
    if (c.enabled === false || c.status === 'disabled') return 'Disabled';
    if (c.verification?.status === 'verified') return 'Account access verified · ' + (c.service === 'elevenlabs' ? 'ElevenLabs' : 'service');
    if (c.verification?.status === 'failed') return 'Service test failed';
    if (c.status === 'ready') {
      if (c.kind === 'app') return 'Assisted handoff · sign-in not verified';
      if (c.kind === 'key') return 'Key stored · service unverified';
      if (c.kind === 'plugin') return 'Setup confirmed · service unverified';
      if (c.kind === 'cli') return 'Local setup checked · service unverified';
      return 'Local setup ready · service unverified';
    }
    return ({ 'needs-key': 'Needs protected key', 'needs-login': 'Needs sign-in', 'needs-setup': 'Needs setup', 'needs-check': 'Needs setup confirmation', 'needs-attention': 'Needs attention', missing: 'Connection removed', offline: 'Computer offline' })[c.status] || 'Setup not checked';
  }
  function providerLabel(provider) {
    return ({ claude: 'Claude · Claude Code', codex: 'ChatGPT · Codex CLI', grok: 'Grok · Grok Build', gemini: 'Gemini · Antigravity CLI', muse: 'Muse Code · Automatic worker', local: 'Ollama · Local model' })[provider] || 'Unknown provider';
  }
  function resourceType(resource) {
    if (typeof resource === 'string') return providerLabel(resource);
    const c = resource || {};
    if (c.kind === 'app') return c.app === 'muse-app' ? 'Muse app · Assisted handoff' : c.app === 'chatgpt-app' ? 'ChatGPT app · Assisted handoff' : 'Desktop app · Assisted handoff';
    return ({ key: 'Service API key', cli: 'Command-line tool', plugin: 'Provider plugin or MCP tool' })[c.kind] || 'Connection';
  }
  function classifyFile(file, reportPaths = []) {
    const f = file || {};
    const name = String(f.path || f.name || '').replace(/\\/g, '/');
    const lower = name.toLowerCase();
    const base = lower.split('/').pop();
    const reports = new Set(list(reportPaths).map((path) => String(path).replace(/\\/g, '/')));
    if (f.dir) return { category: 'implementation', rank: 4, label: 'Folder' };
    if (/(^|\/)(credentials?|secrets?|\.git|node_modules|\.venv)(\/|$)|(^|\/)(\.env(?:\..*)?|keys\.json|.*token.*\.json|client_secret.*\.json)$/.test(lower)) return { category: 'intermediate', rank: 5, label: 'Supporting file' };
    if (reports.has(name) || /(^|\/)\.switchboard\/reports\//.test(lower)) return { category: 'report', rank: 0, label: 'Saved result' };
    if (/(^|\/)(cache|logs?|quarantine[^/]*|work\/dry-run[^/]*)(\/|$)|(^|\/)(check-\d+|validation|.*dry-run|.*-command|build-report|download-report|words|beats)\.[^/]+$|\.(log|jsonl|lock)$|(^|\/)\.gitkeep$/.test(lower)) return { category: 'intermediate', rank: 5, label: 'Intermediate file' };
    if (/\.(mp4|mov|webm|m4v|mp3|wav|m4a|ogg|flac|png|jpe?g|webp|gif|svg|pdf|docx|pptx|xlsx)$/.test(base)) return { category: 'deliverable', rank: 1, label: 'Output file' };
    if (/\.(md|txt|csv|tsv|rtf|srt|vtt)$/.test(base) && !/^(requirements[^/]*\.txt|license(?:\.txt)?|files\.txt)$/i.test(base)) return { category: 'document', rank: 2, label: 'Document' };
    return { category: 'implementation', rank: 4, label: 'Workspace file' };
  }
  function deliverables(files, reportPaths = []) {
    return list(files).map((file, index) => ({ ...file, ...classifyFile(file, reportPaths), _workspaceOrder: index }))
      .sort((a, b) => a.rank - b.rank || timestamp(b.mtime) - timestamp(a.mtime) || a._workspaceOrder - b._workspaceOrder)
      .map(({ _workspaceOrder, ...file }) => file);
  }
  function filterProjects(threads, options = {}, runs = [], tasks = []) {
    const filter = options.filter || 'all';
    const query = String(options.query || '').trim().toLocaleLowerCase();
    return list(threads).filter((thread) => {
      if (filter === 'archived' ? !thread.archived : thread.archived) return false;
      if (query && !`${thread.title || ''} ${thread.goal || ''}`.toLocaleLowerCase().includes(query)) return false;
      if (filter === 'active') return list(runs).some((run) => run.threadId === thread.id && isActive(run));
      if (filter === 'attention') return projectStatus(thread, runs, tasks).requiresAction;
      return true;
    }).slice().sort((a, b) => latestTime(b) - latestTime(a) || String(a.title || '').localeCompare(String(b.title || '')));
  }
  return Object.freeze({ projectStatus, runSummary, approvalState, connectionLabel, providerLabel, resourceType, classifyFile, deliverables, filterProjects });
});
