'use strict';
// Offline checks for the parts that decide things: routing and plan parsing.
// Uses no subscription. Run with: npm test
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const os = require('os');
const path = require('path');
process.env.SWITCHBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-test-'));
const config = require('../src/config');
const { Orchestrator } = require('../src/orchestrator');
const { route } = require('../src/router');
const { parsePlan, liftNotes } = require('../src/plan');
const { classify, resetTime } = require('../src/runner');
const { ADAPTERS, can, claudeAdvisorModels } = require('../src/providers');
const { DEFAULTS } = require('../src/config');

const cat = (authed = true) => ({
  claude: { installed: true, authed, models: { fast: 'haiku', balanced: 'sonnet', deep: 'opus', frontier: 'fable' }, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  codex: { installed: true, authed: true, models: { fast: ['luna-new', 'luna-old'], balanced: ['terra'], deep: ['sol'] }, efforts: ['low', 'medium', 'high', 'xhigh'] },
  grok: { installed: true, authed: true, models: { balanced: ['grok'], deep: ['grok'] }, efforts: ['low', 'medium', 'high'] },
});
const ctx = (over = {}) => ({
  cfg: { ...DEFAULTS, disabledProviders: [] }, defaultMachine: 'mini',
  machines: [{ id: 'mini', name: 'Mac mini', isHub: true, online: true, running: 0, catalog: cat() }, { id: 'air', name: 'MacBook', isHub: false, online: true, running: 0, catalog: cat() }],
  usage: {}, cooldowns: {}, badModels: new Set(), runningBy: {}, ...over,
});
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`  ok  ${name}`); };

t('Claude advisors advertise supported pairings without promising unknown models or old CLIs', () => {
  const models = { fast: 'claude-haiku-4-5', balanced: 'claude-sonnet-5-5', deep: 'claude-opus-5-5', frontier: 'claude-fable-5-2', unknown: 'custom-model' };
  const pairs = claudeAdvisorModels(models, '2.1.325 (Claude Code)');
  assert.deepStrictEqual(pairs['claude-opus-5-5'], ['claude-opus-5-5', 'claude-fable-5-2']);
  assert.deepStrictEqual(pairs['claude-fable-5-2'], ['claude-fable-5-2']);
  assert.ok(!pairs['claude-haiku-4-5'].includes('claude-haiku-4-5'));
  assert.deepStrictEqual(pairs['custom-model'], []);
  for (const version of ['', 'unknown', '2.0.999', '2.1.320']) assert.deepStrictEqual(claudeAdvisorModels(models, version), {});
});
t('selected PM advisors constrain compatible machines and models without changing workers', () => {
  const c = ctx();
  c.machines[0].catalog.claude.advisorModels = { opus: ['opus', 'fable'], fable: ['fable'] };
  const task = { kind: 'plan', difficulty: 3, lead: { provider: 'claude', model: 'opus', advisor: 'fable' } };
  const picked = route(task, c);
  assert.equal(picked.machine, 'mini'); assert.equal(picked.model, 'opus');
  assert.ok(route({ ...task, lead: { ...task.lead, advisor: 'sonnet' } }, c).none);
  assert.ok(route({ ...task, machine: 'air' }, c).none, 'old catalogs cannot ignore an explicit choice');
  assert.equal(route({ ...task, machine: 'air', lead: { ...task.lead, advisor: 'off' } }, c).machine, 'air');
  assert.ok(!route({ kind: 'plan', difficulty: 3 }, c).none, 'ordinary workers do not require advisor metadata');
});
t('Claude command scopes native advisor flags and Off to the current process', () => {
  const job = { model: 'claude-opus-5-5', effort: 'high', access: 'none', prompt: 'Plan', advisor: 'claude-fable-5-2' };
  const active = ADAPTERS.claude.command(job, { bin: '/fake/claude' });
  assert.equal(active.args[active.args.indexOf('--advisor') + 1], 'claude-fable-5-2');
  assert.equal(active.args[active.args.indexOf('--model') + 1], 'claude-opus-5-5');
  const off = ADAPTERS.claude.command({ ...job, advisor: 'off' }, { bin: '/fake/claude' });
  assert.ok(!off.args.includes('--advisor')); assert.deepStrictEqual(off.env, { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' });
  assert.deepStrictEqual(JSON.parse(off.args[off.args.indexOf('--settings')+1]).env, off.env, 'session settings also override conflicting project/user env values');
  const editOff=ADAPTERS.claude.command({...job,advisor:'off',access:'edit'},{bin:'/fake/claude'});
  const editSettings=JSON.parse(editOff.args[editOff.args.indexOf('--settings')+1]);
  assert.equal(editSettings.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL,'1'); assert.equal(editSettings.sandbox.enabled,true); assert.equal(editSettings.sandbox.allowUnsandboxedCommands,false);
  const legacy = ADAPTERS.claude.command({ ...job, advisor: undefined }, { bin: '/fake/claude' });
  assert.equal(legacy.env, undefined); assert.ok(!legacy.args.includes('--advisor'));
});

t('Claude fresh-call usage includes advisor totals once and keeps resumed and legacy fallbacks', () => {
  const message = { type: 'result', result: 'Done', total_cost_usd: 0.3,
    usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4,
      iterations: [{ type: 'advisor_message', input_tokens: 20, output_tokens: 50 }] },
    modelUsage: {
      'claude-opus-5-5': { inputTokens: 10, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 },
      'claude-fable-5-2': { inputTokens: 20, cacheCreationInputTokens: 40, cacheReadInputTokens: 30, outputTokens: 50, thinkingTokens: 25 },
    } };
  const st = {};
  for (let i = 0; i < 2; i++) {
    ADAPTERS.claude.parse(message, st, () => {});
    assert.deepStrictEqual(st.usage, { input: 72, cached: 33, output: 54, cost: 0.3 }, 'use the final ledger once, without readding main or iteration tokens');
  }
  const resumed = { resumed: true };
  ADAPTERS.claude.parse(message, resumed, () => {});
  assert.deepStrictEqual(resumed.usage, { input: 12, cached: 3, output: 4, cost: 0.3 }, 'a resumed ledger includes earlier spend');
  for (const modelUsage of [undefined, {}, { incomplete: { inputTokens: 999 } }, { bad: { inputTokens: -1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 2 } }]) {
    const legacy = {};
    ADAPTERS.grok.parse({ ...message, modelUsage }, legacy, () => {});
    assert.deepStrictEqual(legacy.usage, resumed.usage, 'older mirrored streams retain the existing result-usage fallback');
  }
});

t('node deliveries fit encoded byte limits and preserve order across large Unicode batches', () => {
  const { takePushBatch, MAX_PUSH_BYTES } = require('../src/node');
  const outbox = Array.from({length:200},(_,i)=>({jobId:'job-'+i,ev:{t:'text',text:'"\\\n🙂'.repeat(12000)}}));
  const ids=[], before=outbox.map(item=>item.jobId); let batches=0;
  while(outbox.length) {
    const items=takePushBatch('test-node',outbox); assert.ok(items.length>0); batches++;
    assert.ok(Buffer.byteLength(JSON.stringify({id:'test-node',items}))<=MAX_PUSH_BYTES);
    ids.push(...items.map(item=>item.jobId));
  }
  assert.deepStrictEqual(ids,before); assert.ok(batches>1);
});
t('one oversized event or result cannot block later results or claim truncated work succeeded', () => {
  const { takePushBatch, MAX_PUSH_BYTES }=require('../src/node');
  const huge='HEAD'+String.fromCharCode(0).repeat(1500000)+'TAIL';
  const outbox=[{jobId:'event',ev:{t:'text',text:huge}},{jobId:'result',done:{ok:true,text:huge,usage:{input:7}}},{jobId:'later',done:{ok:true,text:'complete'}}];
  const items=takePushBatch('test-node',outbox);
  assert.equal(outbox.length,0); assert.equal(items.length,3);
  assert.ok(Buffer.byteLength(JSON.stringify({id:'test-node',items}))<=MAX_PUSH_BYTES);
  assert.equal(items[0].ev.shortened,true); assert.match(items[0].ev.text,/shortened/);
  assert.equal(items[1].done.ok,false); assert.equal(items[1].done.usage.input,7);
  assert.equal(items[1].ev.t,'note'); assert.equal(items[1].ev.shortened,true); assert.match(items[1].ev.text,/HEAD/); assert.match(items[1].ev.text,/TAIL$/);
  assert.match(items[1].done.text,/^HEAD/); assert.match(items[1].done.text,/TAIL$/); assert.match(items[1].done.error,/shortened/);
  assert.equal(items[2].done.text,'complete'); assert.equal(items[2].done.ok,true);
});

t('decision acceptance criteria are bounded and preserve legacy plans', () => {
  const parsed = parsePlan(JSON.stringify({ success_criteria: ['Required output', null, 'x'.repeat(900)], tasks: [{ prompt: 'Do it', done_when: ['Checked result', 4] }] }));
  assert.strictEqual(parsed.successCriteria.length, 2);
  assert.strictEqual(parsed.successCriteria[1].length, 500);
  assert.deepStrictEqual(parsed.tasks[0].criteria, ['Checked result']);
  assert.deepStrictEqual(parsePlan('{"tasks":[{"prompt":"Legacy"}]}').successCriteria, []);
});
t('Codex verification evidence records actual command exit status and bounded output', () => {
  const events = [];
  ADAPTERS.codex.parse({ type: 'item.completed', item: { id: 'check1', type: 'command_execution', command: 'node verify.js', exit_code: 0, aggregated_output: '3 checks passed' } }, {}, (e) => events.push(e));
  assert.deepStrictEqual(events, [{ t: 'tool-result', name: 'shell', callId: 'check1', command: 'node verify.js', exitCode: 0, metadataShortened: false, detail: '3 checks passed', shortened: false }]);
});
t('Codex output retains the trailing verdict and identifies paired failure events', () => {
  const events = [];
  ADAPTERS.codex.parse({ type: 'item.completed', item: { id: 'check2', type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'START\n' + 'x'.repeat(9000) + '\n1 assertion failed' } }, {}, (e) => events.push(e));
  assert.deepStrictEqual(events.map((e) => [e.callId, e.command, e.exitCode]), [['check2', 'npm test', 1], ['check2', 'npm test', 1]]);
  assert.ok(events[1].shortened); assert.ok(events[1].detail.length <= 4000);
  assert.match(events[1].detail, /^START/); assert.match(events[1].detail, /1 assertion failed$/);
});
t('Claude and Grok associate concurrent tool results by ID without inventing exit codes', () => {
  for (const provider of ['claude', 'grok']) {
    const st = {}, events = [], emit = (e) => events.push(e);
    ADAPTERS[provider].parse({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'one', name: 'Bash', input: { command: 'node verify.js' } },
      { type: 'tool_use', id: 'two', name: 'Bash', input: { command: 'git status' } },
    ] } }, st, emit);
    ADAPTERS[provider].parse({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'two', is_error: true, content: 'not a repository' },
      { type: 'tool_result', tool_use_id: 'one', content: [{ type: 'text', text: '12 checks passed' }] },
    ] } }, st, emit);
    const results = events.filter((e) => e.t === 'tool-result');
    assert.deepStrictEqual(results.map((e) => [e.command, e.isError, e.exitCode]), [['git status', true, undefined], ['node verify.js', false, undefined]]);
    assert.strictEqual(st.toolUses.size, 0);
    assert.strictEqual(events.filter((e) => e.t === 'tool-error').length, 1);
  }
});

t('no-action Needs you statements do not become checklist items', () => {
  for (const value of ['Nothing.', 'NONE!', 'No action needed.', 'No action required', 'N/A', '**Nothing.**', '`None.`', '**None**.', '`None`.', 'No **action** needed.']) {
    const text = 'Verified.\n\nNeeds you: ' + value;
    const parsed = liftNotes(text);
    assert.deepStrictEqual(parsed.needs, [], value);
    assert.strictEqual(parsed.text, text, 'the original answer remains readable');
  }
});
t('substantive Needs you requests remain intact even after no-action statements', () => {
  const requests = ['Nothing else is needed except your approval.', 'No action needed until you confirm the date.', 'None of the accounts are signed in; sign in to continue.', 'Approve **None** as the field value.'];
  const text = [...Array(6).fill('Needs you: Nothing.'), ...requests.map((need) => 'Needs you: ' + need)].join('\n');
  assert.deepStrictEqual(liftNotes(text).needs, requests);
});

