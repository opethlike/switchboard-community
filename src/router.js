'use strict';
// Picks the subscription, model, effort level and machine for one task.
//
// The lead agent rates each task with a kind, a difficulty (1-5) and what it
// needs to touch. From that:
//   difficulty  -> model tier and effort   (the cheapest that should do it well)
//   needs       -> who is able at all       (not every agent can run commands at every access level)
//   kind        -> which subscription       (each one's strengths, set in Settings, nudged by your thumbs)
//   usage       -> tie-breaks               (lean on whichever plan you've used least)
// The quality dial shifts difficulty one step down (economy) or up (max).
const { pickTier, clampEffort, supportedEfforts, LABELS, CAN, can } = require('./providers');

const LADDER = {
  1: { tier: 'fast', effort: 'low' },
  2: { tier: 'balanced', effort: 'low' },
  3: { tier: 'balanced', effort: 'medium' },
  4: { tier: 'deep', effort: 'high' },
  5: { tier: 'deep', effort: 'xhigh' },
};
const SHIFT = { economy: -1, balanced: 0, max: 1 };
const KINDS = ['plan', 'code', 'review', 'research', 'writing', 'analysis', 'data', 'creative', 'quick'];
const NEED_WORDS = { files: 'has to write files', shell: 'has to run commands', system: 'has to reach outside the folder' };

// ctx: { cfg, machines: [{id,name,isHub,online,catalog,running}], usage: {provider: tokens},
//        cooldowns: {provider: untilMs}, badModels: Set('provider:model'), runningBy: {provider: n},
//        scores: {kind: {provider: {up, down}}} }
// task: { kind, difficulty, quality, machine, pin, avoidProvider, toolFree, promptChars,
//         access: 'read'|'edit'|'full' the task will run with, needs: 'none'|'files'|'shell'|'system',
//         strictRead: require provider-enforced read-only tools, use: a subscription the lead asked for,
//         prefer: {provider, machine} of the worker this task continues,
//         strengths: sparse project weights; omitted entries inherit cfg.strengths,
//         lead: a run's saved Project Manager choice for planning, synthesis and applying proposals }
// excluded: Set of 'provider' or 'provider@machine' already tried for this task
function route(task, ctx, excluded = new Set()) {
  const { cfg } = ctx;
  const kind = KINDS.includes(task.kind) ? task.kind : 'analysis';
  // Worker quality does not change a captured Project Manager choice.
  let shift = task.lead ? 0 : SHIFT[task.quality] ?? 0;
  if (kind === 'plan') shift = Math.max(0, shift);
  const d = Math.max(1, Math.min(5, (Number(task.difficulty) || 3) + shift));
  let { tier, effort } = LADDER[d];
  if (!task.lead && d === 5 && task.quality === 'max') { tier = 'frontier'; effort = 'max'; }

  const lead = task.lead && task.lead.provider !== 'auto' ? task.lead : null;
  const leadEffort = task.lead && task.lead.effort || '';
  // Explicit lead selection is deliberately separate from a manual task pin:
  // pins predate provider health gates and must not bypass them for leads.
  const pin = lead ? {} : task.pin || {};
  const access = task.access || 'edit';
  const needs = NEED_WORDS[task.needs] ? task.needs : 'none';
  const spread = task.machine === 'any';                 // thread asked for any Mac, least busy
  const pinned = !!task.machine && !spread;              // thread asked for one particular Mac
  const total = Object.entries(ctx.usage || {}).reduce((a, [p, n]) => a + (p === 'local' ? 0 : n), 0);   // local use is free
  const L = cfg.local || {};
  const skipped = [];

  const gather = (gate) => {
    const options = [];
    for (const p of Object.keys(LABELS)) {
      if (task.lead && !['claude', 'codex', 'grok', 'gemini'].includes(p)) continue;
      if (task.strictRead && !CAN[p]?.readOnly) continue;
      if (task.connection && (p === 'local' || (task.connection.provider && task.connection.provider !== p))) continue;
      if (task.connection && ((cfg.disabledProviders || []).includes(p) || (ctx.cooldowns[p] || 0) > Date.now() || (p === 'muse' && (!cfg.muse?.enabled || task.strictRead)))) continue;
      if (lead && lead.provider !== p) continue;
      if (pin.provider && pin.provider !== p) continue;
      if (!pin.provider && (cfg.disabledProviders || []).includes(p)) { skipped.push(`${LABELS[p]} is turned off`); continue; }
      if (excluded.has(p)) continue;
      if (p === 'muse' && !pin.provider) {
        // Opt-in, never the lead, and never in a read-only thread (it has no read-only mode).
        if (!(cfg.muse && cfg.muse.enabled) || kind === 'plan' || task.strictRead) continue;
      }
      if (p === 'local' && pin.provider !== 'local') {
        // The local model has no tools and limited depth: only easy, tool-free work, never at Max quality.
        const fits = task.toolFree && task.quality !== 'max' && (Number(task.difficulty) || 3) <= (L.maxDifficulty ?? 2)
          && (L.kinds || []).includes(kind) && (task.promptChars || 0) <= 24000;
        if (!fits) continue;
      }
      if (gate && (!pin.provider || task.connection) && needs !== 'none' && !can(p, needs, access)) continue;
      if (!pin.provider && (ctx.cooldowns[p] || 0) > Date.now()) { skipped.push(`${LABELS[p]} is at its usage limit`); continue; }

      let ready = ctx.machines.filter((m) => {
        const c = m.catalog && m.catalog[p];
        return (!task.connection?.machine || task.connection.machine === m.id) && m.online && c && c.installed && c.authed && !excluded.has(`${p}@${m.id}`) && (!pinned || task.machine === m.id);
      });
      if (!ready.length) {
        if (p === 'local' || p === 'muse') continue;       // optional lanes: stay quiet when they are not set up
        const anyInstalled = ctx.machines.some((m) => m.online && m.catalog && m.catalog[p] && m.catalog[p].installed);
        skipped.push(`${LABELS[p]} ${anyInstalled ? 'needs sign-in' : 'is not installed'}`);
        continue;
      }
      const selectModel = (cat) => {
        const eligible = (model) => !ctx.badModels.has(`${p}:${model}`)
          && (!leadEffort || (supportedEfforts(cat, model) || []).includes(leadEffort))
          && (!lead?.advisor || lead.advisor === 'off' || (cat.advisorModels?.[model] || []).includes(lead.advisor));
        if (lead && lead.model) {
          const listed = [...Object.values(cat.models || {}).flat(), ...Object.keys(cat.effortsByModel || {})];
          if (!listed.includes(lead.model) || !eligible(lead.model)) return null;
          return { model: lead.model, tier: Object.entries(cat.models || {}).find(([, list]) => [].concat(list).includes(lead.model))?.[0] || 'selected' };
        }
        const models = {};
        for (const [name, list] of Object.entries(cat.models || {})) {
          const usable = [].concat(list).find((model) => model && eligible(model));
          if (usable) models[name] = usable;
        }
        const picked = pickTier(models, tier);
        if (picked) return picked;
        // Some providers advertise only their default, not named models.
        if (!Object.values(cat.models || {}).flat().length && (!leadEffort || eligible(null))) return { model: null, tier };
        return null;
      };
      if (lead || leadEffort) {
        // Filter by model on every Mac before preferring the home Mac. A model
        // may be available only on another signed-in machine.
        ready = ready.filter((m) => {
          return !!selectModel(m.catalog[p]);
        });
        if (!ready.length) {
          skipped.push(lead?.advisor && lead.advisor !== 'off' ? `The selected PM/advisor pairing is unavailable. Choose a compatible advisor or update Claude Code to 2.1.321 or later on the selected computer.` : leadEffort ? `${LABELS[p]} has no available model advertising ${leadEffort} reasoning effort${lead?.model ? ` for ${lead.model}` : ''}` : lead.model ? `${lead.model} is not available on an online, signed-in computer for ${LABELS[p]}` : `${LABELS[p]} has no available model`);
          continue;
        }
      }
      ready.sort((a, b) => (a.running - b.running) || (b.isHub - a.isHub));
      // Work stays on the default Mac. Another Mac is used only when this
      // subscription cannot run there, and that costs it most of its score.
      const same = task.prefer && task.prefer.provider === p && ready.find((m) => m.id === task.prefer.machine);
      const home = !pinned && !spread && ready.find((m) => m.id === ctx.defaultMachine);
      const machine = same || home || ready[0];
      const away = !pinned && !spread && !home && !same;
      const cat = machine.catalog[p];

      const picked = selectModel(cat);
      const model = (lead && lead.model) || pin.model || (picked && picked.model) || null;
      const selectedTier = (picked && picked.tier) || tier;
      const supported = supportedEfforts(cat, model);
      const eff = leadEffort || clampEffort(pin.effort || effort, supported);

      const override = task.strengths && task.strengths[kind] && task.strengths[kind][p];
      let score = p === 'local' ? 11 : override ?? (cfg.strengths[kind] && cfg.strengths[kind][p]) ?? 5;   // when local fits, it is free: use it
      let why = '';
      const fb = ctx.scores && ctx.scores[kind] && ctx.scores[kind][p];
      if (fb) score += Math.max(-3, Math.min(3, ((fb.up || 0) - (fb.down || 0)) * 0.5));         // your thumbs up and down
      if (p !== 'local' && total > 50000) score -= 2 * ((ctx.usage[p] || 0) / total);     // spread the load across plans
      score -= 0.4 * ((ctx.runningBy && ctx.runningBy[p]) || 0);          // and across parallel tasks
      if (task.avoidProvider === p) score -= 3;                           // reviews go to a different model family
      if (away) score -= 4;
      // ChatGPT's sandboxed shell is the one proven below Full auto.
      if (needs === 'shell' && access !== 'full' && p === 'codex') { score += 2; why = 'its sandbox runs commands inside the folder'; }
      if (task.use === p) { score += 50; why = 'the Project Manager asked for it, for an app or tool it has'; }
      if (same) { score += 80; why = 'continuing the earlier worker'; }
      options.push({ provider: p, model, effort: eff, tier: selectedTier, machine: machine.id, machineName: machine.name, score, away, why });
    }
    return options;
  };

  let options = gather(true);
  let relaxed = false;
  if (!options.length && needs !== 'none' && !pin.provider && !task.connection && !task.lead) { options = gather(false); relaxed = options.length > 0; }
  if (!options.length) {
    const reason = [...new Set(skipped)].join('; ') || 'No subscription is available';
    return { none: true, reason: lead ? `Selected Project Manager ${LABELS[lead.provider] || lead.provider}${lead.model ? ` (${lead.model})` : ''} is unavailable: ${reason}. Check Project Manager in project settings or App defaults, or choose Auto to allow another provider.` : reason };
  }
  options.sort((a, b) => b.score - a.score);
  const best = options[0];
  const need = needs !== 'none' ? `${NEED_WORDS[needs]}${relaxed ? ' (no agent can at this access level, so this is a best effort)' : ''}` : '';
  const why = lead ? 'your selected Project Manager' : pin.provider ? 'chosen by you'
    : best.provider === 'local' ? 'easy and needs no tools, so it runs free on the local model'
    : kind === 'plan' ? 'Project Manager'
    : best.why || `best fit for ${kind}${task.avoidProvider && task.avoidProvider !== best.provider ? ', independent of the author' : ''}`;
  best.reason = `${kind} · difficulty ${d}/5 → ${best.tier} model, ${best.effort} effort${need ? ` · ${need}` : ''} · ${LABELS[best.provider]}: ${why}`
    + (best.away ? ` · on ${best.machineName} because it is not available on the preferred computer` : '')
    + (skipped.length ? ` · ${[...new Set(skipped)].join('; ')}` : '');
  best.relaxed = relaxed;
  return best;
}

module.exports = { route, KINDS, LADDER };