t('easy work gets the fast model at low effort', () => {
  const r = route({ kind: 'writing', difficulty: 1, quality: 'balanced' }, ctx());
  assert.deepStrictEqual([r.provider, r.model, r.effort], ['claude', 'haiku', 'low']);
});
t('Gemini is eligible for strict read-only PM work and retains model effort, health and computer gates', () => {
  const c = ctx();
  c.machines[1].catalog.gemini = { installed: true, authed: true, models: { balanced: ['gemini-4-argon-medium'] }, effortsByModel: { 'gemini-4-argon-medium': ['medium'] } };
  const task = { kind: 'plan', strictRead: true, access: 'read', lead: { provider: 'gemini', model: 'gemini-4-argon-medium', effort: 'medium' } };
  assert.deepStrictEqual([route(task, c).provider, route(task, c).machine, route(task, c).effort], ['gemini', 'air', 'medium']);
  assert.ok(route({ ...task, machine: 'mini' }, c).none);
  assert.ok(route({ ...task, lead: { ...task.lead, effort: 'high' } }, c).none);
  c.cfg = { ...c.cfg, disabledProviders: ['gemini'] };
  assert.ok(route(task, c).none);
});
t('Gemini command policy separates no-tools, reading, file edits and explicit system access', () => {
  const make = (access) => ADAPTERS.gemini.command({ access, cwd: '/fixture', prompt: 'Task', system: 'System', model: 'gemini-4-argon-medium', effort: 'medium', lean: true }, { bin: '/fake/agy' });
  const settings = (s) => JSON.parse(s.args[s.args.indexOf('--settings') + 1]);
  for (const access of ['none', 'read', 'edit', 'full']) {
    const spec = make(access), s = settings(spec);
    assert.equal(s.modelProvider, ''); assert.equal(s.useG1Credits, false);
    assert.ok(spec.omitEnv.includes('GEMINI_API_KEY')); assert.ok(spec.omitEnv.includes('GOOGLE_CLOUD_PROJECT')); assert.ok(spec.omitEnv.includes('AGY_ADC_AUTH'));
    assert.equal(JSON.parse(spec.stdin).message.content, 'System\n\n---\n\nTask');
    assert.ok(spec.args.includes('--input-format'));
    assert.ok(!spec.args.includes('--disable-slash-commands'), 'native execution modes must remain effective');
    assert.equal(s.allowNonWorkspaceAccess, access === 'full');
    assert.ok(s.permissions.deny.includes('mcp(*)'), 'lean calls cannot invoke personal MCP tools');
    if (access !== 'full') assert.ok(s.permissions.deny.includes('command(*)'));
    if (['none', 'read'].includes(access)) assert.ok(s.permissions.deny.includes('write_file(*)'));
    assert.equal(s.toolPermission, access === 'none' ? 'strict' : access === 'full' ? 'always-proceed' : 'request-review');
    if (access !== 'none') assert.ok(s.permissions.allow.includes('read_file(/fixture)'));
    if (['edit', 'full'].includes(access)) assert.ok(s.permissions.allow.includes('write_file(/fixture)'));
  }
  assert.ok(settings(make('none')).permissions.deny.includes('read_file(*)'));
  assert.ok(settings(make('none')).permissions.deny.includes('read_url(*)'));
  assert.equal(can('gemini', 'files', 'edit'), true);
  assert.equal(can('gemini', 'shell', 'edit'), false);
  assert.equal(can('gemini', 'system', 'full'), true);
});
t('Gemini streaming text and tools stay separate and require a successful terminal result', () => {
  const st = {}, events = [], emit = (e) => events.push(e);
  const parse = (o) => ADAPTERS.gemini.parse(o, st, emit);
  parse({ event: 'init', conversation_id: 'native-session' });
  parse({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, state: 'ACTIVE', text_delta: 'Hel' } });
  const last = { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, state: 'DONE', text_delta: 'lo' } };
  parse(last); parse(last);
  assert.equal(st.result, undefined); assert.equal(st.lastText, undefined, 'zero-exit partial output cannot become success');
  const tool = { event: 'step_update', step_update: { step_type: 'tool', step_index: 2, state: 'DONE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'node check.js' }, output: '3 checks passed' } } };
  parse(tool); parse(tool);
  assert.deepStrictEqual(events.filter(e=>e.t==='text').map(e=>e.text), ['Hello']);
  assert.equal(events.filter(e=>e.t==='tool-result').length, 1);
  assert.equal(events.find(e=>e.t==='tool-result').command, 'node check.js');
  parse({ event: 'step_update', step_update: { step_type: 'tool', step_index: 3, state: 'ERROR', tool_info: { name: 'write_file', parameters: { Path: '/fixture/denied.txt' }, error: { type: 'TOOL_ERROR', message: 'permission denied' } } } });
  assert.equal(events.find(e=>e.t==='tool-error').path, '/fixture/denied.txt');
  assert.ok(events.find(e=>e.t==='tool-result'&&e.callId==='3').isError);
  parse({ event: 'step_update', step_update: { step_type: 'tool', step_index: 4, state: 'ERROR', tool_info: { name: 'write_file', parameters: { Path: '/fixture/failed.txt' } } } });
  assert.ok(events.find(e=>e.t==='tool-result'&&e.callId==='4').isError);
  assert.ok(!events.some(e=>e.t==='file'&&e.path==='/fixture/failed.txt'));
  parse({ event: 'result', result: { status: 'SUCCESS', response: 'Final', usage: { input_tokens: 100, cache_read_tokens: 60, output_tokens: 20, thinking_tokens: 10 } } });
  assert.equal(st.result, 'Final'); assert.deepStrictEqual(st.usage, { input: 100, cached: 60, output: 20, cost: 0 });
  assert.equal(events[0].id, 'native-session');
  for (const status of ['ERROR', 'CANCELED', 'WAITING', 'RUNNING', 'INTERRUPTED', 'INVALID', undefined]) {
    const failed = {};
    ADAPTERS.gemini.parse({ event: 'result', result: { status, response: 'Partial', error: 'quota exhausted' } }, failed, ()=>{});
    assert.equal(failed.error, 'quota exhausted'); assert.equal(failed.result, undefined);
  }
});
t('Gemini resumed usage counts current steps once instead of its cumulative session total', () => {
  const st = { resumed: true };
  const step = { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 7, state: 'DONE', text_delta: 'Current', usage: { input_tokens: 50, cache_read_tokens: 30, output_tokens: 4 } } };
  ADAPTERS.gemini.parse(step, st, ()=>{}); ADAPTERS.gemini.parse(step, st, ()=>{});
  ADAPTERS.gemini.parse({ event: 'result', result: { status: 'SUCCESS', response: 'Current', usage: { input_tokens: 1000, cache_read_tokens: 900, output_tokens: 100 } } }, st, ()=>{});
  assert.deepStrictEqual(st.usage, { input: 50, cached: 30, output: 4, cost: 0 });
});
t('Google aliases route to Gemini while Google media apps remain explicit handoffs', () => {
  for (const use of ['gemini', 'google', 'antigravity']) assert.equal(parsePlan(JSON.stringify({ tasks: [{ prompt: 'Generate an image', use }] })).tasks[0].use, 'gemini');
  for (const use of ['flow-app', 'gemini-app']) assert.equal(parsePlan(JSON.stringify({ tasks: [{ prompt: 'Generate media', use }] })).tasks[0].app, use);
});
t('native Google authentication, quota and model errors retain the existing failure categories', () => {
  assert.equal(classify('Please sign in: authentication required'), 'auth');
  assert.equal(classify('RESOURCE_EXHAUSTED: quota exceeded'), 'rate_limit');
  assert.equal(classify('invalid model selection'), 'model');
});
t('native image imports stay in the current conversation, preserve files and reject unsafe sources', () => {
  const home = fs.mkdtempSync(path.join(config.HOME, 'google-images-'));
  try {
    let beforeOpen = () => {}, beforeRead = () => {};
    const imageFs = { ...fs,
      openSync(file, ...args) { beforeOpen(file); return fs.openSync(file, ...args); },
      readFileSync(file, ...args) { beforeRead(file); return fs.readFileSync(file, ...args); },
      readSync(...args) { beforeRead(args[0]); return fs.readSync(...args); },
    };
    const context = { module: { exports: {} }, process: { env: { PATH: '' } }, Buffer,
      require(name) {
        if (name === 'fs') return imageFs;
        if (name === 'path') return path;
        if (name === 'os') return { homedir: () => home };
        if (name === './files') return require('../src/files');
        if (name === 'child_process') return { execFile() { throw new Error('No process may run in an image-import test'); } };
        throw new Error('Unexpected dependency: ' + name);
      } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/providers.js'), 'utf8'), context);
    const adapter = context.module.exports.ADAPTERS.gemini;
    const conversation = '00000000-0000-0000-0000-000000000001';
    const base = path.join(home, '.gemini/antigravity-cli/brain', conversation), cwd = path.join(home, 'work');
    fs.mkdirSync(base, { recursive: true }); fs.mkdirSync(cwd);
    const source = path.join(base, 'art.jpg'), image = Buffer.from([255, 216, 255, 217]); fs.writeFileSync(source, image);
    fs.writeFileSync(path.join(cwd, 'gemini-art.jpg'), 'preserve this file');
    const st = { geminiConversation: conversation, result: `[image](file://${source})` }, events = [];
    assert.equal(adapter.collect({ access: 'read', cwd }, st, ()=>{}), 0);
    assert.equal(adapter.collect({ access: 'edit', cwd }, st, e=>events.push(e)), 1);
    assert.equal(fs.readFileSync(path.join(cwd, 'gemini-art.jpg'), 'utf8'), 'preserve this file');
    assert.ok(fs.readFileSync(path.join(cwd, 'gemini-art-2.jpg')).equals(image));
    assert.equal(events[0].path, 'gemini-art-2.jpg'); assert.ok(!st.result.includes(home));
    const outside = path.join(home, 'outside.jpg'); fs.writeFileSync(outside, image);
    fs.symlinkSync(outside, path.join(base, 'link.jpg'));
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: path.join(base, 'link.jpg') }, ()=>{}), /supported local artifact/);
    fs.writeFileSync(path.join(base, 'bad.jpg'), 'not an image');
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: path.join(base, 'bad.jpg') }, ()=>{}), /supported image/);
    assert.equal(adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: outside }, ()=>{}), 0);
    const linked = '00000000-0000-0000-0000-000000000002';
    fs.symlinkSync(home, path.join(path.dirname(base), linked));
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: linked, result: path.join(path.dirname(base), linked, 'outside.jpg') }, ()=>{}), /unexpected symbolic link/);
    const raced = path.join(base, 'raced.jpg');
    fs.writeFileSync(raced, image);
    beforeOpen = (file) => {
      if (file !== raced) return;
      beforeOpen = () => {};
      fs.unlinkSync(raced); fs.symlinkSync(outside, raced);
    };
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: raced }, ()=>{}));
    assert.equal(fs.existsSync(path.join(cwd, 'gemini-raced.jpg')), false, 'a swapped symlink must not be copied');
    fs.unlinkSync(raced); fs.writeFileSync(raced, image);
    beforeRead = () => { beforeRead = () => {}; fs.appendFileSync(raced, image); };
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: raced }, ()=>{}), /changed/);
    assert.equal(fs.existsSync(path.join(cwd, 'gemini-raced.jpg')), false, 'an image that grows during reading must not be copied');
    beforeOpen = () => {}; beforeRead = () => {};
    fs.truncateSync(raced, 20 * 1024 * 1024 + 1);
    assert.throws(()=>adapter.collect({ access: 'edit', cwd }, { geminiConversation: conversation, result: raced }, ()=>{}), /supported local artifact/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
t('hard work gets the deep model at high effort', () => {
  const r = route({ kind: 'code', difficulty: 4, quality: 'balanced' }, ctx());
  assert.deepStrictEqual([r.model, r.effort], ['opus', 'high']);
});
t('economy steps down, max quality steps up to the frontier model', () => {
  assert.strictEqual(route({ kind: 'code', difficulty: 4, quality: 'economy' }, ctx()).model, 'sonnet');
  const r = route({ kind: 'writing', difficulty: 5, quality: 'max' }, ctx());
  assert.deepStrictEqual([r.model, r.effort], ['fable', 'max']);
});
t('research prefers Grok, with effort clamped to what Grok supports', () => {
  const r = route({ kind: 'research', difficulty: 5, quality: 'balanced' }, ctx());
  assert.deepStrictEqual([r.provider, r.effort], ['grok', 'high']);
});
t('an effort-only retry keeps automatic provider selection and clamps supported effort', () => {
  const input = { kind: 'research', difficulty: 1, quality: 'balanced' };
  const best = route(input, ctx());
  const retry = route({ ...input, pin: { effort: 'max' } }, ctx());
  assert.strictEqual(retry.provider, best.provider);
  assert.strictEqual(retry.effort, 'high');
});
t('work runs on the default Mac', () => {
  assert.strictEqual(route({ kind: 'code', difficulty: 3 }, ctx()).machine, 'mini');
});
t('a subscription signed in elsewhere loses to one on the default Mac', () => {
  const c = ctx();
  c.machines[0].catalog = cat(false);             // Claude signed out on the mini only
  const r = route({ kind: 'writing', difficulty: 3 }, c);
  assert.strictEqual(r.machine, 'mini');
  assert.notStrictEqual(r.provider, 'claude');
});
t('a thread can pin a Mac', () => {
  assert.strictEqual(route({ kind: 'code', difficulty: 3, machine: 'air' }, ctx()).machine, 'air');
});
t('a subscription at its limit is skipped', () => {
  const r = route({ kind: 'writing', difficulty: 3 }, ctx({ cooldowns: { claude: Date.now() + 60000 } }));
  assert.notStrictEqual(r.provider, 'claude');
  assert.match(r.reason, /Claude is at its usage limit/);
});
t('a model the plan lacks falls back within the same level', () => {
  const r = route({ kind: 'quick', difficulty: 1, pin: { provider: 'codex' } }, ctx({ badModels: new Set(['codex:luna-new']) }));
  assert.strictEqual(r.model, 'luna-old');
});
t('reviews avoid the subscription that wrote the work', () => {
  assert.strictEqual(route({ kind: 'review', difficulty: 3, avoidProvider: 'codex' }, ctx()).provider, 'claude');
});
t('heavy use of one plan tips ties toward another', () => {
  const r = route({ kind: 'code', difficulty: 3 }, ctx({ usage: { claude: 900000, codex: 100000 } }));
  assert.strictEqual(r.provider, 'codex');
});
const withLocal = () => {
  const c = ctx();
  c.machines[0].catalog.local = { installed: true, authed: true, host: 'x', models: { fast: 'tiny', balanced: 'tiny' }, efforts: ['low'] };
  return c;
};
t('easy tool-free work goes to the free local model', () => {
  const r = route({ kind: 'writing', difficulty: 2, quality: 'balanced', toolFree: true, promptChars: 900 }, withLocal());
  assert.deepStrictEqual([r.provider, r.model], ['local', 'tiny']);
});
t('local never takes file work, harder work, research, Max quality or the lead', () => {
  const c = withLocal();
  assert.notStrictEqual(route({ kind: 'writing', difficulty: 2, toolFree: false }, c).provider, 'local');
  assert.notStrictEqual(route({ kind: 'writing', difficulty: 3, toolFree: true }, c).provider, 'local');
  assert.notStrictEqual(route({ kind: 'research', difficulty: 1, toolFree: true }, c).provider, 'local');
  assert.notStrictEqual(route({ kind: 'writing', difficulty: 1, toolFree: true, quality: 'max' }, c).provider, 'local');
  assert.notStrictEqual(route({ kind: 'plan', difficulty: 2, toolFree: false }, c).provider, 'local');
  assert.notStrictEqual(route({ kind: 'writing', difficulty: 1, toolFree: true, promptChars: 90000 }, c).provider, 'local');
});
t('a failed local attempt falls back to a subscription', () => {
  const r = route({ kind: 'writing', difficulty: 1, toolFree: true }, withLocal(), new Set(['local']));
  assert.strictEqual(r.provider, 'claude');
});
t('nothing available is reported, not thrown', () => {
  const c = ctx();
  for (const m of c.machines) m.online = false;
  assert.ok(route({ kind: 'code', difficulty: 3 }, c).none);
});
t('project routing weights inherit changing defaults and retain feedback without mutating settings', () => {
  const c = ctx({ cfg: structuredClone(DEFAULTS) });
  const task = { kind: 'writing', difficulty: 3, strengths: { writing: { claude: 0, grok: 8 } } };
  assert.strictEqual(route(task, c).provider, 'grok');
  c.cfg.strengths.writing.codex = 10;
  assert.strictEqual(route(task, c).provider, 'codex', 'an unoverridden cell follows the new app default');
  c.cfg.strengths.writing.codex = 7;
  c.scores = { writing: { codex: { up: 4, down: 0 } } };
  const before = JSON.stringify(c.cfg);
  assert.strictEqual(route(task, c).provider, 'codex', 'feedback still adjusts the inherited weight');
  assert.strictEqual(JSON.stringify(c.cfg), before);
  c.scores = {};
  assert.strictEqual(route({ ...task, strengths: {} }, c).provider, 'claude', 'reset returns to app defaults');
});
t('project weights cannot bypass disabled, cooldown, permission, Mac, Muse or local gates', () => {
  const c = withLocal();
  c.cfg = structuredClone(DEFAULTS);
  c.machines[0].catalog.muse = { installed: true, authed: true, models: { balanced: 'muse' } };
  const task = { kind: 'writing', difficulty: 3, strengths: { writing: { claude: 0, codex: 0, grok: 10, muse: 10 } } };
  c.cfg.disabledProviders = ['grok'];
  assert.notStrictEqual(route(task, c).provider, 'grok');
  c.cfg.disabledProviders = [];
  c.cooldowns.grok = Date.now() + 60000;
  assert.notStrictEqual(route(task, c).provider, 'grok');
  c.cooldowns = {};
  assert.strictEqual(route({ ...task, needs: 'shell', access: 'edit' }, c).provider, 'codex');
  assert.strictEqual(route({ ...task, machine: 'missing-mac' }, c).none, true);
  assert.notStrictEqual(route(task, c).provider, 'muse', 'Muse remains opt-in');
  c.cfg.muse.enabled = true;
  assert.notStrictEqual(route({ ...task, strictRead: true }, c).provider, 'muse');
  assert.notStrictEqual(route({ kind: 'plan', difficulty: 3, strengths: { plan: { claude: 0, codex: 0, grok: 0, muse: 10 } } }, c).provider, 'muse');
  assert.strictEqual(route({ ...task, difficulty: 1, toolFree: true }, c).provider, 'local', 'the separate easy-work local lane is unchanged');
  assert.notStrictEqual(route({ ...task, difficulty: 1, toolFree: true, quality: 'max' }, c).provider, 'local');
});
t('an explicit lead selects its provider while Auto keeps weighted routing', () => {
  const c = ctx();
  const task = { kind: 'plan', difficulty: 3, quality: 'balanced', lead: { provider: 'codex', model: '' } };
  const r = route(task, c);
  assert.deepStrictEqual([r.provider, r.model, r.effort], ['codex', 'terra', 'medium']);
  assert.match(r.reason, /your selected Project Manager/);
  assert.strictEqual(route({ ...task, lead: { provider: 'auto', model: '' } }, c).provider, 'claude');
  assert.strictEqual(route({ ...task, lead: undefined }, c).provider, 'claude');
});
t('an exact lead model is found on another Mac before the home Mac is selected', () => {
  const c = ctx();
  c.machines[1].catalog.codex.models.deep.push('remote-only');
  c.machines[1].catalog.codex.effortsByModel = { 'remote-only': ['low'] };
  const task = { kind: 'plan', difficulty: 3, lead: { provider: 'codex', model: 'remote-only' } };
  const r = route(task, c);
  assert.deepStrictEqual([r.provider, r.model, r.machine, r.effort], ['codex', 'remote-only', 'air', 'low']);
  assert.strictEqual(r.tier, 'deep', 'the agent card names the selected model tier, not the automatic balanced tier');
  assert.ok(route({ ...task, machine: 'mini' }, c).none, 'a fixed Mac cannot silently run an unavailable model');
  c.machines[1].online = false;
  assert.match(route(task, c).reason, /Selected Project Manager.*remote-only.*Auto/);
});
t('explicit lead gates refuse disabled, cooldown, signed-out and failed models without fallback', () => {
  const task = { kind: 'plan', difficulty: 3, lead: { provider: 'codex', model: 'terra' }, pin: { provider: 'claude', model: 'opus' } };
  const c = ctx({ cfg: structuredClone(DEFAULTS) });
  c.cfg.disabledProviders = ['codex'];
  assert.match(route(task, c).reason, /turned off/);
  c.cfg.disabledProviders = [];
  c.cooldowns.codex = Date.now() + 60000;
  assert.match(route(task, c).reason, /usage limit/);
  c.cooldowns = {};
  c.badModels.add('codex:terra');
  assert.ok(route(task, c).none, 'an exact model cannot change to another model');
  c.badModels.clear();
  for (const m of c.machines) m.catalog.codex.authed = false;
  assert.match(route(task, c).reason, /sign-in/);
  for (const m of c.machines) m.catalog.codex.authed = true;
  assert.ok(route(task, c, new Set(['codex'])).none);
  assert.ok(route(task, c, new Set(['codex@mini', 'codex@air'])).none);
  assert.strictEqual(route(task, c).provider, 'codex', 'a task pin cannot replace a strict lead selection');
});
t('provider-only leads retain model tier fallback but never use known bad models or other providers', () => {
  const c = ctx();
  const task = { kind: 'plan', difficulty: 3, lead: { provider: 'codex', model: '' } };
  c.badModels.add('codex:terra');
  assert.notStrictEqual(route(task, c).model, 'terra');
  for (const model of ['luna-new', 'luna-old', 'sol']) c.badModels.add(`codex:${model}`);
  assert.match(route(task, c).reason, /has no available model/);
});
t('exact lead models may use listed supported model keys but cannot invent a model', () => {
  const c = ctx();
  c.machines[0].catalog.codex.effortsByModel = { 'catalog-only': ['high'] };
  const task = { kind: 'plan', difficulty: 3, lead: { provider: 'codex', model: 'catalog-only' } };
  assert.strictEqual(route(task, c).model, 'catalog-only');
  assert.strictEqual(route(task, c).effort, 'high');
  assert.ok(route({ ...task, lead: { provider: 'codex', model: 'invented' } }, c).none);
});
t('app lead defaults do not influence workers and Auto keeps provider fallback', () => {
  const c = ctx({ cfg: { ...DEFAULTS, lead: { provider: 'codex', model: 'terra' } } });
  assert.strictEqual(route({ kind: 'writing', difficulty: 3 }, c).provider, 'claude');
  assert.strictEqual(route({ kind: 'plan', difficulty: 3, lead: { provider: 'auto', model: '' } }, c, new Set(['claude'])).provider, 'codex');
});
t('manager effort is exact, model-specific and independent of worker quality', () => {
  const c = ctx(), task = { kind: 'plan', difficulty: 3, lead: { provider: 'codex', model: 'terra', effort: 'xhigh' } };
  c.machines[0].catalog.codex.effortsByModel = { terra: ['low'] };
  c.machines[1].catalog.codex.effortsByModel = { terra: ['low', 'xhigh'] };
  const chosen = route(task, c);
  assert.deepStrictEqual([chosen.model, chosen.effort, chosen.machine], ['terra', 'xhigh', 'air']);
  c.machines[1].online = false;
  assert.match(route(task, c).reason, /advertising xhigh/);
  c.machines[0].catalog.codex.effortsByModel.terra = [];
  assert.ok(route({ ...task, lead: { ...task.lead, effort: 'low' } }, c).none, 'an explicit empty model capability list cannot inherit provider efforts');
  const automatic = { ...task, lead: { provider: 'codex', model: 'terra', effort: '' } };
  c.machines[0].catalog.codex.effortsByModel.terra = ['low'];
  for (const quality of ['economy', 'balanced', 'max']) {
    const result = route({ ...automatic, quality }, c);
    assert.deepStrictEqual([result.model, result.effort], ['terra', 'low']);
  }
  for (const effort of ['none', 'minimal']) {
    c.machines[0].catalog.codex.effortsByModel.terra = [effort];
    assert.strictEqual(route({ ...task, lead: { ...task.lead, effort } }, c).effort, effort);
  }
});
t('automatic manager provider and model choices retain only advertised effort capabilities', () => {
  const c = ctx();
  for (const m of c.machines) {
    m.catalog.claude.efforts = ['low']; m.catalog.grok.efforts = ['low'];
    m.catalog.codex.effortsByModel = { terra: ['low'], sol: ['ultra'] };
  }
  const task = { kind: 'plan', lead: { provider: 'auto', model: '', effort: 'ultra' } };
  assert.deepStrictEqual([route(task, c).provider, route(task, c).model, route(task, c).effort], ['codex', 'sol', 'ultra']);
  for (const m of c.machines) { delete m.catalog.codex.efforts; m.catalog.codex.effortsByModel = {}; }
  assert.ok(route(task, c).none, 'missing capability information cannot prove an explicit effort is supported');
});
t('read-only proposals cannot pin a provider without read-only enforcement', () => {
  const c = ctx(); c.cfg.muse = { enabled: true };
  for (const m of c.machines) m.catalog.muse = { installed: true, authed: true, models: { balanced: 'muse-model' }, efforts: ['high'] };
  assert.ok(route({ kind: 'code', strictRead: true, access: 'read', pin: { provider: 'muse' } }, c).none);
  assert.ok(route({ kind: 'plan', access: 'edit', needs: 'system', lead: { provider: 'codex', model: '' } }, c).none, 'manager apply cannot relax a selected provider capability gate');
});
t('plans parse through fences and stray prose', () => {
  const p = parsePlan('Sure!\n```json\n{"title":"T","reply":"ok","synthesize":true,"tasks":[{"id":"a","title":"A","kind":"code","difficulty":9,"prompt":"do a"},{"id":"b","title":"B","kind":"nonsense","prompt":"do b","depends_on":["a","zzz","b"]}]}\n```');
  assert.strictEqual(p.tasks.length, 2);
  assert.strictEqual(p.tasks[0].difficulty, 5);
  assert.strictEqual(p.tasks[1].kind, 'analysis');
  assert.deepStrictEqual(p.tasks[1].dependsOn, ['a']);
  assert.strictEqual(p.synthesize, true);
});
t('a non-JSON reply becomes a direct answer', () => {
  const p = parsePlan('Just an answer.');
  assert.deepStrictEqual([p.reply, p.tasks.length], ['Just an answer.', 0]);
});
t('deliverable JSON requires a manager wrapper and is preserved inside reply', () => {
  const answer = '{\n  "status": "ready",\n  "notes": "Keep \\"quotes\\" and \\\\ paths"\n}';
  const bare = parsePlan(answer);
  assert.strictEqual(bare.invalid, true);
  assert.strictEqual(bare.invalidReason, 'schema');
  assert.deepStrictEqual(bare.tasks, []);
  assert.strictEqual(parsePlan(JSON.stringify({ reply: answer, tasks: [] })).reply, answer);
  assert.strictEqual(parsePlan('{"reply":BROKEN,"tasks":oops}').invalidReason, 'json');
  assert.strictEqual(parsePlan('{"reply":{"status":"ready"},"tasks":"none"}').invalidReason, 'schema');
});
t('malformed plan protocol after prose is flagged instead of displayed as an answer', () => {
  const p = parsePlan('Here is the answer: {"reply":BROKEN,"tasks":oops}');
  assert.strictEqual(p.invalid, true);
  assert.strictEqual(p.reply, '');
  assert.strictEqual(p.tasks.length, 0);
});
t('errors are classified for failover', () => {
  assert.strictEqual(classify("You've hit your usage limit"), 'rate_limit');
  assert.strictEqual(classify('Not signed in. run grok login'), 'auth');
  assert.strictEqual(classify("The 'gpt-x' model is not supported when using Codex"), 'model');
  assert.strictEqual(classify('segfault'), 'other');
});
t('a limit message says when it lifts', () => {
  const now = new Date(2026, 10, 10, 21, 53).getTime();
  const at = (s) => { const x = resetTime(s, now); return x ? new Date(x).toTimeString().slice(0, 5) : null; };
  assert.strictEqual(at("You've hit your 5-hour limit · resets 11:20pm (America/New_York)"), '23:21');
  assert.strictEqual(at("You've hit your 5-hour limit · resets 2am (America/New_York)"), '02:01');
  assert.strictEqual(at('Try again in 2 hours and 5 minutes'), '23:59');
  assert.strictEqual(new Date(resetTime('Weekly limit reached · resets Nov 14, 9am', now)).getDate(), 14);
  assert.strictEqual(resetTime('usage limit reached', now), null);
  assert.strictEqual(classify('Overloaded'), 'busy');
  assert.strictEqual(classify("You've hit your 5-hour limit"), 'rate_limit');
});
t('each access level becomes the right flags for each CLI', () => {
  const job = (access, extra = {}) => ({ model: 'm', effort: 'high', access, cwd: '/w', prompt: 'P', lean: true, ...extra });
  const args = (id, access, extra) => ADAPTERS[id].command(job(access, extra), { bin: id }).args.join(' ');
  assert.match(args('claude', 'edit'), /--permission-mode acceptEdits .*--settings \{"sandbox":\{"enabled":true,"autoAllowBashIfSandboxed":true,"allowUnsandboxedCommands":false\}\}/);
  assert.match(args('claude', 'full'), /bypassPermissions/);
  assert.ok(!/sandbox/.test(args('claude', 'read')) && /--tools Read,Glob,Grep,WebSearch,WebFetch/.test(args('claude', 'read')));
  assert.match(args('claude', 'edit', { resume: 'abc' }), /--resume abc/);
  assert.match(args('codex', 'edit'), /-s workspace-write/);
  assert.match(args('codex', 'read'), /-s read-only/);
  assert.match(args('codex', 'full'), /-s workspace-write -c sandbox_workspace_write\.network_access=true/);
  assert.match(args('codex', 'edit', { resume: 'abc' }), /-C \/w resume abc P$/);
  for (const a of ['none', 'read', 'edit']) assert.match(args('grok', a), /--no-subagents/);
  assert.ok(!/--no-subagents/.test(args('grok', 'full')) && /--always-approve/.test(args('grok', 'full')));
  assert.match(args('muse', 'edit'), /^exec --json --workspace \/w --reasoning-effort high --model m --disable-approval$/);
  assert.match(args('muse', 'full', { resume: 'u-1' }), /--session-id u-1 --yolo$/);
  assert.deepStrictEqual([can('codex', 'shell', 'edit'), can('grok', 'shell', 'edit'), can('codex', 'system', 'full'), can('claude', 'system', 'full')], [true, false, false, true]);
});
t('the Muse event stream is read into text, tools, usage and a result', () => {
  const st = {}; const ev = [];
  const lines = [
    { payload_type: 'session.run.linked', payload: { session_id: 's1' } },
    { payload_type: 'run.output.delta', payload: { text: 'Hello ' } }, { payload_type: 'run.output.delta', payload: { text: 'world' } },
    { payload_type: 'tool.result', payload: { text: 'ok', correlation_facts: { tool_name: 'shell', outcome: 'success' } } },
    { payload_type: 'run.usage', payload: { models: [{ input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 }] } },
    { kind: 'run_terminal', terminal: 'completed', text: 'SHIP', reason: null },
  ];
  for (const l of lines) ADAPTERS.muse.parse(l, st, (e) => ev.push(e));
  assert.deepStrictEqual([st.result, st.usage.input, st.usage.cached, st.usage.output], ['SHIP', 10, 4, 3]);
  assert.deepStrictEqual(ev.map((e) => e.t), ['session', 'text', 'tool']);
  const bad = {};
  ADAPTERS.muse.parse({ payload_type: 'run.terminal.failed', payload: { terminal: 'failed', reason: 'step limit reached' } }, bad, () => {});
  assert.strictEqual(bad.error, 'step limit reached');
});
t('the lead\'s JSON survives second thoughts, odd commas and being cut off', () => {
  assert.strictEqual(parsePlan('{"reply":"first","tasks":[]}\n\nWait.\n\n{"reply":"second","tasks":[]}').reply, 'second');
  assert.strictEqual(parsePlan('{"reply":"a"，"tasks":[],}').reply, 'a');
  assert.strictEqual(parsePlan('{"title":"A","reply":"cut off before the').reply, 'cut off before the');
  const p = parsePlan('{"reply":"x","tasks":[{"id":"a","title":"A","prompt":"p","needs":"shell","use":"ChatGPT","continue":"W3"}],"in_flight":"stop","needs_user":["Add a key"],"schedule":{"prompt":"go","every":"weekdays","at":"7:5"}}');
  assert.deepStrictEqual([p.tasks[0].needs, p.tasks[0].use, p.tasks[0].continues, p.inFlight, p.needsUser, p.schedule.repeat], ['shell', 'codex', 'w3', 'stop', ['Add a key'], 'weekday']);
  const l = liftNotes('Done.\n\nNeeds you: Add your key\n\n**Next step:** Render the next one.');
  assert.deepStrictEqual([l.next, l.needs, /Next step/.test(l.text)], ['Render the next one.', ['Add your key'], false]);
});
t('"use" can name a subscription, or an app you run yourself for a hand-off', () => {
  const p = parsePlan(JSON.stringify({ reply: 'x', tasks: [
    { id: 'a', title: 'A', prompt: 'do', use: 'ChatGPT', needs: 'shell' },
    { id: 'b', title: 'B', prompt: 'do', use: 'Muse app', needs: 'system', continue: 'w3' },
    { id: 'c', title: 'C', prompt: 'do', use: 'muse' },
    { id: 'd', title: 'D', prompt: 'do', use: 'somebody-else-app' },
  ] }));
  assert.deepStrictEqual(p.tasks.map((x) => [x.use, x.app, x.needs]), [['codex', '', 'shell'], ['', 'muse-app', 'none'], ['muse', '', 'none'], ['', '', 'none']]);
  assert.strictEqual(p.tasks[1].continues, '');
});
t('connection plans retain IDs and accept only disabled metadata proposals', () => {
  const p = parsePlan(JSON.stringify({ reply: 'Setup', tasks: [{ prompt: 'Use service', connections: ['voice', 'voice'] }, { prompt: 'Malformed', connections: 'voice' }], connection_requests: [{ name: 'Voice service', kind: 'key', keyRef: 'VOICE_SERVICE_KEY' }, { name: 'Unsafe', kind: 'key', value: 'never-store-this' }] }));
  assert.deepStrictEqual(p.tasks[0].connections, ['voice']);
  assert.deepStrictEqual(p.tasks[1].connections, ['!invalid-connection-list']);
  assert.strictEqual(p.connectionRequests.length, 1);
  assert.strictEqual(p.connectionRequests[0].enabled, false);
  assert.strictEqual(p.connectionRequestsInvalid, true);
  assert.ok(!JSON.stringify(p.connectionRequests).includes('never-store-this'));
});
console.log(`\n  ${n} existing checks passed\n`);

// Exercise provider discovery with an isolated environment and scripted CLI
// output. Never find a real binary, read real credentials or launch a process.
function fakeProviders({ installed = ['grok'], code = 0, stdout = '', stderr = '', env = {}, version = '1.5.9' } = {}) {
  const calls = [];
  const bins = new Set(installed.map((name) => '/fake/bin/' + name));
  const context = {
    module: { exports: {} }, process: { env: { PATH: '/fake/bin', ...env } },
    require(name) {
      if (name === 'path') return path;
      if (name === 'os') return { homedir: () => '/fake/home' };
      if (name === 'fs') return {
        accessSync(file) { if (!bins.has(file)) throw Object.assign(new Error('Not installed'), { code: 'ENOENT' }); },
        statSync() { return { isFile: () => true }; },
        existsSync() { return false; },
        constants: { X_OK: 1 },
      };
      if (name === 'child_process') return {
        execFile(cmd, args, options, callback) {
          if (cmd === '/fake/bin/agy' && args[0] === '--version') return callback(null, version, '');
          if (cmd === '/fake/bin/agy') {
            assert.equal(args[0], '--settings'); assert.equal(args[2], 'models');
            assert.deepStrictEqual(JSON.parse(args[1]), { modelProvider: '', useG1Credits: false });
          } else { assert.strictEqual(cmd, '/fake/bin/grok'); assert.deepStrictEqual(Array.from(args), ['models']); }
          calls.push({ cmd, args: Array.from(args), env: options.env });
          callback(code === 0 ? null : Object.assign(new Error('Scripted check failure'), { code }), stdout, stderr);
        },
      };
      throw new Error('Unexpected provider dependency: ' + name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/providers.js'), 'utf8'), context, { filename: 'src/providers.js' });
  return { adapters: context.module.exports.ADAPTERS, calls };
}
const modelListing = 'Available models:\n  grok-fast\n  grok-main (default)\n  grok-heavy\n';
const providerDiscoveryChecks = [
  ['Gemini discovers only positively advertised models through subscription authentication', async () => {
    const env = { GEMINI_API_KEY: 'synthetic-key', GOOGLE_CLOUD_PROJECT: 'synthetic-project', AGY_ADC_AUTH: 'true' };
    const fake = fakeProviders({ installed: ['agy'], env, stdout: 'Fetching models...\ngemini-4-argon-high\tGemini 4 Argon (High)\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-3.8-flash-low\tGemini Flash (Low)\nclaude-opus-5-5-high\tClaude\ngemini-pro-orchestrator-g1-pro\tOrchestrator\n' });
    const r = await fake.adapters.gemini.detect();
    assert.equal(r.authed, true); assert.equal(r.models.balanced[0], 'gemini-4-argon-medium'); assert.equal(r.models.fast[0], 'gemini-3.8-flash-low');
    assert.deepStrictEqual(Array.from(r.effortsByModel['gemini-4-argon-high']), ['high']);
    assert.equal(Object.keys(r.effortsByModel).length, 3);
    for (const name of Object.keys(env)) assert.equal(fake.calls[0].env[name], undefined);
  }],
  ['Gemini rejects failed, empty and unauthenticated model listings', async () => {
    const listing = 'gemini-4-argon-medium\tGemini 4 Argon (Medium)\n';
    for (const data of [{ code: 1, stdout: listing }, { code: 'ETIMEDOUT' }, { stdout: '' }, { stdout: listing, stderr: 'Please sign in' }]) {
      const fake = fakeProviders({ installed: ['agy'], ...data });
      assert.equal((await fake.adapters.gemini.detect()).authed, false);
    }
    const old = fakeProviders({ installed: ['agy'], version: '1.5.8', stdout: listing });
    assert.match((await old.adapters.gemini.detect()).hint, /Update Antigravity/); assert.equal(old.calls.length, 0);
    const missing = fakeProviders({ installed: ['gemini'] });
    assert.equal((await missing.adapters.gemini.detect()).installed, false, 'retired Gemini CLI is not the Antigravity provider');
  }],
  ['Grok requires a successful positive catalog and preserves valid inherited credentials', async () => {
    for (const env of [{}, { XAI_API_KEY: 'synthetic-test-key' }]) {
      const fake = fakeProviders({ stdout: modelListing, env });
      const result = await fake.adapters.grok.detect();
      assert.deepStrictEqual([result.installed, result.authed, result.hint], [true, true, '']);
      assert.deepStrictEqual(Array.from(result.models.balanced), ['grok-main']);
      assert.deepStrictEqual(Array.from(result.models.fast), ['grok-fast']);
      assert.deepStrictEqual(Array.from(result.models.frontier), ['grok-heavy']);
      assert.strictEqual(fake.calls[0].env.XAI_API_KEY, env.XAI_API_KEY);
    }
  }],
  ['Grok command failures and timeouts cannot be overridden by an environment key', async () => {
    for (const code of [1, 'ETIMEDOUT']) {
      const fake = fakeProviders({ code, stderr: 'Could not complete the check', env: { XAI_API_KEY: 'synthetic-test-key' } });
      const result = await fake.adapters.grok.detect();
      assert.deepStrictEqual([result.installed, result.authed], [true, false]);
      assert.match(result.hint, /model check failed.*grok models/);
    }
  }],
  ['Grok partial model output from a failed command does not prove readiness', async () => {
    const fake = fakeProviders({ code: 1, stdout: modelListing, env: { XAI_API_KEY: 'synthetic-test-key' } });
    const result = await fake.adapters.grok.detect();
    assert.strictEqual(result.authed, false);
    assert.match(result.hint, /model check failed/);
  }],
  ['Grok explicit sign-in failures remain blocked even with a catalog and environment key', async () => {
    const fake = fakeProviders({ stdout: modelListing, stderr: 'Not authenticated', env: { XAI_API_KEY: 'synthetic-test-key' } });
    const result = await fake.adapters.grok.detect();
    assert.strictEqual(result.authed, false);
    assert.match(result.hint, /grok login --oauth/);
  }],
  ['Grok empty successful output is an incomplete check, not authenticated access', async () => {
    for (const stdout of ['', 'Available models:\n']) {
      const fake = fakeProviders({ stdout, env: { XAI_API_KEY: 'synthetic-test-key' } });
      const result = await fake.adapters.grok.detect();
      assert.deepStrictEqual([result.installed, result.authed], [true, false]);
      assert.match(result.hint, /model check failed/);
    }
  }],
  ['missing Grok reports installation separately and does not launch a command', async () => {
    const fake = fakeProviders({ installed: [] });
    const result = await fake.adapters.grok.detect();
    assert.strictEqual(result.installed, false);
    assert.match(result.hint, /Install Grok Build.*grok login --oauth/);
    assert.strictEqual(fake.calls.length, 0);
  }],
  ['Muse setup hints use its documented interactive browser sign-in', async () => {
    const missing = fakeProviders({ installed: [] });
    const install = await missing.adapters.muse.detect(DEFAULTS);
    assert.strictEqual(install.installed, false);
    assert.match(install.hint, /Install Muse Code.*run muse.*browser sign-in/);
    assert.doesNotMatch(install.hint, /muse login/);
    const present = fakeProviders({ installed: ['muse'] });
    const signIn = await present.adapters.muse.detect(DEFAULTS);
    assert.deepStrictEqual([signIn.installed, signIn.authed], [true, false]);
    assert.match(signIn.hint, /Run muse.*browser sign-in.*\/login/);
    assert.doesNotMatch(signIn.hint, /muse login/);
    assert.strictEqual(missing.calls.length + present.calls.length, 0);
  }],
];

// BUG REGRESSIONS: these assert the desired behavior for the confirmed reports.
// Run every case, then exit nonzero if any fail.
// Adapted from PR #9 to the v0.2 task bodies and message storage.
const tick = () => new Promise(setImmediate);
const success = (text) => ({ ok: true, text });
const stopped = () => ({ ok: false, cancelled: true, error: 'Stopped' });

async function withHub(check, overrides = {}) {
  fs.rmSync(config.HOME, { recursive: true, force: true });
  config.ensureHome();
  const o = new Orchestrator({
    ...structuredClone(DEFAULTS), machineName: 'test-hub', maxParallel: 1,
    notify: { mac: false, ntfy: '' },
    workspaceRoot: path.join(config.HOME, 'workspaces'), ...overrides,
  });
  o.save = () => {}; // No state persistence or automatic discovery in fixtures.
  clearInterval(o._sweep);
  clearInterval(o._redetect);
  clearInterval(o._ticker);
  o.machines.get(o.hubId).catalog = {
    claude: { installed: true, authed: true, models: { balanced: 'fake' }, efforts: ['low'] },
  };
  // A test must opt into fake execution; never fall through to a real CLI.
  o._execute = () => { throw new Error('Test did not provide fake job execution'); };
  try { await check(o); }
  finally {
    for (const r of Object.values(o.state.runs)) r.cancelled = true;
    for (const m of o.machines.values()) if (m.waiter) { m.waiter(false); m.waiter = null; }
    for (const h of o.handles.values()) h.cancel();
    for (const r of o.remote.values()) r.resolve(stopped());
    o.remote.clear();
    await tick();
    clearTimeout(o._saveTimer);
  }
}

function deferredJobs(o) {
  const jobs = [];
  o._execute = (_machine, _jobId, job, emit) => {
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    jobs.push({ job, resolve, emit });
    return { done, cancel() { resolve(stopped()); } };
  };
  return jobs;
}

function fixtureRun(o, status = 'working') {
  const th = o.createThread();
  const run = { id: `test-run-${Object.keys(o.state.runs).length}`, threadId: th.id, taskIds: [], status, quality: 'balanced', synthesize: false, createdAt: Date.now() };
  o.state.runs[run.id] = run;
  return { th, run };
}

// Exercise the actual node module with scripted HTTP and virtual timers.
// Provider discovery and job execution are fake; polling and delivery are real.
function fakeNode(fetch, runJob) {
  let flush;
  const catalog = { claude: { installed: true, authed: true, label: 'Claude' } };
  const context = {
    module: { exports: {} }, console, AbortSignal, Buffer, fetch,
    require(name) {
      if (name === './providers') return { detectAll: async () => catalog };
      if (name === './runner') return { runJob, resolveCwd: () => path.join(config.HOME, 'node-workspace') };
      throw new Error(`Unexpected node dependency: ${name}`);
    },
    setInterval(fn) { flush = fn; return 1; },
    clearInterval() {},
    setTimeout(fn) { queueMicrotask(fn); return 1; }, // Advance reconnect backoff immediately.
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/node.js'), 'utf8'), context, { filename: 'src/node.js' });
  return {
    start: () => context.module.exports.startNode({ machineName: 'test-node' }, {
      hub: 'http://unused.invalid', token: 'test-only', log() {},
    }),
    flush: () => flush(),
  };
}
const response = (status, body) => new Response(JSON.stringify(body), { status });

const reproductions = [
  [29, 'oversized escaped node deliveries drain through the actual flush and unblock later jobs', () => withHub(async (o) => {
    let polls=0, rejected=0, pushes=0, first, later, dropped=false; const retained=[];
    const {run}=fixtureRun(o); const activity=o._newTask(run,{role:'worker',title:'Oversized delivery',status:'running'},{});
    const node=fakeNode(async (url,opts)=>{
      const body=JSON.parse(opts.body);
      if(url.endsWith('/hello')) return response(200,o.nodeHello(body));
      if(url.endsWith('/push')) {
        pushes++; if(Buffer.byteLength(opts.body)>8<<20) { rejected++; return response(413,{}); }
        if(!dropped&&body.items.some(item=>item.done?.error?.includes('delivery limit'))) {dropped=true;return response(503,{});}
        o.nodePush(body.id,body.items); return response(200,{ok:true});
      }
      if(++polls===1) {
        Orchestrator.prototype._execute.call(o,body.id,'huge-job',{provider:'claude',prompt:'huge'},ev=>{retained.push(ev);o._event(activity,ev);}).done.then(r=>{first=r;});
        Orchestrator.prototype._execute.call(o,body.id,'later-job',{provider:'claude',prompt:'small'},()=>{}).done.then(r=>{later=r;});
        return response(200,{commands:await o.nodePoll(body.id,body.catalog,body.ack,body.commandSession)});
      }
      await tick(); for(let i=0;i<30;i++) await node.flush(); return response(401,{});
    },(job,info,emit)=>{
      if(job.prompt==='huge') for(let i=0;i<200;i++) emit({t:'text',text:String.fromCharCode(0).repeat(20000)});
      return {done:Promise.resolve(success(job.prompt==='huge'?String.fromCharCode(0).repeat(1500000):'later complete')),cancel(){}};
    });
    await assert.rejects(node.start(),/refused the token/); await tick();
    assert.equal(rejected,0); assert.ok(pushes>1); assert.equal(dropped,true); assert.equal(first?.ok,false);
    assert.match(first.error,/shortened/); assert.equal(later?.text,'later complete');
    assert.equal(retained.filter(ev=>ev.t==='note'&&ev.shortened&&ev.text.startsWith('Oversized final result; this attempt failed.')).length,1);
    assert.ok(o.taskEvents(activity.id).some(ev=>ev.t==='note'&&ev.text.startsWith('Oversized final result; this attempt failed.')));
  })],
  [5, 'queued planning cancellation releases its waiter without starting a job', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const a = o.sendMessage(o.createThread().id, 'First');
    const b = o.sendMessage(o.createThread().id, 'Cancel queued planner');
    const c = o.sendMessage(o.createThread().id, 'Third');
    assert.deepStrictEqual([jobs.length, o.slotWaiters.size], [1, 2]);
    o.cancelRun(b.run.id);
    await tick();
    assert.strictEqual(b.run.status, 'cancelled');
    assert.strictEqual(o.slotWaiters.size, 1);
    await assert.rejects(o.testProvider('claude', o.hubId), (e) => e.status === 423);
    jobs[0].resolve(success(JSON.stringify({ reply: 'First done' })));
    await tick();
    assert.strictEqual(jobs.length, 2);
    assert.match(jobs[1].job.prompt, /Third/);
    jobs[1].resolve(success(JSON.stringify({ reply: 'Third done' })));
    await tick();
    assert.deepStrictEqual([a.run.status, c.run.status, o.slots.size, o.slotWaiters.size], ['done', 'done', 0, 0]);
  })],
  [5, 'queued synthesis cancellation and shutdown cannot strand capacity promises', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const check = o.testProvider('claude', o.hubId);
    const { run } = fixtureRun(o);
    run.synthesize = true;
    o._newTask(run, { title: 'Finished worker', role: 'worker', status: 'done' }, { result: 'Useful result' });
    const wrapping = o._wrapUp(run);
    assert.strictEqual(run.status, 'synthesizing');
    assert.strictEqual(o.slotWaiters.size, 1);
    o.cancelRun(run.id);
    await wrapping;
    assert.deepStrictEqual([run.status, jobs.length, o.slotWaiters.size], ['cancelled', 1, 0]);
    const pending = o.sendMessage(o.createThread().id, 'Shutdown queued planner');
    assert.strictEqual(o.slotWaiters.size, 1);
    o.shutdown();
    await check;
    await tick();
    assert.deepStrictEqual([o.slotWaiters.size, o.slots.size, jobs.length], [0, 0, 1]);
    assert.strictEqual(pending.run.status, 'planning', 'restart recovery explains interrupted work');
  })],
  [5, 'a worker retry retains one slot across failover and wakes the next lead', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    o.machines.get(o.hubId).catalog = cat();
    const { run } = fixtureRun(o, 'done');
    const worker = o._newTask(run, { title: 'Retry worker', role: 'worker', status: 'failed', connections: [] }, { brief: 'Do retry' });
    assert.ok(o.retryTask(worker.id, { effort: 'high' }));
    const later = o.sendMessage(o.createThread().id, 'After retry');
    assert.deepStrictEqual([jobs.length, o.slotWaiters.size], [1, 1]);
    jobs[0].resolve({ ok: false, error: 'Temporary fake failure', errorKind: 'other' });
    await tick();
    assert.strictEqual(jobs.length, 2);
    assert.match(jobs[1].job.prompt, /# Task: Retry worker/);
    assert.strictEqual(jobs[1].job.effort, 'high');
    assert.strictEqual(o.handles.size, 1);
    jobs[1].resolve(success('Recovered'));
    await tick();
    assert.strictEqual(jobs.length, 3);
    assert.match(jobs[2].job.prompt, /After retry/);
    jobs[2].resolve(success(JSON.stringify({ reply: 'Done' })));
    await tick();
    assert.deepStrictEqual([run.status, later.run.status, o.slots.size], ['done', 'done', 0]);
  })],
  [14, 'a missing explicitly selected Ollama model is unavailable instead of silently substituted', async () => {
    const fetch = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => ({ models: [{ name: 'available:latest', size: 1000 }] }) });
    try {
      const missing = await ADAPTERS.local.detect({ local: { host: 'http://offline.invalid', model: 'missing' } });
      assert.strictEqual(missing.authed, false);
      assert.deepStrictEqual(missing.models, {});
      assert.match(missing.hint, /selected model \(missing\) is not pulled/);
      const automatic = await ADAPTERS.local.detect({ local: { host: 'http://offline.invalid', model: '' } });
      assert.strictEqual(automatic.models.fast, 'available:latest');
      const explicit = await ADAPTERS.local.detect({ local: { host: 'http://offline.invalid', model: 'available' } });
      assert.strictEqual(explicit.models.fast, 'available:latest');
    } finally { global.fetch = fetch; }
  }],
  [14, 'restart impact counts running checks and preserves an idle app hand-off', () => withHub(async (o) => {
    const { run } = fixtureRun(o);
    run.status = 'working';
    const t = o._newTask(run, { status: 'handoff', role: 'worker' }, {});
    const { revision, ...impact } = o.restartImpact();
    assert.deepStrictEqual(impact, { running: 0, waiting: 0, interruptedRuns: [], handoffs: 1 });
    assert.strictEqual(o.restartImpact().revision, revision, 'unchanged work keeps the same revision');
    const queued = o._newTask(run, { status: 'queued', role: 'worker' }, {});
    assert.strictEqual(o.restartImpact().interruptedRuns.length, 0);
    queued.status = 'running';
    o.handles.set(queued.id, { cancel() {} });
    const busy = o.restartImpact();
    assert.deepStrictEqual([busy.running, busy.interruptedRuns[0].id, busy.handoffs], [1, run.id, 1]);
    o.handles.clear();
    queued.status = 'done';
    t.status = 'done';
    run.status = 'done';
    o.handles.set('test:claude', { cancel() {} });
    assert.strictEqual(o.restartImpact().running, 1, 'a connection check is running work too');
    const old = o.restartImpact().revision;
    o.handles.delete('test:claude');
    o.handles.set('test:codex', { cancel() {} });
    assert.notStrictEqual(o.restartImpact().revision, old, 'different work with the same counts requires a new review');
  })],
  [14, 'connection tests cannot overlap a lane or exceed capacity, and completion frees waiting work', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const first = o.testProvider('claude', o.hubId);
    assert.strictEqual(jobs.length, 1);
    await assert.rejects(o.testProvider('claude', o.hubId), (e) => e.status === 409);
    await assert.rejects(o.testProvider('codex', o.hubId), (e) => e.status === 423);
    const { run } = fixtureRun(o);
    const worker = o._newTask(run, { title: 'After connection check', kind: 'code', needs: 'none' }, { prompt: 'Do the work' });
    o._pump(run);
    assert.strictEqual(worker.waiting, 'a free slot');
    jobs[0].resolve(success('READY'));
    assert.strictEqual((await first).ok, true);
    assert.strictEqual(jobs.length, 2, 'queued work starts when the test releases its slot');
    jobs[1].resolve(success('Done'));
    await tick();
    assert.strictEqual(worker.status, 'done');
  })],
  [14, 'connection checks accept harmless READY formatting and reject unrelated answers', () => withHub(async (o) => {
    let answer;
    o._execute = () => ({ done: Promise.resolve(answer), cancel() {} });
    for (const text of ['READY', 'ready.', 'READY!', '**READY**', '***READY.***', '`READY`', '```\nREADY\n```']) {
      answer = success(text);
      assert.strictEqual((await o.testProvider('claude', o.hubId)).ok, true, text);
    }
    for (const text of ['', 'Not READY', 'ALREADY', 'READY to help', 'READY\nSomething else']) {
      answer = success(text);
      assert.strictEqual((await o.testProvider('claude', o.hubId)).ok, false, text);
    }
    answer = { ok: false, text: 'READY', error: 'The command failed' };
    assert.strictEqual((await o.testProvider('claude', o.hubId)).ok, false, 'failed execution cannot become a successful check');
  })],
  [14, 'shutdown callbacks cannot start queued work, schedules or another test', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const first = o.testProvider('claude', o.hubId);
    const { th, run } = fixtureRun(o);
    const worker = o._newTask(run, { title: 'Must wait for next startup', kind: 'code', needs: 'none' }, { prompt: 'Do the work' });
    o._pump(run);
    o.shutdown();
    await first;
    o._pumpAll(); o._pump(run); o._tick();
    await o._runTask(worker);
    assert.strictEqual(jobs.length, 1);
    assert.strictEqual(worker.status, 'queued');
    assert.throws(() => o.sendMessage(th.id, 'new work'), (e) => e.status === 503);
    await assert.rejects(o.testProvider('claude', o.hubId), (e) => e.status === 503);
  })],
  [8, 'commands remain queued until a valid acknowledgment and stale acknowledgments do no harm', () => withHub(async (o) => {
    const { id, commandSession } = o.nodeHello({ name: 'test-node', commandAcks: true });
    const m = o.machines.get(id);
    o._queue(m, { type: 'refresh' });
    o._queue(m, { type: 'cancel', jobId: 'old-job' });
    const seqs = async (ack) => (await o.nodePoll(id, undefined, ack, commandSession)).map((c) => c.seq);
    assert.deepStrictEqual(await seqs(0), [1, 2]);
    assert.deepStrictEqual(await seqs(0), [1, 2], 'An unacknowledged response must be replayed');
    assert.deepStrictEqual(await seqs(1), [2]);
    for (const ack of [0, -1, 3, 1.5, '2', undefined]) assert.deepStrictEqual(await seqs(ack), [2]);
    const poll = o.nodePoll(id, undefined, 2, commandSession);
    assert.deepStrictEqual(m.queue, []);
    o._queue(m, { type: 'refresh' });
    assert.deepStrictEqual((await poll).map((c) => c.seq), [3]);
  })],
  [8, 'an old node session cannot acknowledge a replacement session\'s commands', () => withHub(async (o) => {
    const old = o.nodeHello({ name: 'test-node', commandAcks: true });
    o._queue(o.machines.get(old.id), { type: 'refresh' });
    await o.nodePoll(old.id, undefined, 0, old.commandSession);
    const fresh = o.nodeHello({ name: 'test-node', commandAcks: true });
    const m = o.machines.get(fresh.id);
    o._queue(m, { type: 'refresh' });
    // A delayed request from before replacement must not acknowledge seq 1
    // of the new session or keep it online.
    m.lastSeen = 0;
    const late = o.nodePoll(old.id, undefined, 1, old.commandSession);
    o._queue(m, { type: 'refresh' }); // Also ends the old implementation's wait.
    assert.strictEqual(await late, null);
    assert.strictEqual(m.lastSeen, 0);
    assert.deepStrictEqual((await o.nodePoll(fresh.id, undefined, 0, fresh.commandSession)).map((c) => c.seq), [1, 2]);
  })],
  [8, 'replacement polls retire old waiters and preserve legacy node delivery', () => withHub(async (o) => {
    for (const commandAcks of [false, true]) {
      const { id, commandSession } = o.nodeHello({ name: 'test-node', commandAcks });
      const old = o.nodePoll(id, undefined, 0, commandSession);
      const fresh = o.nodePoll(id, undefined, 0, commandSession);
      assert.deepStrictEqual(await old, []);
      const m = o.machines.get(id);
      o._queue(m, { type: 'refresh' });
      const commands = await fresh;
      assert.strictEqual(commands.length, 1);
      assert.strictEqual(commands[0].seq, commandAcks ? 1 : undefined);
      assert.strictEqual(m.queue.length, commandAcks ? 1 : 0);
      assert.strictEqual(m.waiter, null);
    }
  })],
  [8, 'a failed command handler retries from its last successful acknowledgment', async () => {
    let polls = 0;
    const attempts = {}, acknowledgments = [];
    const commands = ['first', 'second'].map((jobId, i) => ({ type: 'job', seq: i + 1, jobId, job: { provider: 'claude', prompt: jobId } }));
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) return response(200, { id: 'test-node', hub: 'test-hub' });
      if (url.endsWith('/push')) return response(200, { ok: true });
      acknowledgments.push(body.ack);
      return ++polls <= 2 ? response(200, { commands }) : response(401, {});
    }, (job) => {
      attempts[job.prompt] = (attempts[job.prompt] || 0) + 1;
      if (job.prompt === 'second' && attempts.second === 1) throw new Error('Worker could not start');
      return { done: Promise.resolve(success('done')), cancel() {} };
    });
    await assert.rejects(node.start(), /refused the token/);
    assert.deepStrictEqual(attempts, { first: 1, second: 2 });
    assert.deepStrictEqual(acknowledgments, [0, 1, 2]);
  }],
  [8, 'a poll response lost after dispatch is delivered again without stranding the job', () => withHub(async (o) => {
    let polls = 0, starts = 0, result;
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) return response(200, o.nodeHello(body));
      if (url.endsWith('/push')) { o.nodePush(body.id, body.items); return response(200, { ok: true }); }
      polls++;
      if (polls === 1) {
        const h = Orchestrator.prototype._execute.call(o, body.id, 'lost-response-job', { provider: 'claude' }, () => {});
        h.done.then((r) => { result = r; });
        const commands = await o.nodePoll(body.id, body.catalog, body.ack, body.commandSession);
        assert.ok(commands.some((c) => c.jobId === 'lost-response-job'));
        throw new Error('Connection dropped after the hub sent its response');
      }
      if (polls === 2) {
        o._queue(o.machines.get(body.id), { type: 'refresh' }); // Avoid waiting on the broken implementation.
        return response(200, { commands: await o.nodePoll(body.id, body.catalog, body.ack, body.commandSession) });
      }
      await tick();
      await node.flush();
      return response(401, {});
    }, () => { starts++; return { done: Promise.resolve(success('recovered answer')), cancel() {} }; });
    await assert.rejects(node.start(), /refused the token/);
    await tick();
    assert.deepStrictEqual([starts, result && result.text], [1, 'recovered answer']);
    assert.strictEqual(o.remote.has('lost-response-job'), false, 'The hub must stop waiting for the recovered result');
  })],
  [8, 'replayed commands do not start the same completed worker twice', async () => {
    let polls = 0, starts = 0;
    const acknowledgments = [];
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) return response(200, { id: 'test-node', hub: 'test-hub' });
      if (url.endsWith('/push')) return response(200, { ok: true });
      acknowledgments.push(body.ack);
      if (++polls <= 2) return response(200, { commands: [{ type: 'job', seq: 1, jobId: 'once', job: { provider: 'claude' } }] });
      return response(401, {});
    }, () => { starts++; return { done: Promise.resolve(success('done')), cancel() {} }; });
    await assert.rejects(node.start(), /refused the token/);
    assert.strictEqual(starts, 1, 'Even a completed worker must not restart when its command is replayed');
    assert.deepStrictEqual(acknowledgments, [0, 1, 1]);
  }],
  [8, 'a lost cancellation response is retried until the node stops its worker', () => withHub(async (o) => {
    let polls = 0, starts = 0, cancellations = 0, result, handle, finish;
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) return response(200, o.nodeHello(body));
      if (url.endsWith('/push')) { o.nodePush(body.id, body.items); return response(200, { ok: true }); }
      polls++;
      if (polls === 1) {
        handle = Orchestrator.prototype._execute.call(o, body.id, 'cancel-me', { provider: 'claude' }, () => {});
        handle.done.then((r) => { result = r; });
      } else if (polls === 2) handle.cancel();
      else if (polls === 3) o._queue(o.machines.get(body.id), { type: 'refresh' });
      else {
        await tick();
        await node.flush();
        return response(401, {});
      }
      const commands = await o.nodePoll(body.id, body.catalog, body.ack, body.commandSession);
      if (polls === 2) {
        assert.ok(commands.some((c) => c.type === 'cancel'));
        throw new Error('Lost the cancellation response');
      }
      return response(200, { commands });
    }, () => {
      starts++;
      return { done: new Promise((r) => { finish = r; }), cancel() { cancellations++; finish(stopped()); } };
    });
    await assert.rejects(node.start(), /refused the token/);
    await tick();
    assert.deepStrictEqual([starts, cancellations, result && result.cancelled], [1, 1, true]);
  })],
  [2, 'allow-and-rerun refreshes transitive results and clears old execution context', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const { th, run } = fixtureRun(o, 'done');
    const independent = o._newTask(run, { title: 'Independent', status: 'done' }, { result: 'keep this' });
    const a = o._newTask(run, { title: 'Build', status: 'done', blocked: 1 }, { brief: 'Build', result: 'old build' });
    const b = o._newTask(run, { title: 'Review', status: 'done', dependsOn: [a.id, independent.id] }, { brief: 'Review', result: 'old review' });
    const c = o._newTask(run, { title: 'Report', status: 'done', dependsOn: [b.id] }, { brief: 'Report', result: 'old report' });
    const skipped = o._newTask(run, { title: 'Unrelated skipped', status: 'skipped' }, { result: null });
    for (const t of [a, b, c]) {
      t.report = 'old.md'; t.session = { id: 'old-session' }; t.pin = { provider: 'grok' };
      t.handoff = { report: 'old-handoff.md' }; o.setBody(t, { handoff: 'old context' });
    }
    const message = { id: 'allow-message', role: 'lead', text: 'Needs permission', runId: run.id, blocked: { want: 'edit', tasks: [a.id], count: 1 } };
    o.messages(th.id).push(message);
    assert.strictEqual(o.escalate(run.id), run);
    assert.deepStrictEqual([th.access, message.blocked.done], ['edit', true]);
    assert.strictEqual(o.body(b.id).result, null, 'The completed review must be invalidated with its upstream work');
    for (const t of [a, b, c]) {
      assert.strictEqual(o.body(t.id).result, null, 'Old results must be cleared before any new worker finishes');
      assert.deepStrictEqual([t.report, t.session, t.handoff, t.pin, o.body(t.id).handoff], [undefined, undefined, undefined, undefined, '']);
    }
    assert.deepStrictEqual([b.status, c.status, independent.status, o.body(independent.id).result, skipped.status],
      ['queued', 'queued', 'done', 'keep this', 'skipped']);
    jobs[0].resolve(success('new build')); await tick();
    assert.match(jobs[1].job.prompt, /new build/);
    jobs[1].resolve(success('new review')); await tick();
    assert.match(jobs[2].job.prompt, /new review/);
    jobs[2].resolve(success('new report')); await tick();
    assert.strictEqual(jobs.length, 3);
    assert.match(o.messages(th.id).at(-1).text, /^new report/);
    assert.doesNotMatch(o.messages(th.id).at(-1).text, /old review|old report/);
  })],
  [1, 'ready workers resume when a lead frees the final slot', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const a = o.sendMessage(o.createThread().id, 'Request A');
    const b = o.sendMessage(o.createThread().id, 'Request B');
    assert.strictEqual(jobs.length, 1, 'The second lead must wait for the shared slot');
    assert.strictEqual(o.slotWaiters.size, 1);
    jobs[0].resolve(success(JSON.stringify({ tasks: [{ id: 'a', kind: 'code', prompt: 'Do A' }] })));
    await tick();
    assert.strictEqual(jobs.length, 2, 'The queued lead starts when the first lead finishes');
    const worker = o._workers(a.run)[0];
    assert.strictEqual(worker.status, 'queued', 'The other lead still occupies the only slot');
    jobs[1].resolve(success(JSON.stringify({ reply: 'Direct answer B', tasks: [] })));
    await tick();
    await tick(); // Allow v0.2's existing finish callback to wake the scheduler.
    assert.strictEqual(b.run.status, 'done');
    assert.strictEqual(worker.status, 'running', 'Worker A must resume without an unrelated scheduler event');
  })],
  [1, 'a lead waiting for permission frees capacity for another thread', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const a = o.sendMessage(o.createThread().id, 'Request A');
    const b = o.sendMessage(o.createThread().id, 'Request B');
    jobs[0].resolve(success(JSON.stringify({ tasks: [{ id: 'a', kind: 'code', needs: 'none', prompt: 'Do A' }] })));
    await tick();
    const worker = o._workers(a.run)[0];
    assert.strictEqual(worker.status, 'queued');
    jobs[1].resolve(success(JSON.stringify({ tasks: [{ id: 'b', kind: 'code', needs: 'system', prompt: 'Do B' }] })));
    await tick();
    await tick();
    assert.strictEqual(b.run.status, 'waiting', 'The second lead must be waiting for owner approval');
    assert.strictEqual(worker.status, 'running', 'Approval must not strand unrelated ready work');
  })],
  [2, 'retrying an upstream task refreshes its completed dependent and final answer', () => withHub(async (o) => {
    const { th, run } = fixtureRun(o, 'done');
    const a = o._newTask(run, { title: 'Implementation', kind: 'code', status: 'done' }, { brief: 'Build', result: 'OLD implementation' });
    const b = o._newTask(run, { title: 'Review', kind: 'review', dependsOn: [a.id], status: 'done' }, { brief: 'Review', result: 'Review of OLD implementation' });
    o._execute = (_machine, _jobId, job) => ({
      done: Promise.resolve(success(job.prompt.includes('# Task: Implementation') ? 'NEW implementation' : 'Review of NEW implementation')),
      cancel() {},
    });
    o.retryTask(a.id);
    await tick();
    assert.strictEqual(o.body(a.id).result, 'NEW implementation', 'The upstream retry must actually complete');
    assert.deepStrictEqual([o.body(b.id).result, o.messages(th.id).at(-1).text],
      ['Review of NEW implementation', 'Review of NEW implementation'], 'The new answer must not reuse the old review');
  })],
  [3, 'planning cancellation cannot broadcast a deleted thread back to dashboards', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const th = o.createThread();
    const { run } = o.sendMessage(th.id, 'Start planning');
    const events = [];
    o.on('broadcast', (ev) => events.push(ev));
    o.deleteThread(th.id);
    await tick();
    jobs[0].emit({ t: 'text', text: 'Late output from the cancelled planner' });
    const deleted = events.findIndex((ev) => ev.type === 'thread-deleted' && ev.id === th.id);
    assert.ok(deleted >= 0, 'Deletion must be broadcast first');
    assert.strictEqual(o.state.threads[th.id], undefined);
    assert.strictEqual(o.state.runs[run.id], undefined);
    const resurrected = events.slice(deleted + 1).filter((ev) =>
      ['thread', 'run', 'task', 'event'].includes(ev.type));
    assert.deepStrictEqual(resurrected.map((ev) => ev.type), [], 'Late completion must not republish deleted state');
  })],
  [4, 'a resumed node poll never receives a job already failed by the hub', () => withHub(async (o) => {
    const { id } = o.nodeHello({ name: 'test-node', catalog: {} });
    // Remote dispatch never invokes a CLI: use the real queue and sweep paths.
    const handle = Orchestrator.prototype._execute.call(o, id, 'obsolete-job', { provider: 'claude', prompt: 'work' }, () => {});
    const machine = o.machines.get(id);
    machine.lastSeen = Date.now() - 60000;
    o._sweepNodes();
    assert.strictEqual((await handle.done).ok, false);
    assert.strictEqual(o.remote.has('obsolete-job'), false);
    // Ensure a corrected implementation with an empty job queue does not long-poll.
    o._queue(machine, { type: 'refresh' });
    const commands = await o.nodePoll(id);
    assert.ok(!commands.some((cmd) => cmd.type === 'job' && cmd.jobId === 'obsolete-job'),
      'The failed remote attempt must be removed from the dispatch queue');
    assert.ok(commands.some((cmd) => cmd.type === 'cancel' && cmd.jobId === 'obsolete-job'),
      'Returning nodes must also stop any copy of the failed attempt already delivered');
  })],
  [5, 'a local timeout fails over to a subscription instead of cancelling the task', () => withHub(async (o) => {
    o.machines.get(o.hubId).catalog.local = {
      installed: true, authed: true, host: 'http://unused.invalid',
      models: { fast: 'tiny', balanced: 'tiny' }, efforts: ['low'],
    };
    o._execute = (machine, jobId, job, emit) => job.provider === 'local'
      ? Orchestrator.prototype._execute.call(o, machine, jobId, job, emit)
      : { done: Promise.resolve(success('subscription fallback')), cancel() {} };
    const originalFetch = global.fetch;
    let localRequests = 0;
    global.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      localRequests++;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    try {
      const { run } = fixtureRun(o);
      const task = o._newTask(run, { kind: 'writing', difficulty: 1, needsFiles: false, access: 'read' }, { prompt: 'Write a sentence' });
      await o._runTask(task); // Real router, runner, local adapter and timeout.
      assert.strictEqual(localRequests, 1, 'The real local adapter must run first');
      assert.deepStrictEqual({ status: task.status, providers: task.attempts.map((a) => a.provider), result: o.body(task.id).result },
        { status: 'done', providers: ['local', 'claude'], result: 'subscription fallback' }, 'Automatic timeout must permit subscription failover');
    } finally { global.fetch = originalFetch; }
  }, { taskTimeoutMin: 0.0002 })], // 12 ms in this fixture only.
  [7, 'failed HTTP pushes and transport errors retain and retry completed job results', async () => {
    for (const failure of [500, 503, 413, 'connection reset']) await withHub(async (o) => {
    let polls = 0, pushes = 0, delivered;
    const batches = [];
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) return response(200, o.nodeHello(body));
      if (url.endsWith('/push')) {
        pushes++;
        batches.push(body.items);
        if (pushes === 1) {
          if (typeof failure === 'string') throw new Error(failure);
          return response(failure, { error: 'Temporary failure' });
        }
        o.nodePush(body.id, body.items);
        return response(200, { ok: true });
      }
      if (++polls === 1) {
        const handle = Orchestrator.prototype._execute.call(o, body.id, 'completed-job', { provider: 'claude' }, () => {});
        handle.done.then((res) => { delivered = res; });
        return response(200, { commands: await o.nodePoll(body.id, body.catalog, body.ack, body.commandSession) });
      }
      await tick(); // Let the worker's completion enter the real node outbox.
      await node.flush();
      await node.flush();
      return response(401, {}); // End the otherwise infinite loop deterministically.
    }, () => ({ done: Promise.resolve(success('completed answer')), cancel() {} }));
    await assert.rejects(node.start(), /refused the token/);
    assert.ok(batches[0].some((item) => item.done && item.done.text === 'completed answer'), 'The initial push must contain a completed result');
    assert.deepStrictEqual({ pushes, result: delivered && delivered.text }, { pushes: 2, result: 'completed answer' },
      `${failure} must leave the result available for a later successful push`);
    });
  }],
  [8, 'a poll connection reset preserves the remote job or stops its original worker', () => withHub(async (o) => {
    let polls = 0, hellos = 0, resets = 0, started = 0, cancelled = 0, hubResult, finishWorker, invalidatedWhileRunning = false;
    const node = fakeNode(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith('/hello')) { hellos++; return response(200, o.nodeHello(body)); }
      if (url.endsWith('/push')) { o.nodePush(body.id, body.items); return response(200, { ok: true }); }
      if (++polls === 1) {
        const handle = Orchestrator.prototype._execute.call(o, body.id, 'running-job', { provider: 'claude', prompt: 'work' }, () => {});
        handle.done.then((res) => {
          hubResult = res;
          // Capture the state when failover becomes possible, before the final
          // synthetic 401 ends the loop (and any later shutdown could cancel).
          invalidatedWhileRunning = !res.ok && cancelled === 0;
        });
        return response(200, { commands: await o.nodePoll(body.id, body.catalog, body.ack, body.commandSession) });
      }
      if (polls === 2) { resets++; throw new Error('Transient connection reset'); }
      finishWorker(success('answer after reconnect'));
      await tick();
      await node.flush();
      return response(401, {});
    }, () => {
      started++;
      return { done: new Promise((r) => { finishWorker = r; }), cancel() { cancelled++; finishWorker(stopped()); } };
    });
    await assert.rejects(node.start(), /refused the token/);
    await tick();
    assert.deepStrictEqual([started, resets], [1, 1], 'A running worker must encounter a real poll exception');
    assert.ok(!invalidatedWhileRunning,
      `The hub invalidated the job (${hubResult && hubResult.error}) while its original worker was still running`);
    assert.deepStrictEqual([hellos, cancelled, hubResult && hubResult.text], [1, 0, 'answer after reconnect'],
      'The same node session must finish its original job without a replacement hello');
  })],
  [1, 'synthesis completion also resumes workers waiting in another thread', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const a = fixtureRun(o);
    const waiting = o._newTask(a.run, { title: 'Waiting worker' }, { brief: 'Work' });
    const b = fixtureRun(o);
    b.run.synthesize = true;
    o._newTask(b.run, { status: 'done' }, { result: 'Worker output' });
    const writing = o._wrapUp(b.run);
    assert.strictEqual(b.run.status, 'synthesizing');
    o._pump(a.run);
    assert.strictEqual(waiting.status, 'queued');
    jobs[0].resolve(success('Final write-up'));
    await writing;
    await tick();
    assert.strictEqual(b.run.status, 'done');
    assert.strictEqual(waiting.status, 'running');
  })],
  [2, 'a retry refreshes transitive dependents and preserves unrelated completed work', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const { th, run } = fixtureRun(o, 'done');
    const a = o._newTask(run, { title: 'Build', status: 'done' }, { brief: 'Build', result: 'old build' });
    const independent = o._newTask(run, { title: 'Independent', status: 'done' }, { result: 'keep this result' });
    const b = o._newTask(run, { title: 'Review', dependsOn: [a.id, independent.id], status: 'done' }, { brief: 'Review', result: 'old review' });
    const c = o._newTask(run, { title: 'Report', dependsOn: [b.id], status: 'done' }, { brief: 'Report', result: 'old report' });
    b.report = 'old-review.md'; b.blocked = 2; b.session = { id: 'old-review-session' };
    b.handoff = { app: 'muse-app', report: 'old-handoff.md' };
    o.setBody(b, { handoff: 'old failure context' });
    assert.strictEqual(o.retryTask(a.id), a);
    assert.deepStrictEqual([b.status, o.body(b.id).result, c.status, o.body(c.id).result], ['queued', null, 'queued', null]);
    assert.deepStrictEqual([independent.status, o.body(independent.id).result], ['done', 'keep this result']);
    assert.deepStrictEqual([b.report, b.session, b.handoff, b.blocked, b.chars, o.body(b.id).handoff],
      [undefined, undefined, undefined, 0, 0, ''], 'Old v0.2 result pointers and continuation state must be cleared');
    o.flush();
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(config.HOME, 'tasks', `${b.id}.json`))).result, null);
    jobs[0].resolve(success('new build'));
    await tick();
    assert.match(jobs[1].job.prompt, /new build/);
    jobs[1].resolve(success('new review'));
    await tick();
    assert.match(jobs[2].job.prompt, /new review/);
    jobs[2].resolve(success('new report'));
    await tick();
    assert.strictEqual(jobs.length, 3, 'Only the affected workers should rerun');
    assert.strictEqual(o.messages(th.id).at(-1).text, 'new report');
  })],
  [2, 'an upstream retry also waits for an active app hand-off', () => withHub(async (o) => {
    deferredJobs(o);
    const { run } = fixtureRun(o);
    const a = o._newTask(run, { status: 'done' }, { result: 'original build' });
    const th = o.state.threads[run.threadId];
    o.cfg.connections = require('../src/connections').validateCatalog([{ id: 'muse-gui', name: 'Muse', kind: 'app', app: 'muse-app' }]);
    th.connections = ['muse-gui'];
    const originalContext = o.connectionContext.bind(o);
    o.connectionContext = () => ({ ...originalContext(), handoffs: { 'muse-app': { installed: true } } });
    const b = o._newTask(run, { dependsOn: [a.id], app: 'muse-app', connections: ['muse-gui'] }, { brief: 'Review this build' });
    o._pump(run);
    assert.strictEqual(b.status, 'handoff');
    assert.strictEqual(o.retryTask(a.id), null);
    assert.deepStrictEqual([a.status, o.body(a.id).result, b.status], ['done', 'original build', 'handoff']);
  })],
  [3, 'late worker, second-planner and synthesis callbacks cannot recreate v0.2 files', async () => {
    for (const stage of ['worker', 'second planner', 'synthesis']) await withHub(async (o) => {
      const jobs = deferredJobs(o);
      let th, run;
      if (stage === 'second planner') {
        th = o.createThread();
        ({ run } = o.sendMessage(th.id, 'Plan the work'));
        jobs[0].resolve(success('{invalid json'));
        await tick();
        assert.strictEqual(jobs.length, 2, 'A second planning attempt must be in flight');
      } else {
        ({ th, run } = fixtureRun(o));
        if (stage === 'synthesis') {
          run.synthesize = true;
          o._newTask(run, { status: 'done' }, { result: 'Completed work' });
          o._wrapUp(run);
          assert.strictEqual(run.status, 'synthesizing');
        } else {
          o._newTask(run, { title: 'Worker' }, { brief: 'Do work' });
          o._pump(run);
        }
      }
      const active = run.taskIds.find((id) => o.handles.has(id));
      assert.ok(active);
      o.handles.get(active).cancel = () => {}; // The provider can deliver late output after a stop request.
      const events = [];
      o.on('broadcast', (ev) => events.push(ev));
      o.deleteThread(th.id);
      // Deletion uses async filesystem calls. Finish those before injecting
      // late output, so we test recreation rather than filesystem scheduling.
      const removed = [path.join(config.HOME, 'threads', `${th.id}.json`),
        ...run.taskIds.flatMap((id) => ['json', 'jsonl'].map((ext) => path.join(config.HOME, 'tasks', `${id}.${ext}`)))];
      for (let n = 0; n < 200 && removed.some((file) => fs.existsSync(file)); n++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(removed.every((file) => !fs.existsSync(file)), 'Initial file deletion must finish');
      jobs.at(-1).emit({ t: 'text', text: 'Late provider output' });
      jobs.at(-1).resolve(success('Late completed output'.repeat(200)));
      await tick();
      o.flush();
      const deleted = events.findIndex((ev) => ev.type === 'thread-deleted');
      assert.ok(deleted >= 0);
      assert.deepStrictEqual(events.slice(deleted + 1).filter((ev) =>
        ['thread', 'run', 'task', 'message', 'event', 'notice'].includes(ev.type)), [], stage);
      assert.strictEqual(o.msgs.has(th.id), false, stage);
      assert.strictEqual(o.dirtyMsgs.has(th.id), false, stage);
      assert.strictEqual(fs.existsSync(path.join(config.HOME, 'threads', `${th.id}.json`)), false, stage);
      for (const id of run.taskIds) {
        assert.strictEqual(o.bodies.has(id), false, stage);
        assert.strictEqual(o.dirtyBodies.has(id), false, stage);
        for (const ext of ['json', 'jsonl']) assert.strictEqual(fs.existsSync(path.join(config.HOME, 'tasks', `${id}.${ext}`)), false, `${stage}: ${ext}`);
      }
    });
  }],
  [4, 'replacing a node clears obsolete commands before waking its old poll', () => withHub(async (o) => {
    const { id } = o.nodeHello({ name: 'test-node', catalog: {} });
    const old = o.machines.get(id);
    const poll = o.nodePoll(id);
    old.queue.push({ type: 'job', jobId: 'obsolete-job', job: {} });
    o.nodeHello({ name: 'test-node', catalog: {} });
    assert.deepStrictEqual(await poll, [], 'An old poll must not receive a replaced session\'s jobs');
  })],
  [2, 'an upstream retry cannot race with an active dependent worker', () => withHub(async (o) => {
    const jobs = deferredJobs(o);
    const { run } = fixtureRun(o);
    const a = o._newTask(run, { status: 'done' }, { result: 'original implementation' });
    const b = o._newTask(run, { dependsOn: [a.id] }, { brief: 'Review' });
    o._pump(run);
    assert.strictEqual(b.status, 'running');
    assert.strictEqual(o.retryTask(a.id), null);
    assert.deepStrictEqual([a.status, o.body(a.id).result, b.status, jobs.length], ['done', 'original implementation', 'running', 1]);
    jobs[0].resolve(success('Review finished'));
    await tick();
    assert.strictEqual(run.status, 'done');
  })],
  [5, 'an explicit user stop still cancels a local task without subscription failover', () => withHub(async (o) => {
    o.machines.get(o.hubId).catalog.local = {
      installed: true, authed: true, host: 'http://unused.invalid',
      models: { fast: 'tiny', balanced: 'tiny' }, efforts: ['low'],
    };
    o._execute = (machine, jobId, job, emit) => {
      assert.strictEqual(job.provider, 'local', 'A user stop must not start a fallback');
      return Orchestrator.prototype._execute.call(o, machine, jobId, job, emit);
    };
    const originalFetch = global.fetch;
    global.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    try {
      const { run } = fixtureRun(o);
      const task = o._newTask(run, { kind: 'writing', difficulty: 1, needsFiles: false }, { prompt: 'Write' });
      const finished = o._runTask(task);
      o.cancelTask(task.id);
      await finished;
      assert.deepStrictEqual([task.status, task.attempts.length, task.error], ['cancelled', 1, 'Stopped']);
    } finally { global.fetch = originalFetch; }
  })],
  [8, 'an unknown node session stops its workers before saying hello again', async () => {
    let polls = 0, hellos = 0, starts = 0, cancelled = 0, ended = false, endedBeforeHello = false;
    const acknowledgments = [];
    const node = fakeNode(async (url, opts) => {
      if (url.endsWith('/hello')) {
        hellos++;
        if (hellos === 2) endedBeforeHello = ended;
        return response(200, { id: `session-${hellos}`, hub: 'test-hub' });
      }
      if (url.endsWith('/push')) return response(200, { ok: true });
      acknowledgments.push(JSON.parse(opts.body).ack);
      if (++polls === 1 || polls === 3) return response(200, { commands: [{ type: 'job', seq: 1, jobId: `job-${polls}`, job: { provider: 'claude' } }] });
      return response(polls === 2 ? 410 : 401, {});
    }, () => {
      starts++;
      let resolve;
      return {
        done: new Promise((r) => { resolve = r; }),
        cancel() { cancelled++; queueMicrotask(() => { ended = true; resolve(stopped()); }); },
      };
    });
    await assert.rejects(node.start(), /refused the token/);
    assert.deepStrictEqual([hellos, starts, cancelled, endedBeforeHello], [2, 2, 2, true]);
    assert.deepStrictEqual(acknowledgments, [0, 1, 0, 1], 'A new session resets its command acknowledgment');
  }],
];

async function runReproductions() {
  console.log('  PROVIDER DISCOVERY\n');
  for (const [name, check] of providerDiscoveryChecks) {
    await check(); n++; console.log(`  ok  ${name}`);
  }
  config.ensureHome();
  console.log('  BUG REGRESSIONS\n');
  let failed = 0;
  for (const [issue, name, check] of reproductions) {
    try { await check(); console.log(`  ok  BUG #${issue}: ${name}`); }
    catch (e) {
      failed++;
      console.error(`  FAIL BUG #${issue}: ${name}\n    ${String(e.stack || e).replace(/\n/g, '\n    ')}`);
    }
  }
  console.log(`\n  ${n} existing checks passed; ${reproductions.length - failed}/${reproductions.length} bug checks passed; ${failed} bug checks failed\n`);
  if (failed) process.exitCode = 1;
}
runReproductions().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
  fs.rmSync(config.HOME, { recursive: true, force: true });
});
