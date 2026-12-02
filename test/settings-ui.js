'use strict';
// Offline dashboard checks. A tiny DOM boundary exercises the actual helpers;
// no browser, server, real user state or provider process is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const config = () => ({
  _revision: 'revision-a', defaultMachine: '', quality: 'balanced', access: 'edit',
  lead: { provider: 'auto', model: '', effort: '' }, editPolicy: 'single', connections: [],
  maxParallel: 4, taskTimeoutMin: 45, lean: true, disabledProviders: [],
  strengths: Object.fromEntries(['plan', 'code', 'review', 'research', 'writing', 'analysis', 'data', 'creative', 'quick'].map((k) => [k, { claude: 7, codex: 8, grok: 6, ...(k === 'plan' ? {} : { muse: 5 }) }])),
  claudeModels: { fast: 'fast', balanced: 'balanced', deep: 'deep', frontier: 'frontier' },
  local: { model: '', maxDifficulty: 2 }, muse: { enabled: false, model: '' },
  notify: { mac: true, ntfy: '' },
});
function harness() {
  let booting = true;
  const nodes = new Map(), lists = new Map(), events = {};
  const dummy = { addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, style: {} };
  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval() {}, clearInterval() {}, URLSearchParams, Map, Set, Date,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, matchMedia() { return { matches: false }; } },
    document: { querySelector: (s) => nodes.get(s) || (booting ? dummy : null), querySelectorAll: (s) => lists.get(s) || [], addEventListener: (name, fn) => { (events[name] ||= []).push(fn); } },
    confirm: () => false,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/workspace.js'), 'utf8'), context);
  vm.runInContext(source.slice(0, source.indexOf('(async function boot()')), context);
  booting = false;
  const run = (code) => vm.runInContext(code, context);
  context.fixtureConfig = config();
  run('S.config = clone(fixtureConfig); S.configDefaults = clone(fixtureConfig); S.profile = "Original profile"; S.hub = {id:"hub",name:"Test hub"}; S.machines = [{id:"hub",name:"Test hub",isHub:true,online:true,catalog:{local:{available:[{name:"hub-model",gb:2}]}}},{id:"remote",name:"Other Mac",online:true,catalog:{local:{available:[{name:"remote-model",gb:3}]}}}];');
  return { context, nodes, lists, events, run };
}
function field(value, extra = {}) { return { value: String(value), dataset: {}, ...extra }; }
function settingsFields(h) {
  const c = config();
  for (const [id, value] of Object.entries({ sMachine: '', sMax: 4, sTimeout: 45, sLocalModel: '', sLocalMax: 2, sMuseModel: '', sNtfy: '', sProfile: 'Original profile', sLead: 'auto', sLeadModel: '', sLeadEffort: '', sLeadAdvisor: '', sEditPolicy: 'single' })) h.nodes.set('#' + id, field(value));
  for (const [id, checked] of Object.entries({ sLean: true, sMuse: false, sNMac: true })) h.nodes.set('#' + id, field('', { checked }));
  h.nodes.set('[data-seg="quality"] button.on', { dataset: { v: 'balanced' } });
  h.nodes.set('[data-seg="access"] button.on', { dataset: { v: 'edit' } });
  h.nodes.set('.stabs button.on', { dataset: { id: 'general' } });
  h.lists.set('#sheet [data-cm]', Object.entries(c.claudeModels).map(([cm, value]) => field(value, { dataset: { cm } })));
  h.lists.set('#sheet [data-prov]', ['claude', 'codex', 'grok', 'local'].map((prov) => field('', { checked: true, dataset: { prov } })));
  h.nodes.set('#sheet', { innerHTML: '', scrollTop: 0 });
  h.nodes.set('#modal', { hidden: false });
  h.run('settingsEdit = {base:clone(S.config),draft:clone(S.config),profileBase:S.profile,profile:S.profile,tab:"general",expanded:[]}; modalKind="settings";');
}
function threadFields(h, value, notes = []) {
  for (const [id, key] of Object.entries({ tCwd: 'cwd', tMachine: 'machine', tAccess: 'access', tQuality: 'quality' })) h.nodes.set('#' + id, field(value[key] || '', { options: [{}] }));
  h.nodes.set('#tLead', field(value.lead ? value.lead.provider : '', { options: [{}], dataset: { setting: 'lead.provider' }, insertAdjacentElement(position, note) { notes.push(note.textContent); }, setAttribute() {}, closest() { return null; }, focus() {} }));
  h.nodes.set('#tLeadModel', field(value.lead ? value.lead.model : ''));
  h.nodes.set('#tLeadEffort', field(value.lead?.effort || ''));
  h.nodes.set('#tLeadEffortField', { hidden: !value.lead });
  h.nodes.set('#tLeadAdvisor', field(value.lead?.advisor || ''));
  h.nodes.set('#tLeadAdvisorField', { hidden: value.lead?.provider !== 'claude' });
  if (value.editPolicy !== undefined) h.nodes.set('#tEditPolicy', field(value.editPolicy, { options: [{}] }));
  h.nodes.set('#tLeadModelField', { hidden: !value.lead || value.lead.provider === 'auto' });
  h.nodes.set('#tLeadHelp', {});
  h.lists.set('#sheet [data-tk]', Object.entries(value.strengths || {}).flatMap(([tk, row]) => Object.entries(row).map(([tp, weight]) => field(weight, { dataset: { tk, tp } }))));
  h.lists.set('#sheet [data-setting]', [h.nodes.get('#tLead')]);
  h.nodes.set('#reviewThread', { hidden: true }); h.nodes.set('#threadRouting', { open: false }); h.nodes.set('#editMessage', {});
}
function connectionFields(h, rows) {
  h.nodes.set('#connectionList', {});
  h.nodes.set('#kName', field('')); h.nodes.set('#kValue', field('')); h.nodes.set('#keyMessage', {}); h.nodes.set('#keyList', {});
  h.lists.set('#sheet [data-connection-row]', rows.map((c) => ({ dataset: { connectionRow: c.id }, querySelectorAll() {
    return Object.entries(c).filter(([key]) => key !== 'id').map(([key, value]) => field(value, { type: key === 'enabled' ? 'checkbox' : 'text', checked: value, dataset: { connectionField: key } }));
  } })));
}
function connectionCheckFields(h, overrides = {}, saved = true) {
  settingsFields(h);
  h.context.checkFixture = { id: 'service', name: 'Service', kind: 'plugin', provider: 'codex', account: 'Work account', ...overrides };
  const row = plain(h.run('connectionMetadata(checkFixture)'));
  connectionFields(h, [row]); h.context.checkFixture = row;
  h.run(`S.config.connections=${saved ? '[clone(checkFixture)]' : '[]'}; settingsEdit.base=clone(S.config); settingsEdit.draft=clone(S.config); S.connections.connections=[{...checkFixture,status:"needs-check",fingerprint:"old-proof",message:"Prior status"}];`);
  h.nodes.set('#editMessage', {}); h.nodes.set('#reviewSettings', { hidden: true });
  h.nodes.set('#editSave', focusNode(h, { scrollIntoView() { h.context.scrolledToSave = true; } }));
  h.nodes.set('[data-connection-feedback="service"]', { hidden: true });
  h.lists.set('[data-act="connection-check"]', [{ dataset: { id: 'service' }, disabled: false }]);
  return row;
}
function clickAction(h, act, id) {
  const element = { dataset: { act, id }, closest(selector) { return selector === '[data-act]' ? this : null; } };
  return h.events.click[0]({ target: element, preventDefault() {}, stopPropagation() {} });
}
function scopedKeyFields(h) {
  const row = connectionCheckFields(h, { name: 'ElevenLabs personal', service: 'elevenlabs', kind: 'key', provider: '', keyRef: 'ELEVENLABS_KEY' });
  h.nodes.delete('#kName'); h.nodes.delete('#kValue');
  h.run('redrawSettings=()=>{};');
  clickAction(h, 'connection-key', row.id);
  h.nodes.set('#serviceKeyValue', field('', { dataset: { connectionId: row.id }, focus() {} }));
  return row;
}
function projectConnectionFields(h, ids, resources = {}) {
  h.nodes.set('#threadConnections', { open: false, insertAdjacentElement(position, note) { h.context.projectConnectionNote = note.innerHTML; } });
  h.lists.set('#sheet [data-project-connection]', ids.map((id) => field('', { checked: true, dataset: { projectConnection: id } })));
  h.lists.set('#sheet [data-project-resource]', Object.entries(resources).map(([id, value]) => field(value, { dataset: { projectResource: id } })));
}
function focusNode(h, extra = {}) {
  return { isConnected: true, disabled: false, focus() { h.context.document.activeElement = this; }, ...extra };
}
function classList() {
  const values = new Set();
  return { add: (name) => values.add(name), remove: (name) => values.delete(name), contains: (name) => values.has(name), toggle(name, on) { if (on === undefined) on = !values.has(name); if (on) values.add(name); else values.delete(name); return on; } };
}
function composerFields(h, tid = 'project-a') {
  h.nodes.set('#input', field('', { style: {}, scrollHeight: 30, focus() {} })); h.nodes.set('#send', {}); h.nodes.set('#attached', {});
  h.nodes.set('#detail', {}); h.nodes.set('#rail', { classList: classList() });
  h.nodes.set('#railBackdrop', { hidden: true }); h.nodes.set('#toggleRail', focusNode(h, { setAttribute() {} })); h.nodes.set('#closeRail', focusNode(h));
  h.nodes.set('#modal', { id: 'modal', hidden: true }); h.nodes.set('#viewer', { id: 'viewer', hidden: true }); h.nodes.set('#app', {});
  h.context.startingProject = tid;
  h.run('S.cur=startingProject; draw=()=>{globalThis.lastDrawSending=S.sending;}; loadThread=()=>{}; loadRecent=()=>{}; toast=(message)=>{globalThis.toastMessage=message;};');
}
function overlayNode(h, id, children = []) {
  const node = focusNode(h, { id, hidden: true, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }, querySelector() { return null; }, querySelectorAll() { return children; }, contains(value) { return value === this || children.includes(value); } });
  h.nodes.set('#' + id, node); return node;
}
const plain = (v) => JSON.parse(JSON.stringify(v));
let count = 0;
async function test(name, fn) { await fn(); count++; console.log('ok - ' + name); }

(async () => {
  await test('native PM advisor controls preserve defaults, explicit Off and whole-choice saves', () => {
    const h = harness(); settingsFields(h);
    h.run('S.machines=[{online:true,catalog:{claude:{installed:true,authed:true,advisorModels:{opus:["opus","fable"],fable:["fable"]}}}}]');
    h.nodes.get('#sLead').value = 'claude'; h.nodes.get('#sLeadModel').value = 'opus'; h.nodes.get('#sLeadAdvisor').value = 'fable';
    assert.deepEqual(plain(h.run('readLeadForm("s")')), {provider:'claude',model:'opus',effort:'',advisor:'fable'});
    assert.match(h.run('leadAdvisorOptions("claude","opus","fable")'), /value="fable" selected/);
    assert.match(h.run('leadAdvisorOptions("claude","fable","opus")'), /opus — unavailable for this PM/);
    h.nodes.get('#sLeadAdvisor').value = 'off'; assert.equal(h.run('readLeadForm("s").advisor'), 'off');
    h.nodes.get('#sLead').value = 'codex'; assert.equal(h.run('readLeadForm("s").advisor'), undefined);
    assert.match(h.run('leadFields("s",{provider:"codex",model:""})'), /id="sLeadAdvisorField" hidden/);
    assert.match(h.run('leadFields("s",{provider:"claude",model:"opus",advisor:"fable"})'), /PM advisor \(optional\)/);
  });
  await test('advisor drafts survive model/catalog changes and clear with provider changes', () => {
    const h=harness(); settingsFields(h);
    h.nodes.set('#sLeadModelField',{}); h.nodes.set('#sLeadHelp',{}); h.nodes.set('#sLeadEffortField',{}); h.nodes.set('#sLeadAdvisorField',{});
    h.nodes.get('#sLead').value='claude'; h.nodes.get('#sLeadModel').value='opus'; h.nodes.get('#sLeadAdvisor').value='fable';
    h.run('syncLeadModels()'); assert.equal(h.nodes.get('#sLeadAdvisor').value,'fable');
    assert.match(h.nodes.get('#sLeadAdvisor').innerHTML,/fable — unavailable for this PM/);
    h.nodes.get('#sLead').value='grok'; h.run('changeLeadProvider("s")');
    assert.equal(h.nodes.get('#sLeadAdvisor').value,''); assert.equal(h.nodes.get('#sLeadAdvisorField').hidden,true);
  });
  await test('changed settings contain only changed nested fields and omit revision metadata', () => {
    const h = harness();
    assert.deepEqual(plain(h.run('changedFields({quality:"balanced",local:{model:"a",maxDifficulty:2},_revision:"old"},{quality:"balanced",local:{model:"b",maxDifficulty:2},_revision:"new"})')), { local: { model: 'b' } });
    assert.equal(h.run('same({a:1,b:2},{b:2,a:1})'), true);
    assert.deepEqual(plain(h.run('mergeFields({local:{model:"a",maxDifficulty:2}},{local:{model:"b"}})')), { local: { model: 'b', maxDifficulty: 2 } });
  });
  await test('lead changes and rebases always replace the complete provider and model choice', () => {
    const h = harness();
    assert.deepEqual(plain(h.run('changedFields({lead:{provider:"claude",model:"old"}},{lead:{provider:"claude",model:"new"}})')), { lead: { provider: 'claude', model: 'new' } });
    assert.deepEqual(plain(h.run('changedFields({lead:{provider:"claude",model:""}},{lead:{provider:"codex",model:""}})')), { lead: { provider: 'codex', model: '' } });
    assert.deepEqual(plain(h.run('mergeFields({lead:{provider:"grok",model:"other"},quality:"max"},{lead:{provider:"auto",model:""}})')), { lead: { provider: 'auto', model: '' }, quality: 'max' });
    assert.deepEqual(plain(h.run('changedFields({}, {lead:null})')), {});
    assert.deepEqual(plain(h.run('changedFields({lead:null},{lead:{provider:"auto",model:""}})')), { lead: { provider: 'auto', model: '' } });
    assert.equal(h.run('mergeFields({lead:{provider:"claude",model:"old"}},{lead:null}).lead'), null);
  });
  await test('lead models combine online signed-in catalogs and preserve escaped unavailable choices', () => {
    const h = harness();
    h.run('S.machines=[{online:true,catalog:{codex:{installed:true,authed:true,models:{balanced:["b","a"],deep:"b"},effortsByModel:{extra:["high"]}}}},{online:true,catalog:{codex:{installed:true,authed:true,models:{balanced:"remote"}}}},{online:false,catalog:{codex:{installed:true,authed:true,models:{balanced:"offline"}}}},{online:true,catalog:{codex:{installed:true,authed:false,models:{balanced:"signed-out"}}}},{online:true,catalog:{codex:{installed:false,authed:true,models:{balanced:"missing-cli"}}}}];');
    assert.deepEqual(plain(h.run('leadModels("codex")')), ['a', 'b', 'extra', 'remote']);
    assert.match(h.run('leadModelOptions("codex","old<model")'), /value="old&lt;model" selected>old&lt;model — unavailable/);
    assert.match(h.run('leadModelOptions("codex","")'), /value="" selected>Provider default/);
  });
  await test('Gemini PM choices use advertised Google models and retain unavailable selections', () => {
    const h = harness();
    h.run('S.machines=[{online:true,catalog:{gemini:{installed:true,authed:true,models:{balanced:["gemini-4-argon-medium"]},effortsByModel:{"gemini-4-argon-medium":["medium"]}}}}];');
    assert.deepEqual(plain(h.run('leadModels("gemini")')), ['gemini-4-argon-medium']);
    assert.deepEqual(plain(h.run('leadEfforts("gemini","gemini-4-argon-medium")')), ['medium']);
    assert.match(h.run('leadFields("s",{provider:"gemini",model:"gemini-4-argon-medium",effort:"medium"},false)'), /value="gemini" selected/);
    assert.match(h.run('leadEffortOptions("gemini","gemini-4-argon-medium","high")'), /high — unavailable/);
    h.run('S.machines[0].online=false');
    assert.match(h.run('leadModelOptions("gemini","gemini-4-argon-medium")'), /gemini-4-argon-medium — unavailable/);
  });
  await test('manager effort choices use exact advertised model capabilities and retain unavailable saved choices', () => {
    const h = harness();
    h.run('S.machines=[{online:true,catalog:{codex:{installed:true,authed:true,models:{balanced:["model-a","model-b"]},efforts:["low","high"],effortsByModel:{"model-a":["none","minimal","high"],"model-b":[]}},grok:{installed:true,authed:true,efforts:["xhigh"]},muse:{installed:true,authed:true,efforts:["ultra"]}}},{online:false,catalog:{codex:{installed:true,authed:true,models:{balanced:"model-a"},efforts:["max"]}}},{online:true,catalog:{claude:{installed:true,authed:false,efforts:["max"]}}}];');
    assert.deepEqual(plain(h.run('leadEfforts("codex","model-a")')), ['none', 'minimal', 'high']);
    assert.deepEqual(plain(h.run('leadEfforts("codex","model-b")')), []);
    assert.deepEqual(plain(h.run('leadEfforts("codex","missing")')), []);
    assert.deepEqual(plain(h.run('leadEfforts("auto","")')), ['none', 'minimal', 'high', 'xhigh']);
    assert.match(h.run('leadEffortOptions("codex","model-a","saved<level")'), /value="saved&lt;level" selected>saved&lt;level — unavailable/);
  });
  await test('automatic model effort choices exclude overridden provider levels and keep genuine fallback capabilities', () => {
    const h = harness();
    h.run('S.machines=[{online:true,catalog:{codex:{installed:true,authed:true,models:{balanced:"model-a",deep:"model-b"},efforts:["low","high","max"],effortsByModel:{"model-a":["low"],"model-b":["high"],extra:["ultra"]}}}}];');
    assert.deepEqual(plain(h.run('leadEfforts("codex","")')), ['low', 'high']);
    assert.deepEqual(plain(h.run('leadEfforts("auto","")')), ['low', 'high']);
    assert.doesNotMatch(h.run('leadEffortOptions("codex","","")'), /value="(?:max|ultra)"/);
    assert.deepEqual(plain(h.run('leadEfforts("codex","extra")')), ['ultra']);
    assert.match(h.run('leadModelOptions("codex","extra")'), /value="extra" selected>extra/);
    h.run('delete S.machines[0].catalog.codex.effortsByModel["model-b"];');
    assert.deepEqual(plain(h.run('leadEfforts("codex","")')), ['low', 'high', 'max']);
    assert.deepEqual(plain(h.run('leadEfforts("codex","model-b")')), ['low', 'high', 'max']);
    h.run('S.machines[0].catalog.codex.models={}; S.machines[0].catalog.codex.effortsByModel={};');
    assert.deepEqual(plain(h.run('leadEfforts("codex","")')), ['low', 'high', 'max']);
  });
  await test('changing the manager model clears effort while catalog refresh preserves the chosen unavailable level', () => {
    const h = harness(); settingsFields(h);
    h.nodes.get('#sLead').value = 'codex'; h.nodes.get('#sLeadModel').value = 'old-model'; h.nodes.get('#sLeadEffort').value = 'high';
    h.nodes.set('#sLeadEffortField', {});
    h.run('S.machines=[]; syncLeadModels();');
    assert.equal(h.nodes.get('#sLeadEffort').value, 'high');
    assert.match(h.nodes.get('#sLeadEffort').innerHTML, /high — unavailable/);
    h.nodes.get('#sLeadModel').value = 'new-model';
    h.events.change[0]({ target: { id: 'sLeadModel', dataset: {} } });
    assert.deepEqual(plain(h.run('settingsEdit.draft.lead')), { provider: 'codex', model: 'new-model', effort: '' });
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, editPolicy: '', strengths: {} };
    threadFields(h, base); h.context.threadFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread"; S.config.lead={provider:"codex",model:"new-model",effort:"minimal"}; syncThreadDefaults();');
    assert.match(h.nodes.get('#tLead').options[0].textContent, /minimal reasoning/);
    assert.equal(h.run('readThreadForm().lead'), null);
    assert.equal(h.nodes.get('#tLeadEffortField').hidden, true);
  });
  await test('a legacy project manager choice opens unchanged and Save makes no phantom effort update', async () => {
    const h = harness(), legacy = { id: 'legacy', title: 'Legacy project', lead: { provider: 'codex', model: 'saved-model' } };
    threadFields(h, { ...legacy, editPolicy: '', strengths: {} }); h.context.legacy = legacy;
    h.run('S.threads.set(legacy.id,legacy); openModal=(kind,markup)=>{modalKind=kind;globalThis.markup=markup;}; threadModal("legacy");');
    assert.deepEqual(plain(h.run('threadEdit.base.lead')), { provider: 'codex', model: 'saved-model', effort: '' });
    assert.equal(h.run('editorDirty(threadEdit)'), false);
    assert.deepEqual(plain(h.run('changedFields(threadEdit.base,readThreadForm())')), {});
    assert.equal(h.run('S.threads.get("legacy").lead.effort'), undefined);
    let requests = 0; h.context.request = async () => { requests++; throw new Error('Unchanged legacy settings must not submit'); };
    h.run('api=request; closeModal=()=>{globalThis.closed=true;}; loadRecent=()=>{}; draw=()=>{};');
    await h.run('saveThreadSettings()');
    assert.equal(requests, 0); assert.equal(h.context.closed, true);
  });
  await test('app and project lead controls distinguish inheritance, Auto and strict models', () => {
    const h = harness();
    h.run('S.config.lead={provider:"codex",model:"saved-model"}; openModal=(kind,markup)=>{globalThis.markup=markup;}; updateEditorStatus=()=>{}; settingsModal();');
    assert.match(h.context.markup, /id="sLead"/);
    assert.match(h.context.markup, /value="codex" selected>ChatGPT/);
    assert.match(h.context.markup, /value="saved-model" selected>saved-model — unavailable/);
    assert.match(h.context.markup, /Project Manager stops instead of switching/);
    assert.match(h.context.markup, /Project Manager row applies when Project Manager is Auto/);
    h.run('S.threads.set("thread-a",{id:"thread-a"}); threadModal("thread-a");');
    assert.match(h.context.markup, /value="" selected>Use app default \(ChatGPT · saved-model\)/);
    assert.match(h.context.markup, /value="auto">Auto/);
    assert.match(h.context.markup, /id="tLeadModelField" hidden/);
    assert.match(h.context.markup, /Review latest settings/);
    assert.equal(h.run('threadEdit.draft.lead'), null);
  });
  await test('changing lead provider clears the previous model and Auto or inheritance clears hidden state', () => {
    const h = harness(); settingsFields(h);
    h.nodes.set('#sLeadModelField', {}); h.nodes.set('#sLeadHelp', {});
    h.nodes.get('#sLead').value = 'codex'; h.nodes.get('#sLeadModel').value = 'claude-model';
    h.run('changeLeadProvider("s")');
    assert.deepEqual(plain(h.run('settingsEdit.draft.lead')), { provider: 'codex', model: '', effort: '' });
    assert.equal(h.nodes.get('#sLeadModelField').hidden, false);
    h.nodes.get('#sLead').value = 'auto'; h.nodes.get('#sLeadModel').value = 'old-model';
    h.run('changeLeadProvider("s")');
    assert.deepEqual(plain(h.run('settingsEdit.draft.lead')), { provider: 'auto', model: '', effort: '' });
    assert.equal(h.nodes.get('#sLeadModelField').hidden, true);
    const base = { cwd: '', machine: '', access: '', quality: '', lead: { provider: 'grok', model: 'grok-model' }, strengths: {} };
    threadFields(h, base); h.context.threadFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread";');
    h.nodes.get('#tLead').value = ''; h.run('changeLeadProvider("t")');
    assert.equal(h.run('threadEdit.draft.lead'), null);
    assert.equal(h.nodes.get('#tLeadModel').value, '');
    assert.equal(h.nodes.get('#tLeadModelField').hidden, true);
  });
  await test('model catalog refresh retains a draft unavailable model and updates inherited lead label', () => {
    const h = harness();
    const draft = { lead: { provider: 'codex', model: 'kept-model', effort: '' }, strengths: {} };
    threadFields(h, draft); h.context.threadFixture = draft;
    h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread"; S.machines=[]; S.config.lead={provider:"grok",model:"new-default"}; syncLeadModels(); syncThreadDefaults();');
    assert.match(h.nodes.get('#tLeadModel').innerHTML, /value="kept-model" selected>kept-model — unavailable/);
    assert.equal(h.nodes.get('#tLead').options[0].textContent, 'Use app default (Grok · new-default)');
    assert.deepEqual(plain(h.run('readThreadForm().lead')), draft.lead);
  });
  await test('unavailable saved Macs remain selectable and are escaped', () => {
    const h = harness();
    const result = h.run('machineOptions("missing<mac")');
    assert.match(result, /value="missing&lt;mac" selected/);
    assert.match(result, /unavailable/);
    assert.match(h.run('machineOptions("any", true)'), /value="any" selected/);
  });
  await test('rendered settings use hub models only and preserve unavailable model choices', () => {
    const h = harness();
    h.run('S.config.local.model="saved-model"; openModal=(kind,markup)=>{globalThis.markup=markup;}; updateEditorStatus=()=>{}; settingsModal();');
    const result = h.context.markup;
    assert.match(result, /hub-model/); assert.doesNotMatch(result, /remote-model/);
    assert.match(result, /value="saved-model" selected/);
    assert.match(result, /id="executionOptions" >/);
    assert.match(result, /id="modelOptions" >/);
    assert.match(result, /maxlength="6000"/);
    assert.match(result, /Add and Remove save immediately/);
  });
  await test('reading an unchanged form retains hidden provider exclusions', () => {
    const h = harness(); settingsFields(h);
    h.run('settingsEdit.base.disabledProviders=["muse"]; settingsEdit.draft.disabledProviders=["muse"];');
    assert.deepEqual(plain(h.run('readSettingsForm().disabledProviders')), ['muse']);
    assert.deepEqual(plain(h.run('changedFields(settingsEdit.base,readSettingsForm())')), {});
  });
  await test('invalid empty numeric input is retained rather than silently changed to zero', () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '';
    assert.equal(h.run('readSettingsForm().maxParallel'), '');
  });
  await test('Unlimited limits roundtrip as null and can be restored to finite values', async () => {
    const h = harness(); settingsFields(h);
    h.nodes.set('#sMaxUnlimited', { checked: true }); h.nodes.set('#sTimeoutUnlimited', { checked: true });
    const calls = [];
    h.context.request = async (method, route, body) => {
      if (route === '/api/refresh') return {};
      calls.push(plain(body));
      return { ...config(), maxParallel: body.maxParallel, taskTimeoutMin: body.taskTimeoutMin, _revision: 'revision-' + calls.length };
    };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorMessage=()=>{}; syncLimitInputs();');
    assert.equal(h.nodes.get('#sMax').disabled, true); assert.equal(h.nodes.get('#sTimeout').required, false);
    await h.run('saveSettings()');
    assert.deepEqual(calls[0], { maxParallel: null, taskTimeoutMin: null, _revision: 'revision-a' });
    assert.equal(h.run('editorDirty(settingsEdit)'), false);
    h.nodes.get('#sMaxUnlimited').checked = false; h.nodes.get('#sTimeoutUnlimited').checked = false;
    h.events.change[0]({ target: { id: 'sMaxUnlimited', dataset: { limit: 'sMax' } } });
    assert.equal(h.nodes.get('#sMax').disabled, false); assert.equal(h.nodes.get('#sTimeout').required, true);
    await h.run('saveSettings()');
    assert.deepEqual(calls[1], { maxParallel: 4, taskTimeoutMin: 45, _revision: 'revision-1' });
    assert.match(h.run('limitField("sMax","maxParallel","Agents",null,12,4)'), /id="sMaxUnlimited"[^>]*checked/);
  });
  await test('editor policy defaults reset locally and project inheritance remains a saved empty override', async () => {
    const h = harness(); settingsFields(h);
    h.nodes.get('#sEditPolicy').value = 'manager'; h.nodes.get('#sProfile').value = 'Keep context';
    h.run('redrawSettings=()=>{}; editorMessage=()=>{}; resetSettings("general");');
    assert.equal(h.run('settingsEdit.draft.editPolicy'), 'single'); assert.equal(h.run('settingsEdit.profile'), 'Keep context');
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, editPolicy: 'manager', strengths: {} };
    threadFields(h, { ...base, editPolicy: '' }); h.context.threadFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread"; S.config.editPolicy="parallel"; syncThreadDefaults();');
    assert.match(h.nodes.get('#tEditPolicy').options[0].textContent, /All agents may edit/);
    let sent;
    h.context.request = async (method, route, body) => { sent = plain(body); return { ...base, id: 'thread-a', editPolicy: '' }; };
    h.run('api=request; draw=()=>{}; loadRecent=()=>{};');
    await h.run('saveThreadSettings()');
    assert.deepEqual(sent, { editPolicy: '' });
  });
  await test('Save sends a changed-only revision-guarded patch and reports refresh failure as saved', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6';
    const calls = [];
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body || {}) });
      if (route === '/api/config') return { ...config(), maxParallel: 6, _revision: 'revision-b' };
      if (route === '/api/refresh') throw new Error('offline recheck');
      throw new Error('Unexpected request');
    };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorMessage=(text)=>{globalThis.message=text;};');
    await h.run('saveSettings()');
    assert.deepEqual(calls[0].body, { maxParallel: 6, _revision: 'revision-a' });
    assert.deepEqual(calls.map((c) => c.route), ['/api/config', '/api/refresh']);
    assert.match(h.context.message, /Changes saved.*recheck failed/i);
    assert.equal(h.run('settingsEdit.base._revision'), 'revision-b');
    assert.equal(h.run('editorDirty(settingsEdit)'), false);
  });
  await test('global lead Save sends the entire choice with its revision and nothing unchanged', async () => {
    const h = harness(); settingsFields(h);
    h.run('settingsEdit.base.lead={provider:"claude",model:"before"}; settingsEdit.draft.lead=clone(settingsEdit.base.lead);');
    h.nodes.get('#sLead').value = 'claude'; h.nodes.get('#sLeadModel').value = 'after'; h.nodes.get('#sLeadEffort').value = 'high';
    const calls = [];
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body || {}) });
      return route === '/api/config' ? { ...config(), lead: { provider: 'claude', model: 'after', effort: 'high' }, _revision: 'revision-b' } : {};
    };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorMessage=()=>{};');
    await h.run('saveSettings()');
    assert.deepEqual(calls[0].body, { lead: { provider: 'claude', model: 'after', effort: 'high' }, _revision: 'revision-a' });
    assert.equal(h.run('editorDirty(settingsEdit)'), false);
  });
  await test('global conflict review preserves the entire lead draft and reports the newer saved choice', async () => {
    const h = harness(); settingsFields(h);
    h.run('settingsEdit.base.lead={provider:"claude",model:""}; settingsEdit.draft.lead=clone(settingsEdit.base.lead);');
    h.nodes.get('#sLead').value = 'codex'; h.nodes.get('#sLeadModel').value = '';
    const notes = [];
    h.nodes.get('#sLead').insertAdjacentElement = (position, note) => notes.push(note.textContent);
    h.context.document.createElement = () => ({});
    let calls = 0;
    h.context.request = async () => { calls++; return { config: { ...config(), lead: { provider: 'grok', model: 'other-model' }, quality: 'max', _revision: 'revision-b' }, profile: 'Original profile' }; };
    h.run('api=request; redrawSettings=()=>{}; editorMessage=()=>{};');
    await h.run('reviewLatestSettings()');
    assert.equal(calls, 1);
    assert.deepEqual(plain(h.run('settingsEdit.draft.lead')), { provider: 'codex', model: '', effort: '' });
    assert.equal(h.run('settingsEdit.draft.quality'), 'max');
    assert.equal(h.run('settingsEdit.base._revision'), 'revision-b');
    assert.deepEqual(notes, ['Saved elsewhere: Grok · other-model']);
    assert.equal(h.run('editorDirty(settingsEdit)'), true);
  });
  await test('global recommended defaults reset lead to Auto without saving or losing unrelated drafts', () => {
    const h = harness(); settingsFields(h);
    h.nodes.get('#sLead').value = 'codex'; h.nodes.get('#sLeadModel').value = 'saved-model'; h.nodes.get('#sProfile').value = 'Keep this profile';
    h.run('redrawSettings=()=>{}; editorMessage=()=>{}; resetSettings("general");');
    assert.deepEqual(plain(h.run('settingsEdit.draft.lead')), { provider: 'auto', model: '', effort: '' });
    assert.equal(h.run('settingsEdit.profile'), 'Keep this profile');
    assert.equal(h.run('settingsEdit.base._revision'), 'revision-a');
    assert.equal(h.run('editorDirty(settingsEdit)'), true);
  });
  await test('partial save preserves unsaved profile and reports that config already saved', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6'; h.nodes.get('#sProfile').value = 'My profile draft';
    const calls = [];
    h.context.request = async (method, route, body) => {
      calls.push({ route, body: plain(body || {}) });
      if (route === '/api/config') return { ...config(), maxParallel: 6, _revision: 'revision-b' };
      if (route === '/api/refresh') return {};
      throw Object.assign(new Error('Profile changed elsewhere'), { status: 409 });
    };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorError=(err,prefix)=>{globalThis.errorText=prefix+err.message;}; editorMessage=()=>{};');
    await h.run('saveSettings()');
    assert.deepEqual(calls.map((call) => call.route), ['/api/config', '/api/profile', '/api/refresh']);
    assert.equal(calls[1].body.expected, 'Original profile');
    assert.equal(h.run('settingsEdit.profile'), 'My profile draft');
    assert.equal(h.run('settingsEdit.base.maxParallel'), 6);
    assert.equal(h.run('editorDirty(settingsEdit)'), true);
    assert.match(h.context.errorText, /App settings saved\. Shared context was not saved/);
    assert.match(h.context.errorText, /Provider setup was rechecked/);
  });
  await test('partial save reports both profile and refresh failures without dropping the draft', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6'; h.nodes.get('#sProfile').value = 'My unsaved profile';
    const routes = [];
    h.context.request = async (method, route) => {
      routes.push(route);
      if (route === '/api/config') return { ...config(), maxParallel: 6, _revision: 'revision-b' };
      if (route === '/api/profile') throw Object.assign(new Error('Profile changed elsewhere'), { status: 409, fields: { text: 'A newer profile exists' } });
      throw new Error('Provider detection unavailable');
    };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorMessage=()=>{}; editorError=(err,prefix)=>{globalThis.savedError=err; globalThis.errorText=prefix+err.message;};');
    await h.run('saveSettings()');
    assert.deepEqual(routes, ['/api/config', '/api/profile', '/api/refresh']);
    assert.match(h.context.errorText, /App settings saved\. Shared context was not saved: Profile changed elsewhere/);
    assert.match(h.context.errorText, /Provider recheck also failed: Provider detection unavailable/);
    assert.equal(h.context.savedError.status, 409);
    assert.equal(h.run('settingsEdit.profile'), 'My unsaved profile');
    assert.equal(h.run('settingsEdit.base.maxParallel'), 6);
    assert.equal(h.run('editorDirty(settingsEdit)'), true);
    assert.equal(h.run('editorBusy()'), false);
  });
  await test('a second Save cannot duplicate an in-flight request', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6';
    let release, calls = 0;
    h.context.request = async (method, route) => { if (route === '/api/config') { calls++; return new Promise((resolve) => { release = resolve; }); } return {}; };
    h.run('api=request; redrawSettings=()=>{}; draw=()=>{}; editorMessage=()=>{};');
    const first = h.run('saveSettings()'); await h.run('saveSettings()');
    assert.equal(calls, 1);
    release({ ...config(), maxParallel: 6, _revision: 'revision-b' }); await first;
  });
  await test('reviewing latest settings locks edits until rebasing finishes, then unlocks before redraw', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6';
    h.lists.set('#sheet input, #sheet select, #sheet textarea, #sheet button', [h.nodes.get('#sMax'), h.nodes.get('#sProfile')]);
    let release;
    h.context.request = () => new Promise((resolve) => { release = resolve; });
    h.run('api=request; editorMessage=()=>{}; redrawSettings=()=>{if(editorBusy()) throw new Error("Redraw was locked"); globalThis.redrawn=true;};');
    const pending = h.run('reviewLatestSettings()');
    assert.equal(h.nodes.get('#sMax').disabled, true);
    assert.equal(h.nodes.get('#sProfile').disabled, true);
    assert.equal(h.run('editorBusy()'), true);
    release({ config: { ...config(), taskTimeoutMin: 60, _revision: 'revision-b' }, profile: 'Original profile' });
    await pending;
    assert.equal(h.context.redrawn, true);
    assert.equal(h.nodes.get('#sMax').disabled, false);
    assert.equal(h.run('settingsEdit.draft.maxParallel'), 6);
    assert.equal(h.run('settingsEdit.draft.taskTimeoutMin'), 60);
    assert.equal(h.run('settingsEdit.base._revision'), 'revision-b');
    assert.equal(h.run('editorBusy()'), false);
  });
  await test('failed conflict review unlocks the form and retains the draft', async () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sMax').value = '6';
    h.lists.set('#sheet input, #sheet select, #sheet textarea, #sheet button', [h.nodes.get('#sMax')]);
    h.context.request = async () => { throw new Error('Connection lost'); };
    h.run('api=request; editorMessage=()=>{}; editorError=(err)=>{globalThis.problem=err.message;};');
    await h.run('reviewLatestSettings()');
    assert.equal(h.nodes.get('#sMax').disabled, false);
    assert.equal(h.run('editorBusy()'), false);
    assert.equal(h.run('settingsEdit.draft.maxParallel'), 6);
    assert.equal(h.context.problem, 'Connection lost');
  });
  await test('modal transitions keep drafts and Close asks before discarding', () => {
    const h = harness(); settingsFields(h); h.nodes.get('#sProfile').value = 'Draft kept';
    h.run('openModal("news","News");');
    assert.equal(h.run('settingsEdit.profile'), 'Draft kept');
    h.run('modalKind="settings"; closeModal();');
    assert.equal(h.run('modalKind'), 'settings');
    h.context.confirm = () => true; h.run('closeModal();');
    assert.equal(h.run('settingsEdit'), null);
  });
  await test('project routing is sparse and clearing every override submits an empty map', async () => {
    const h = harness();
    for (const [id, value] of Object.entries({ tCwd: '', tMachine: '', tAccess: '', tQuality: '' })) h.nodes.set('#' + id, field(value));
    h.lists.set('#sheet [data-tk]', [field('', { dataset: { tk: 'code', tp: 'claude' } }), field('', { dataset: { tk: 'code', tp: 'codex' } })]);
    h.run('threadEdit={id:"thread-a",base:{cwd:"",machine:"",access:"",quality:"",strengths:{code:{claude:9}}},draft:{cwd:"",machine:"",access:"",quality:"",strengths:{code:{claude:9}}}}; modalKind="thread";');
    let sent;
    h.context.request = async (method, route, body) => { sent = plain(body); return { id: 'thread-a', cwd: '', machine: '', access: '', quality: '', strengths: {} }; };
    h.run('api=request; loadRecent=()=>{}; editorMessage=()=>{}; redrawThreadSettings=()=>{}; draw=()=>{};');
    await h.run('saveThreadSettings()'); assert.deepEqual(sent, { strengths: {}, expectedStrengths: { code: { claude: 9 } } });
  });
  await test('project lead Save uses a complete choice and baseline including inheritance and model-only edits', async () => {
    for (const [before, after] of [[null, { provider: 'auto', model: '', effort: '' }], [{ provider: 'codex', model: 'before', effort: '' }, { provider: 'codex', model: 'after', effort: '' }], [{ provider: 'grok', model: 'before', effort: '' }, null], [{ provider: 'codex', model: 'same-model', effort: 'low' }, { provider: 'codex', model: 'same-model', effort: 'high' }]]) {
      const h = harness();
      const base = { cwd: '', machine: '', access: '', quality: '', lead: before, strengths: {} };
      threadFields(h, { ...base, lead: after }); h.context.threadFixture = base;
      h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread";');
      let sent;
      h.context.request = async (method, route, body) => { sent = plain(body); return { ...base, id: 'thread-a', lead: after }; };
      h.run('api=request; loadRecent=()=>{}; editorMessage=()=>{}; redrawThreadSettings=()=>{}; draw=()=>{};');
      await h.run('saveThreadSettings()');
      assert.deepEqual(sent, { lead: after, expectedLead: before });
      assert.equal(h.run('editorDirty(threadEdit)'), false);
    }
  });
  await test('invalid project lead shows its field error and retains the draft for correction', async () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {} }, chosen = { provider: 'codex', model: 'saved-model', effort: '' }, notes = [];
    threadFields(h, { ...base, lead: chosen }, notes); h.context.threadFixture = base;
    h.context.document.createElement = () => ({});
    h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread";');
    h.context.request = async () => { throw Object.assign(new Error('Invalid lead'), { status: 400, fields: { lead: 'Choose a supported provider' } }); };
    h.run('api=request;');
    await h.run('saveThreadSettings()');
    assert.deepEqual(plain(h.run('threadEdit.draft.lead')), chosen);
    assert.deepEqual(notes, ['Choose a supported provider']);
    assert.equal(h.run('editorBusy()'), false);
    assert.equal(h.run('editorDirty(threadEdit)'), true);
    assert.equal(h.nodes.get('#reviewThread').hidden, true);
  });
  await test('stale project lead preserves whole choice or reset, reviews other edits, then needs guarded Save', async () => {
    for (const chosen of [{ provider: 'codex', model: '', effort: '' }, { provider: 'auto', model: '', effort: '' }, null]) {
      const h = harness(), notes = [];
      const base = { cwd: '/old', machine: '', access: '', quality: '', lead: { provider: 'claude', model: '', effort: '' }, strengths: {} };
      const latest = { ...base, id: 'thread-a', machine: 'remote', lead: { provider: 'grok', model: 'new-model', effort: '' }, strengths: { code: { codex: 9 } } };
      const draft = { ...base, cwd: '/mine', lead: chosen };
      threadFields(h, draft, notes); h.context.threadFixture = base;
      h.context.document.createElement = () => ({});
      h.run('threadEdit={id:"thread-a",base:clone(threadFixture),draft:clone(threadFixture)}; modalKind="thread";');
      const calls = [];
      h.context.request = async (method, route, body) => {
        calls.push({ method, body: plain(body || {}) });
        if (method === 'GET') return { thread: latest };
        if (calls.length === 1) throw Object.assign(new Error('Lead changed elsewhere'), { status: 409, fields: { lead: 'Review the latest lead choice' } });
        return { ...latest, ...plain(body) };
      };
      h.context.renderDraft = (value) => threadFields(h, value, notes);
      h.run('api=request; loadRecent=()=>{}; draw=()=>{}; redrawThreadSettings=()=>{renderDraft(clone(threadEdit.draft));};');
      await h.run('saveThreadSettings()');
      assert.deepEqual(calls[0].body, { cwd: '/mine', lead: chosen, expectedLead: base.lead });
      assert.deepEqual(plain(h.run('threadEdit.draft.lead')), chosen);
      assert.equal(h.run('threadEdit.conflict'), true);
      await h.run('reviewLatestThreadSettings()');
      assert.deepEqual(calls.map((call) => call.method), ['PATCH', 'GET']);
      assert.deepEqual(plain(h.run('threadEdit.draft.lead')), chosen);
      assert.equal(h.run('threadEdit.draft.cwd'), '/mine');
      assert.equal(h.run('threadEdit.draft.machine'), 'remote');
      assert.deepEqual(plain(h.run('threadEdit.draft.strengths')), latest.strengths);
      assert.ok(notes.includes('Saved elsewhere: Grok · new-model'));
      await h.run('saveThreadSettings()');
      assert.deepEqual(calls[2].body, { cwd: '/mine', lead: chosen, expectedLead: latest.lead });
      assert.equal(h.run('editorDirty(threadEdit)'), false);
    }
  });
  await test('rebasing routing keeps concurrent cells and honors explicit cell resets', () => {
    const h = harness();
    assert.deepEqual(plain(h.run('rebaseStrengths({code:{claude:6,grok:3},writing:{codex:8}},{code:{claude:9},writing:{codex:8}},{code:{claude:7,grok:5,codex:4},writing:{codex:2},analysis:{claude:8}})')),
      { code: { claude: 9, codex: 4 }, writing: { codex: 2 }, analysis: { claude: 8 } });
    assert.deepEqual(plain(h.run('rebaseStrengths({code:{claude:6}}, {}, {code:{claude:8,codex:4}})')), { code: { codex: 4 } });
  });
  await test('stale project routing preserves the draft, reviews latest cells, then requires an explicit guarded Save', async () => {
    const h = harness();
    const base = { cwd: '/old', machine: '', access: '', quality: '', lead: null, strengths: { code: { claude: 6, grok: 3 }, writing: { codex: 8 } } };
    const draft = { ...base, cwd: '/mine', strengths: { code: { claude: 9 }, writing: { codex: 8 } } };
    const latest = { id: 'thread-a', ...base, cwd: '/other', machine: 'remote', quality: 'max', lead: { provider: 'codex', model: 'new-lead', effort: '' }, strengths: { code: { claude: 7, grok: 5, codex: 4 }, writing: { codex: 2 }, analysis: { claude: 8 } } };
    const notes = [];
    const fillForm = (value) => {
      for (const [id, key] of Object.entries({ tCwd: 'cwd', tMachine: 'machine', tAccess: 'access', tQuality: 'quality' })) h.nodes.set('#' + id, field(value[key]));
      const inputs = [];
      for (const [tk, row] of Object.entries(config().strengths)) for (const tp of Object.keys(row)) inputs.push(field((value.strengths[tk] || {})[tp] ?? '', { dataset: { tk, tp }, insertAdjacentElement(position, note) { notes.push(note.textContent); } }));
      h.lists.set('#sheet [data-tk]', inputs);
      h.nodes.set('#reviewThread', { hidden: true }); h.nodes.set('#threadRouting', { open: false }); h.nodes.set('#editMessage', {});
    };
    fillForm(draft);
    h.context.baseFixture = base; h.context.draftFixture = draft;
    h.context.document.createElement = () => ({});
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(draftFixture)}; modalKind="thread";');
    const calls = [];
    let firstPatch = true;
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body || {}) });
      if (method === 'GET') return { thread: latest };
      if (firstPatch) { firstPatch = false; throw Object.assign(new Error('Project routing changed elsewhere'), { status: 409, fields: { strengths: 'Review latest routing' } }); }
      return { ...latest, ...plain(body) };
    };
    h.context.renderDraft = fillForm;
    h.run('api=request; loadRecent=()=>{}; draw=()=>{}; redrawThreadSettings=()=>{renderDraft(clone(threadEdit.draft));};');
    await h.run('saveThreadSettings()');
    assert.deepEqual(calls[0].body.expectedStrengths, base.strengths);
    assert.equal(h.nodes.get('#reviewThread').hidden, false);
    assert.equal(h.run('threadEdit.conflict'), true);
    assert.deepEqual(plain(h.run('threadEdit.draft')), draft);
    await h.run('reviewLatestThreadSettings()');
    assert.deepEqual(calls.map((call) => call.method), ['PATCH', 'GET']);
    assert.deepEqual(plain(h.run('threadEdit.base.strengths')), latest.strengths);
    const merged = { code: { claude: 9, codex: 4 }, writing: { codex: 2 }, analysis: { claude: 8 } };
    assert.deepEqual(plain(h.run('threadEdit.draft.strengths')), merged);
    assert.equal(h.run('threadEdit.draft.cwd'), '/mine');
    assert.equal(h.run('threadEdit.draft.machine'), 'remote');
    assert.deepEqual(plain(h.run('threadEdit.draft.lead')), latest.lead);
    assert.equal(h.run('threadEdit.conflict'), false);
    assert.ok(notes.includes('Saved elsewhere: 7'));
    assert.ok(notes.includes('Saved elsewhere: 5'));
    await h.run('saveThreadSettings()');
    assert.deepEqual(calls[2].body, { cwd: '/mine', strengths: merged, expectedStrengths: latest.strengths });
    assert.equal(h.run('editorDirty(threadEdit)'), false);
  });
  await test('project Save closes, focuses the stable header button and keeps normalized server values', async () => {
    const h = harness();
    const opener = focusNode(h); h.context.document.activeElement = opener;
    const headerButton = focusNode(h); h.nodes.set('#threadSettings', headerButton);
    overlayNode(h, 'modal'); h.run('showOverlay("modal", "Project settings")');
    for (const [id, value] of Object.entries({ tCwd: '/draft-folder', tMachine: '', tAccess: '', tQuality: '' })) h.nodes.set('#' + id, field(value));
    h.run('threadEdit={id:"thread-a",base:{cwd:"",machine:"",access:"",quality:"",strengths:{}},draft:{cwd:"",machine:"",access:"",quality:"",strengths:{}}}; modalKind="thread";');
    h.context.request = async () => ({ id: 'thread-a', title: 'Server title', cwd: '/normalized-folder', machine: 'hub', access: 'edit', quality: 'balanced', strengths: { code: { claude: 8 } } });
    h.run('api=request; loadRecent=()=>{}; draw=()=>{};');
    await h.run('saveThreadSettings()');
    assert.equal(h.run('S.threads.get("thread-a").title'), 'Server title');
    assert.equal(h.run('S.threads.get("thread-a").cwd'), '/normalized-folder');
    assert.equal(h.run('threadEdit'), null);
    assert.equal(h.run('modalKind'), null);
    assert.equal(h.nodes.get('#modal').hidden, true);
    assert.equal(h.context.document.activeElement, headerButton);
  });
  await test('unchanged project Save stays enabled and closes without a request', async () => {
    const h = harness(), base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {} };
    threadFields(h, base); h.context.baseFixture = base;
    h.nodes.set('#modal', { hidden: false }); h.nodes.set('#editSave', { disabled: true });
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread"; api=()=>{throw new Error("Unexpected request");}; loadRecent=()=>{}; draw=()=>{}; updateEditorStatus();');
    assert.equal(h.nodes.get('#editSave').disabled, false);
    await h.run('saveThreadSettings()');
    assert.equal(h.run('threadEdit'), null); assert.equal(h.nodes.get('#modal').hidden, true);
  });
  await test('project Save waits for confirmation, preserves a failed draft and closes after retry', async () => {
    const h = harness(), base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {} };
    threadFields(h, { ...base, cwd: '/draft' }); h.context.baseFixture = base;
    h.nodes.set('#modal', { hidden: false }); h.nodes.set('#editSave', { disabled: false });
    let fail, calls = 0;
    h.context.request = () => { calls++; return new Promise((resolve, reject) => { fail = reject; }); };
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread"; api=request; loadRecent=()=>{}; draw=()=>{};');
    const saving = h.run('saveThreadSettings()');
    assert.equal(h.nodes.get('#modal').hidden, false); assert.equal(h.nodes.get('#editSave').disabled, true);
    await h.run('saveThreadSettings()'); assert.equal(calls, 1);
    fail(new Error('Connection lost')); await saving;
    assert.equal(h.run('modalKind'), 'thread'); assert.equal(h.nodes.get('#modal').hidden, false);
    assert.equal(h.run('threadEdit.draft.cwd'), '/draft'); assert.equal(h.nodes.get('#editSave').disabled, false);
    assert.match(h.nodes.get('#editMessage').textContent, /Connection lost/);
    h.context.request = async () => ({ ...base, id: 'thread-a', cwd: '/draft' }); h.run('api=request');
    await h.run('saveThreadSettings()');
    assert.equal(h.run('threadEdit'), null); assert.equal(h.nodes.get('#modal').hidden, true);
  });
  await test('quality has an explicit follow-default choice and restart binds reviewed impact', () => {
    assert.match(html, /data-q=""/);
    const h = harness();
    h.run('openModal=(kind,markup)=>{globalThis.markup=markup;}; restartModal({running:1,waiting:1,interruptedRuns:[{title:"Pending work",status:"waiting"}],handoffs:1,revision:"impact-a"});');
    assert.match(h.context.markup, /data-revision="impact-a"/);
    assert.match(h.context.markup, /Pending work/);
    assert.match(h.context.markup, /work that will be interrupted/);
    assert.match(source, /impactRevision: el.dataset.revision/);
  });
  await test('Add a Mac explains worker installer choices and renders a join command without relying on PATH', async () => {
    const h = harness(), calls = [];
    h.context.request = async (method, route) => { calls.push({ method, route }); return { url: 'http://hub.test:7717/#token=example-token', lan: true }; };
    h.run('api=request; openModal=(kind,markup)=>{globalThis.markup=markup;};'); await h.run('shareModal()');
    assert.deepEqual(calls, [{ method: 'GET', route: '/api/share' }]);
    assert.match(h.context.markup, /choose <b>No<\/b> for <b>Start at login<\/b> and <b>Start the dashboard now<\/b>/);
    assert.match(h.context.markup, /join your existing hub/);
    assert.match(h.context.markup, /<code id="shareJoin">~\/\.local\/bin\/switchboard join &quot;http:\/\/hub.test:7717\/#token=example-token&quot;<\/code>/);
    assert.match(h.context.markup, /Keep that Terminal open/);
  });
  await test('making a new link updates the full join command and Copy uses that exact command', async () => {
    const h = harness(), copied = [], calls = [];
    h.nodes.set('#shareUrl', {}); h.nodes.set('#shareJoin', {});
    h.context.request = async (method, route) => { calls.push({ method, route }); return { url: 'http://hub.test:7717/#token=replacement-token' }; };
    h.context.copy = async (text) => { copied.push(text); return true; }; h.context.confirm = () => true;
    h.run('api=request; copyText=copy; toast=()=>{};');
    const action = (name, extra = {}) => ({ dataset: { act: name }, closest(selector) { return selector === '[data-act]' ? this : null; }, ...extra });
    await h.events.click[0]({ target: action('new-link') });
    const command = '~/.local/bin/switchboard join "http://hub.test:7717/#token=replacement-token"';
    assert.equal(h.nodes.get('#shareJoin').textContent, command);
    await h.events.click[0]({ target: action('copy', { parentElement: { querySelector() { return h.nodes.get('#shareJoin'); } } }) });
    assert.deepEqual(copied, [command]); assert.deepEqual(calls, [{ method: 'POST', route: '/api/token' }]);
  });
  await test('connection metadata strips diagnostic fields and secret-like extras before config saving', () => {
    const h = harness();
    const row = plain(h.run('connectionMetadata({id:"service",name:"Service",kind:"key",keyRef:"SERVICE_API_KEY",status:"ready",fingerprint:"proof",value:"private-key",token:"private-token"})'));
    assert.deepEqual(row, { id: 'service', name: 'Service', service: '', kind: 'key', keyRef: 'SERVICE_API_KEY', account: '', machine: 'hub', provider: '', command: '', app: '', setup: '', enabled: true });
  });
  await test('connection cards distinguish unsaved setup, current checks and disabled connections', () => {
    const h = harness();
    h.run('globalThis.row=connectionMetadata({id:"service",name:"Service",kind:"key",keyRef:"SERVICE_API_KEY"}); S.config.connections=[row]; S.connections.connections=[{...row,status:"ready",message:"Saved only",fingerprint:"current",checkedAt:123}]; settingsEdit={expanded:[]};');
    assert.equal(h.run('connectionState(row).label'), 'Setup ready');
    assert.equal(h.run('connectionState({...row,name:"Changed"}).label'), 'Unsaved setup');
    assert.match(h.run('connectionCard({...row,name:"<New>"},0)'), /&lt;New&gt;/);
    const draftCard = h.run('connectionCard({...row,name:"Changed"},0)');
    assert.doesNotMatch(draftCard, /data-act="connection-check"[^>]*disabled/);
    assert.doesNotMatch(draftCard, /connection-confirm|Confirm I completed setup/);
    assert.match(h.run('connectionCard(connectionMetadata({id:"muse",name:"Muse",kind:"app",app:"muse-app"}),0)'), /does not create unattended automation/);
    h.run('row.enabled=false; S.config.connections=[row];');
    assert.equal(h.run('connectionState(row).label'), 'Disabled');
  });
  await test('connection machine choices preserve an unavailable saved Mac', () => {
    const h = harness();
    assert.match(h.run('connectionMachineOptions("missing-mac")'), /value="missing-mac" selected>missing-mac — unavailable/);
    assert.match(h.run('connectionMachineOptions("hub")'), /value="hub" selected>Test hub — main computer/);
  });
  await test('connections report an unreadable key store even before any connection is registered', () => {
    const h = harness();
    h.run('settingsEdit={draft:{connections:[]},expanded:[]}; S.connections={connections:[],discovered:[],keyError:"Saved keys cannot be read. Repair keys.json on the hub."};');
    assert.match(h.run('connectionsPane({connections:[]})'), /id="connectionKeyError"[^>]*>Saved keys cannot be read/);
  });
  await test('connection form captures metadata and keeps typed key values outside config through redraw', () => {
    const h = harness(); settingsFields(h);
    const row = plain(h.run('connectionMetadata({id:"service",name:"Service",kind:"key",keyRef:"SERVICE_API_KEY"})'));
    connectionFields(h, [row]); h.nodes.get('#kName').value = 'SERVICE_API_KEY'; h.nodes.get('#kValue').value = 'unsaved-secret';
    h.run('captureModalDraft()');
    assert.deepEqual(plain(h.run('settingsEdit.draft.connections')), [row]);
    assert.equal(h.run('settingsEdit.keyDraft.value'), 'unsaved-secret');
    assert.doesNotMatch(h.run('JSON.stringify(settingsEdit.draft)'), /unsaved-secret/);
    h.run('openModal=(kind,markup)=>{globalThis.markup=markup;};');
    h.run('redrawSettings()');
    assert.doesNotMatch(h.context.markup, /unsaved-secret/);
    assert.equal(h.nodes.get('#kValue').value, 'unsaved-secret');
    assert.equal(h.run('pendingSecret(settingsEdit)'), true);
  });
  await test('service-first connections expose only scoped key entry and retain legacy key removal', () => {
    const h = harness(), row = scopedKeyFields(h);
    h.run('S.keys=["ELEVENLABS_KEY","LEGACY_KEY"];');
    const markup = h.run('connectionsPane(settingsEdit.draft)');
    assert.ok(markup.indexOf('>Service</label>') < markup.indexOf('>Access method</label>'));
    assert.match(markup, /Test service access/); assert.match(markup, /New key for ElevenLabs personal/);
    assert.match(markup, /data-act="key-del" data-id="LEGACY_KEY"/);
    assert.doesNotMatch(markup, /id="kName"|id="kValue"|data-act="key-add"/);
    assert.equal(h.run('settingsEdit.keyDraft.connectionId'), row.id);
    assert.equal(h.run('settingsEdit.keyDraft.name'), 'ELEVENLABS_KEY');
  });
  await test('a named service key replacement sends only its captured fingerprint and clears the secret after success', async () => {
    const h = harness(), row = scopedKeyFields(h), calls = [];
    h.nodes.get('#serviceKeyValue').value = 'synthetic-replacement';
    h.nodes.get('#sMax').value = '7';
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body) });
      return { keys: ['ELEVENLABS_KEY'], connections: [{ ...row, status: 'ready', fingerprint: 'new-proof', message: 'Key stored' }] };
    };
    h.run('api=request'); await clickAction(h, 'connection-key-save', row.id);
    assert.deepEqual(calls, [{ method: 'PUT', route: '/api/connections/service/key', body: { expectedFingerprint: 'old-proof', value: 'synthetic-replacement' } }]);
    assert.equal(h.nodes.get('#serviceKeyValue').value, ''); assert.equal(h.run('pendingSecret(settingsEdit)'), false);
    assert.equal(h.run('settingsEdit.draft.maxParallel'), 7);
    assert.doesNotMatch(h.run('JSON.stringify(settingsEdit.draft)'), /synthetic-replacement/);
  });
  await test('empty scoped key entry never deletes and a rejected replacement keeps the bound draft', async () => {
    const h = harness(), row = scopedKeyFields(h), calls = [];
    h.context.request = async (method, route, body) => { calls.push({ method, route, body: plain(body) }); throw Object.assign(new Error('Use the main computer'), { status: 403 }); };
    h.run('api=request'); await clickAction(h, 'connection-key-save', row.id); assert.equal(calls.length, 0);
    h.nodes.get('#serviceKeyValue').value = 'synthetic-not-saved'; await clickAction(h, 'connection-key-save', row.id);
    assert.equal(calls.length, 1); assert.equal(h.run('settingsEdit.keyDraft.value'), 'synthetic-not-saved');
    assert.equal(h.run('settingsEdit.keyDraft.fingerprint'), 'old-proof');
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /was not changed/);
  });
  await test('a fresh key fingerprint cannot silently replace the proof captured when entry began', async () => {
    const h = harness(), row = scopedKeyFields(h); let calls = 0;
    h.nodes.get('#serviceKeyValue').value = 'synthetic-stale-proof';
    h.run('S.connections.connections[0].fingerprint="rotated-proof";');
    h.context.request = async () => { calls++; }; h.run('api=request');
    await clickAction(h, 'connection-key-save', row.id);
    assert.equal(calls, 0); assert.equal(h.run('settingsEdit.keyDraft.fingerprint'), 'old-proof');
    assert.equal(h.run('settingsEdit.keyDraft.value'), 'synthetic-stale-proof');
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /changed after key entry began/);
  });
  await test('shared key replacement names every affected connection and requires explicit confirmation', async () => {
    const h = harness(), row = scopedKeyFields(h), questions = [], calls = [];
    const shared = { ...row, id: 'other-service', name: 'Second account' };
    connectionFields(h, [row, shared]); h.nodes.delete('#kName'); h.nodes.delete('#kValue');
    h.context.sharedRow = shared; h.run('S.config.connections.push(sharedRow); settingsEdit.base=clone(S.config);');
    h.nodes.get('#serviceKeyValue').value = 'synthetic-shared';
    h.context.confirm = text => { questions.push(text); return false; };
    h.context.request = async (method, route, body) => { calls.push({ method, route, body: plain(body) }); return { keys: ['ELEVENLABS_KEY'], connections: [{ ...row, status: 'ready', fingerprint: 'new-proof' }, shared] }; };
    h.run('api=request'); await clickAction(h, 'connection-key-save', row.id);
    assert.equal(calls.length, 0); assert.match(questions[0], /ElevenLabs personal, Second account/);
    assert.equal(h.run('settingsEdit.keyDraft.value'), 'synthetic-shared');
    h.context.confirm = () => true; await clickAction(h, 'connection-key-save', row.id);
    assert.equal(calls.length, 1); assert.equal(calls[0].body.expectedFingerprint, 'old-proof');
  });
  await test('remote destination changes cannot rebind a pending key during capture or explicit conflict review', async () => {
    const h = harness(), row = scopedKeyFields(h), calls = [];
    h.nodes.get('#serviceKeyValue').value = 'synthetic-bound-secret'; h.run('captureModalDraft()');
    const binding = plain(h.run('settingsEdit.keyDraft'));
    const changed = { ...row, account: 'Different account', keyRef: 'OTHER_SERVICE_KEY' };
    h.context.latest = { ...config(), connections: [changed], _revision: 'remote-new' };
    h.run('receiveConfig(latest)');
    assert.deepEqual(plain(h.run('settingsEdit.draft.connections')), [row]);
    assert.deepEqual(plain(h.run('settingsEdit.keyDraft')), binding);
    assert.equal(h.nodes.get('#reviewSettings').hidden, false);
    h.context.request = async (method, route) => { calls.push({ method, route }); return { config: h.context.latest, profile: 'Original profile' }; };
    h.context.renderRows = rows => { connectionFields(h, plain(rows)); h.nodes.delete('#kName'); h.nodes.delete('#kValue'); };
    h.context.newRow = changed;
    h.run('api=request; redrawSettings=()=>renderRows(settingsEdit.draft.connections); S.connections.connections=[{...newRow,status:"ready",fingerprint:"new-proof"}];');
    await h.run('reviewLatestSettings()');
    assert.deepEqual(plain(h.run('settingsEdit.draft.connections')), [changed]);
    await clickAction(h, 'connection-key-save', row.id);
    assert.deepEqual(calls, [{ method: 'GET', route: '/api/state' }]);
    assert.deepEqual(plain(h.run('settingsEdit.keyDraft')), binding);
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /changed after key entry began/);
  });
  await test('removing a connection with a pending key requires discard and clears only the draft secret', async () => {
    const h = harness(), row = scopedKeyFields(h), questions = [];
    h.nodes.get('#serviceKeyValue').value = 'synthetic-discard';
    h.context.confirm = text => { questions.push(text); return false; };
    await clickAction(h, 'connection-remove', row.id);
    assert.match(questions[0], /Discard the unsaved service key/);
    assert.equal(h.run('settingsEdit.draft.connections.length'), 1); assert.equal(h.run('pendingSecret(settingsEdit)'), true);
    h.context.confirm = () => true; await clickAction(h, 'connection-remove', row.id);
    assert.equal(h.run('settingsEdit.draft.connections.length'), 0); assert.equal(h.run('settingsEdit.keyDraft'), null);
    assert.equal(h.run('S.config.connections.length'), 1);
  });
  await test('reviewing a removed connection or changed access method keeps a visible cancel action for its pending key', async () => {
    for (const removed of [false, true]) {
    const h = harness(), row = scopedKeyFields(h);
    h.nodes.get('#serviceKeyValue').value = 'synthetic-orphan'; h.run('captureModalDraft()');
    const connections = removed ? [] : [{ ...row, kind: 'plugin', provider: 'codex' }];
    h.context.request = async () => ({ config: { ...config(), connections, _revision: 'removed-or-changed' }, profile: 'Original profile' });
    h.run('api=request'); await h.run('reviewLatestSettings()');
    assert.deepEqual(plain(h.run('settingsEdit.draft.connections')), connections); assert.equal(h.run('pendingSecret(settingsEdit)'), true);
    h.nodes.delete('#serviceKeyValue'); connectionFields(h, connections); h.nodes.delete('#kName'); h.nodes.delete('#kValue');
    h.run('openModal=(kind,markup)=>{globalThis.markup=markup;}; settingsModal();');
    assert.match(h.context.markup, /A service key entry is not saved/);
    assert.ok(h.context.markup.indexOf('data-act="connection-key-cancel"') < h.context.markup.indexOf('data-pane="general"'));
    assert.doesNotMatch(h.context.markup, /synthetic-orphan/);
    await clickAction(h, 'connection-key-cancel'); assert.equal(h.run('settingsEdit.keyDraft'), null);
    }
  });
  await test('connection rebasing retains independent additions and replaces whole edited records', () => {
    const h = harness();
    assert.deepEqual(plain(h.run('rebaseConnections([{id:"a",name:"Old",provider:"claude"},{id:"b",name:"Remove"}], [{id:"a",name:"Mine",provider:"codex"}], [{id:"a",name:"Other",provider:"grok"},{id:"b",name:"Other remove"},{id:"c",name:"New elsewhere"}])')),
      [{ id: 'a', name: 'Mine', provider: 'codex' }, { id: 'c', name: 'New elsewhere' }]);
    assert.match(h.run('connectionReview([{id:"a",name:"Old"}], [{id:"a",name:"Mine"}], [{id:"a",name:"Other"}])'), /Other/);
    assert.match(h.run('connectionReview([{id:"a",name:"Old"}], [], [{id:"a",name:"Other"}])'), /removes this connection/);
  });
  await test('global connection conflict review preserves independent rows and displays same-record conflicts', async () => {
    const h = harness(); settingsFields(h);
    const old = plain(h.run('connectionMetadata({id:"service",name:"Before",kind:"key"})'));
    const mine = { ...old, name: 'My label' }, other = { ...old, name: 'Other label' }, added = { ...old, id: 'new-service', name: 'Added elsewhere' };
    h.context.oldConnection = old; h.run('settingsEdit.base.connections=[clone(oldConnection)];');
    connectionFields(h, [mine]); h.nodes.set('#connectionReview', {});
    h.context.request = async () => ({ config: { ...config(), connections: [other, added], _revision: 'new' }, profile: 'Original profile' });
    h.run('api=request; redrawSettings=()=>{}; editorMessage=()=>{};');
    await h.run('reviewLatestSettings()');
    assert.deepEqual(plain(h.run('settingsEdit.draft.connections')), [mine, added]);
    assert.match(h.nodes.get('#connectionReview').innerHTML, /Other label/);
    assert.equal(h.run('settingsEdit.base._revision'), 'new');
    assert.equal(h.run('editorDirty(settingsEdit)'), true);
  });
  await test('project connection controls retain missing selections and escape resource instructions', () => {
    const h = harness();
    const markup = h.run('projectConnectionsFields({connections:["removed"],connectionResources:{removed:"<private resource>"}})');
    assert.match(markup, /data-project-connection="removed" checked/);
    assert.match(markup, /Unavailable — this saved connection was removed/);
    assert.match(markup, /&lt;private resource&gt;/);
    assert.match(markup, /Nothing is selected automatically/);
    assert.match(markup, /not an operating-system sandbox/);
  });
  await test('project connection ordering stays clean when catalog rows differ from saved ID order', () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {}, connections: ['a', 'b'], connectionResources: {} };
    threadFields(h, base); projectConnectionFields(h, ['b', 'a']); h.context.baseFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread"; captureModalDraft();');
    assert.deepEqual(plain(h.run('threadEdit.draft.connections')), ['a', 'b']);
    assert.equal(h.run('editorDirty(threadEdit)'), false);
    assert.deepEqual(plain(h.run('threadSettingsValues({connections:["b","a"]}).connections')), ['a', 'b']);
  });
  await test('project conflicts open only the relevant settings section', () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {} };
    threadFields(h, base); projectConnectionFields(h, []); h.context.baseFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread"; editorError({status:409,message:"Changed",fields:{connectionResources:"Review latest"}})');
    assert.equal(h.nodes.get('#threadConnections').open, true);
    assert.equal(h.nodes.get('#threadRouting').open, false);
    h.nodes.get('#threadConnections').open = false;
    h.run('editorError({status:409,message:"Changed",fields:{strengths:"Review latest"}})');
    assert.equal(h.nodes.get('#threadConnections').open, false);
    assert.equal(h.nodes.get('#threadRouting').open, true);
  });
  await test('project connection review uses account names and readable resources with missing-ID fallback', () => {
    const h = harness();
    h.run('S.config.connections=[{id:"known",name:"GitHub",account:"Work"}];');
    const markup = h.run('projectConnectionReviewValues({connections:["known","removed"],connectionResources:{known:"Repository <private>"}})');
    assert.match(markup, /GitHub · Work/);
    assert.match(markup, /Resource instructions: Repository &lt;private&gt;/);
    assert.match(markup, /removed — unavailable/);
    assert.doesNotMatch(markup, /"connections"|known/);
  });
  await test('project connection Save sends complete selection and resources with both baselines', async () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {}, connections: ['old'], connectionResources: { old: 'Previous scope' } };
    threadFields(h, base); projectConnectionFields(h, ['new'], { new: 'Chosen workspace', old: 'Unselected scope' }); h.context.baseFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread";');
    let sent;
    h.context.request = async (method, route, body) => { sent = plain(body); return { ...base, ...sent, id: 'thread-a' }; };
    h.run('api=request; loadRecent=()=>{}; draw=()=>{}; redrawThreadSettings=()=>{}; editorMessage=()=>{};');
    await h.run('saveThreadSettings()');
    assert.deepEqual(sent, { connections: ['new'], connectionResources: { new: 'Chosen workspace' }, expectedConnections: ['old'], expectedConnectionResources: { old: 'Previous scope' } });
  });
  await test('clearing all project connections removes associated resource instructions', async () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {}, connections: ['old'], connectionResources: { old: 'Scope' } };
    threadFields(h, base); projectConnectionFields(h, [], { old: 'Scope' }); h.context.baseFixture = base;
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread";');
    let sent; h.context.request = async (method, route, body) => { sent = plain(body); return { ...base, ...sent }; };
    h.run('api=request; loadRecent=()=>{}; draw=()=>{}; redrawThreadSettings=()=>{}; editorMessage=()=>{};');
    await h.run('saveThreadSettings()');
    assert.deepEqual(sent, { connections: [], connectionResources: {}, expectedConnections: ['old'], expectedConnectionResources: { old: 'Scope' } });
  });
  await test('project connection conflict review keeps the selection and resources together for explicit Save', async () => {
    const h = harness();
    const base = { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {}, connections: ['a'], connectionResources: { a: 'Old' } };
    const latest = { ...base, quality: 'max', connections: ['b'], connectionResources: { b: 'New elsewhere' } };
    threadFields(h, base); projectConnectionFields(h, ['a'], { a: 'My edit' }); h.context.baseFixture = base;
    h.context.document.createElement = () => ({});
    h.run('threadEdit={id:"thread-a",base:clone(baseFixture),draft:clone(baseFixture)}; modalKind="thread";');
    let requests = 0; h.context.request = async () => { requests++; return { thread: latest }; };
    h.run('api=request; redrawThreadSettings=()=>{}; editorMessage=()=>{};');
    await h.run('reviewLatestThreadSettings()');
    assert.equal(requests, 1);
    assert.deepEqual(plain(h.run('threadEdit.draft.connections')), ['a']);
    assert.deepEqual(plain(h.run('threadEdit.draft.connectionResources')), { a: 'My edit' });
    assert.equal(h.run('threadEdit.draft.quality'), 'max');
    assert.match(h.context.projectConnectionNote, /New elsewhere/);
    assert.equal(h.nodes.get('#threadRouting').open, false);
  });
  await test('one Check setup refreshes discovery, reviews the result, and confirms only with the returned fingerprint', async () => {
    const h = harness(), row = connectionCheckFields(h), calls = []; let question = '';
    h.nodes.get('#sMax').value = '7'; h.nodes.get('#kName').value = 'SERVICE_KEY'; h.nodes.get('#kValue').value = 'typed-secret';
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body || {}) });
      if (route === '/api/refresh') return {};
      if (method === 'GET') return { connections: [{ ...row, status: 'needs-check', fingerprint: 'current-proof', message: 'Discovery result' }] };
      return { connections: [{ ...row, status: body.confirmed ? 'ready' : 'needs-check', fingerprint: 'checked-proof', message: body.confirmed ? 'Exact confirmed response' : 'Exact unconfirmed response' }] };
    };
    h.context.confirm = (text) => { question = text; return true; }; h.run('api=request');
    await h.run('checkConnection("service")');
    assert.deepEqual(calls, [
      { method: 'POST', route: '/api/refresh', body: {} }, { method: 'GET', route: '/api/connections', body: {} },
      { method: 'POST', route: '/api/connections/service/check', body: { expectedFingerprint: 'current-proof' } },
      { method: 'POST', route: '/api/connections/service/check', body: { expectedFingerprint: 'checked-proof', confirmed: true } },
    ]);
    assert.match(question, /personally finished setup/); assert.match(question, /ChatGPT/); assert.match(question, /Work account/); assert.match(question, /Test hub/);
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Last check: Setup ready: Exact confirmed response/);
    assert.equal(h.run('settingsEdit.draft.maxParallel'), 7); assert.equal(h.run('settingsEdit.keyDraft.value'), 'typed-secret');
    assert.equal(h.run('editorBusy()'), false);
  });
  await test('ElevenLabs service access uses one explicit live check and never substitutes manual confirmation', async () => {
    const h = harness(), row = connectionCheckFields(h, { name: 'ElevenLabs personal', service: 'elevenlabs', kind: 'key', provider: '', keyRef: 'ELEVENLABS_KEY' }), calls = [];
    h.context.confirm = () => { throw new Error('Live verification must not ask for setup confirmation'); };
    h.context.request = async (method, route, body) => {
      calls.push({ method, route, body: plain(body || {}) });
      return { connections: [{ ...row, status: 'ready', fingerprint: 'live-proof', message: 'Key stored', ...(method === 'POST' ? { verification: { status: 'verified', message: 'Read-only account request succeeded', accountId: 'synthetic-account', checkedAt: 123 } } : {}) }] };
    };
    h.run('api=request'); await clickAction(h, 'connection-check', row.id);
    assert.deepEqual(calls, [{ method: 'GET', route: '/api/connections', body: {} }, { method: 'POST', route: '/api/connections/service/check', body: { expectedFingerprint: 'live-proof', mode: 'live' } }]);
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Account access verified.*synthetic-account/);
    assert.equal(h.run('editorBusy()'), false);
  });
  await test('draft Check setup gives local save guidance without requests and clears it once saved', async () => {
    const h = harness(), row = connectionCheckFields(h, {}, false); let calls = 0;
    h.context.request = async () => { calls++; }; h.run('api=request; syncConnectionStatus()');
    assert.equal(h.lists.get('[data-act="connection-check"]')[0].disabled, false);
    await h.run('checkConnection("service")');
    assert.equal(calls, 0); assert.equal(h.context.scrolledToSave, true); assert.equal(h.context.document.activeElement, h.nodes.get('#editSave'));
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Save changes first/);
    assert.match(h.run('connectionCard(checkFixture,0)'), /role="status" aria-live="polite"/);
    h.context.savedRow = row; h.run('S.config.connections=[savedRow]; syncConnectionStatus()');
    assert.equal(h.nodes.get('[data-connection-feedback="service"]').hidden, true);
  });
  await test('remote setup checks qualify cached reports in progress, confirmation and results', async () => {
    for (const status of ['needs-check', 'needs-login']) {
      const h = harness(), row = connectionCheckFields(h, { machine: 'remote' }), progress = [], questions = [];
      h.context.request = async (method, route, body) => {
        progress.push(h.nodes.get('[data-connection-feedback="service"]').textContent);
        if (route === '/api/refresh') return {};
        return { connections: [{ ...row, status: body?.confirmed ? 'ready' : status, fingerprint: 'proof', message: body?.confirmed ? 'Owner confirmed setup' : 'Last provider report' }] };
      };
      h.context.confirm = (text) => { questions.push(text); return true; }; h.run('api=request');
      await h.run('checkConnection("service")');
      assert.match(progress[0], /Requesting a provider update.*reports asynchronously.*last reported setup/);
      assert.doesNotMatch(progress.join(' '), /Refreshing provider sign-in and discovery/);
      assert.ok(progress.some((text) => /Checking last reported setup/.test(text)));
      assert.equal(questions.length, status === 'needs-check' ? 1 : 0);
      if (questions.length) {
        assert.match(questions[0], /Other Mac/); assert.match(questions[0], /last reported provider state/);
        assert.match(questions[0], /fresh computer report may still be pending/); assert.match(questions[0], /Personally verify setup/);
      }
      const result = h.nodes.get('[data-connection-feedback="service"]').textContent;
      assert.match(result, /based on last reported computer setup/); assert.match(result, /provider update was requested asynchronously/);
      assert.match(result, /After sign-in changes, wait for a new computer report and check setup again/);
    }
  });
  await test('declining setup confirmation leaves needs-check and reports the local outcome', async () => {
    const h = harness(), row = connectionCheckFields(h), calls = []; let confirmations = 0;
    h.context.request = async (method, route, body) => { calls.push({ method, route, body }); return { connections: [{ ...row, status: 'needs-check', fingerprint: 'proof', message: 'Finish account setup' }] }; };
    h.context.confirm = () => { confirmations++; return false; }; h.run('api=request');
    await h.run('checkConnection("service")');
    assert.equal(confirmations, 1); assert.equal(calls.filter((call) => call.route.endsWith('/check')).length, 1);
    assert.equal(h.run('S.connections.connections[0].status'), 'needs-check');
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /not confirmed.*Finish account setup/);
  });
  await test('ready, disabled, missing-tool, offline and login blockers do not ask for manual confirmation', async () => {
    for (const [status, enabled] of [['ready', true], ['needs-setup', false], ['needs-setup', true], ['needs-attention', true], ['needs-login', true], ['needs-key', true]]) {
      const h = harness(), row = connectionCheckFields(h, { enabled }), calls = [];
      h.context.request = async (method, route, body) => { calls.push({ method, route, body }); return { connections: [{ ...row, status, fingerprint: 'proof', message: 'Actual ' + status }] }; };
      h.context.confirm = () => { throw new Error('Unexpected confirmation'); }; h.run('api=request');
      await h.run('checkConnection("service")');
      assert.equal(calls.filter((call) => call.route.endsWith('/check')).length, 1);
      assert.equal(calls.some((call) => call.body?.confirmed), false);
      assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, new RegExp('Actual ' + status));
    }
  });
  await test('a pending connection check has inline progress and rejects a second click', async () => {
    const h = harness(), row = connectionCheckFields(h); let release, calls = 0;
    h.context.request = async (method, route) => { calls++; if (route === '/api/refresh') return new Promise((resolve) => { release = resolve; }); return { connections: [{ ...row, status: 'ready', fingerprint: 'proof', message: 'Checked' }] }; }; h.run('api=request');
    const pending = h.run('checkConnection("service")'); await h.run('checkConnection("service")');
    assert.equal(calls, 1); assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Refreshing/);
    assert.equal(h.lists.get('[data-act="connection-check"]')[0].disabled, true);
    release({}); await pending;
    assert.equal(calls, 3); assert.equal(h.lists.get('[data-act="connection-check"]')[0].disabled, false);
  });
  await test('connection check failures stay beside the button and stale checks expose Review', async () => {
    for (const failAt of ['refresh', 'check']) {
      const h = harness(), row = connectionCheckFields(h), calls = [];
      h.context.request = async (method, route) => {
        calls.push(route);
        if (route.endsWith('/' + failAt)) throw Object.assign(new Error(failAt === 'check' ? 'Changed elsewhere' : 'Discovery unavailable'), { status: failAt === 'check' ? 409 : 503 });
        return { connections: [{ ...row, status: 'ready', fingerprint: 'proof', message: 'Prior' }] };
      }; h.run('api=request'); await h.run('checkConnection("service")');
      assert.equal(calls.length, failAt === 'refresh' ? 1 : 3);
      assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Last check could not finish/);
      assert.equal(h.nodes.get('#reviewSettings').hidden, failAt !== 'check'); assert.equal(h.run('editorBusy()'), false);
    }
  });
  await test('a completed check is reported accurately when later settings refresh fails', async () => {
    const h = harness(), row = connectionCheckFields(h), calls = [];
    h.context.request = async (method, route) => {
      calls.push(route);
      if (route === '/api/refresh') return {};
      if (route === '/api/config') throw new Error('Settings unavailable');
      return { connections: [{ ...row, status: 'ready', fingerprint: 'proof', message: method === 'POST' ? 'Exact completed result' : 'Before checking' }], revision: method === 'POST' ? 'changed' : 'revision-a' };
    }; h.run('api=request'); await h.run('checkConnection("service")');
    assert.deepEqual(calls, ['/api/refresh', '/api/connections', '/api/connections/service/check', '/api/config']);
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /Setup ready: Exact completed result.*check completed.*refreshing settings failed/);
    assert.equal(h.nodes.get('#reviewSettings').hidden, false); assert.equal(h.run('S.connections.connections[0].message'), 'Exact completed result');
  });
  await test('a connection changed during discovery retains the reviewed draft and local conflict on unlock', async () => {
    const h = harness(), row = connectionCheckFields(h), changed = { ...row, account: 'Different account' }, calls = [];
    h.context.request = async (method, route) => {
      calls.push(route);
      if (route === '/api/refresh') return {};
      if (route === '/api/config') return { ...config(), connections: [changed], _revision: 'new-account' };
      return { connections: [{ ...changed, status: 'needs-check', fingerprint: 'changed-proof', message: 'New account setup' }], revision: 'new-account' };
    }; h.run('api=request'); await h.run('checkConnection("service")');
    assert.deepEqual(calls, ['/api/refresh', '/api/connections', '/api/config']);
    assert.equal(h.run('settingsEdit.draft.connections[0].account'), 'Work account');
    assert.equal(h.run('settingsEdit.base._revision'), 'revision-a'); assert.equal(h.nodes.get('#reviewSettings').hidden, false);
    assert.match(h.nodes.get('[data-connection-feedback="service"]').textContent, /connection changed.*Review latest settings/);
  });
  await test('inline connection feedback survives unchanged redraws and clears after metadata edits', () => {
    const h = harness(); connectionCheckFields(h);
    h.run('showConnectionFeedback(settingsEdit,checkFixture,"Last check: <exact result>","ok")');
    assert.match(h.run('connectionCard(checkFixture,0)'), /Last check: &lt;exact result&gt;/);
    h.run('openModal=(kind,markup)=>{globalThis.markup=markup;}; redrawSettings()');
    assert.match(h.context.markup, /Last check: &lt;exact result&gt;/);
    h.run('connectionCard({...checkFixture,account:"Another account"},0)');
    assert.equal(h.run('connectionFeedback(checkFixture)'), undefined);
  });
  await test('empty key entries never remove a saved key and refused writes keep the typed value', async () => {
    const h = harness(); settingsFields(h); connectionFields(h, []);
    h.nodes.get('#kName').value = 'SERVICE_API_KEY';
    let calls = 0; h.context.request = async () => { calls++; throw Object.assign(new Error('Use localhost on the hub'), { status: 403 }); };
    h.run('api=request');
    await h.run('saveServiceKey()');
    assert.equal(calls, 0);
    h.nodes.get('#kValue').value = 'unsaved-secret';
    await h.run('saveServiceKey()');
    assert.equal(calls, 1);
    assert.equal(h.nodes.get('#kValue').value, 'unsaved-secret');
    assert.match(h.nodes.get('#keyMessage').textContent, /not saved.*localhost/);
    assert.equal(h.run('editorBusy()'), false);
  });
  await test('in-flight send rejects duplicate calls and unlocks all controls without another event', async () => {
    const h = harness(); composerFields(h); h.nodes.get('#input').value = 'One request';
    const calls = []; let release;
    h.context.request = (method, route, body) => { calls.push({ method, route, body: plain(body) }); return new Promise((resolve) => { release = resolve; }); };
    h.run('api=request');
    const first = h.run('send("One request")'); await Promise.resolve();
    assert.equal(await h.run('send("One request")'), false); assert.equal(calls.length, 1);
    assert.equal(h.nodes.get('#send').disabled, true);
    release({}); await first;
    assert.equal(h.nodes.get('#send').disabled, false); assert.equal(h.context.lastDrawSending, false);
    assert.equal(h.nodes.get('#input').value, '');
  });
  await test('late send preserves newer and identically retyped drafts and newly attached files', async () => {
    for (const newText of ['Next request', 'Same request']) {
      const h = harness(); composerFields(h); h.nodes.get('#input').value = 'Same request';
      h.run('S.attach=[{path:"old.txt"}];'); let release;
      h.context.request = () => new Promise((resolve) => { release = resolve; }); h.run('api=request');
      const pending = h.run('send("Same request")'); await Promise.resolve();
      h.nodes.get('#input').value = newText; h.run('captureComposer(true); S.attach.push({path:"new.txt"});');
      release({}); await pending;
      assert.equal(h.nodes.get('#input').value, newText);
      assert.deepEqual(plain(h.run('S.attach')), [{ path: 'new.txt' }]);
    }
  });
  await test('navigation preserves each draft and late responses clear only their submitted project', async () => {
    const h = harness(); composerFields(h); h.nodes.get('#input').value = 'A request'; let release;
    h.context.request = () => new Promise((resolve) => { release = resolve; }); h.run('api=request');
    const pending = h.run('send("A request")'); await Promise.resolve();
    h.run('selectThread("project-b")'); h.nodes.get('#input').value = 'B draft'; h.run('captureComposer(true)');
    release({}); await pending;
    assert.equal(h.run('S.cur'), 'project-b'); assert.equal(h.nodes.get('#input').value, 'B draft');
    h.run('selectThread("project-a")'); assert.equal(h.nodes.get('#input').value, '');
    h.run('selectThread("project-b")'); assert.equal(h.nodes.get('#input').value, 'B draft');
  });
  await test('failed send keeps its text and attachments available for retry', async () => {
    const h = harness(); composerFields(h); h.nodes.get('#input').value = 'Keep me'; h.run('S.attach=[{path:"keep.txt"}];');
    h.context.request = async () => { throw new Error('Offline'); }; h.run('api=request');
    assert.equal(await h.run('send("Keep me")'), false);
    assert.equal(h.nodes.get('#input').value, 'Keep me'); assert.deepEqual(plain(h.run('S.attach')), [{ path: 'keep.txt' }]);
    assert.equal(h.run('S.sending'), false);
  });
  await test('concurrent project creation is shared and a delayed create does not change navigation', async () => {
    const h = harness(); composerFields(h, null); h.nodes.get('#input').value = 'New draft'; let release, calls = 0;
    h.context.request = () => { calls++; return new Promise((resolve) => { release = resolve; }); }; h.run('api=request');
    const one = h.run('ensureThread()'), two = h.run('ensureThread()');
    assert.equal(calls, 1); h.run('selectThread("project-b")'); h.nodes.get('#input').value = 'B draft';
    release({ id: 'created', title: 'New project' }); assert.equal(await one, 'created'); assert.equal(await two, 'created');
    assert.equal(h.run('S.cur'), 'project-b'); assert.equal(h.nodes.get('#input').value, 'B draft');
    h.run('selectThread("created")'); assert.equal(h.nodes.get('#input').value, 'New draft');
  });
  await test('New project creates settings before any task and preserves the previous project draft', async () => {
    const h = harness(); composerFields(h); h.nodes.get('#input').value = 'Keep A'; const calls = [];
    h.context.request = async (method, route) => { calls.push(route); return { id: 'created', title: 'New project' }; };
    h.run('api=request; threadModal=(id)=>{globalThis.settingsProject=id;}; editorMessage=()=>{};');
    await h.run('newProject()');
    assert.deepEqual(calls, ['/api/threads']); assert.equal(h.context.settingsProject, 'created');
    h.run('selectThread("project-a")'); assert.equal(h.nodes.get('#input').value, 'Keep A');
  });
  await test('async uploads retain their captured project while another draft is active', async () => {
    const h = harness(); composerFields(h); let release;
    h.context.fetch = () => new Promise((resolve) => { release = resolve; });
    const uploading = h.run('addFiles([{name:"report.txt"}])'); await Promise.resolve();
    h.run('selectThread("project-b"); S.attach.push({path:"b.txt"});'); h.nodes.get('#input').value = 'B draft';
    release({ ok: true, json: async () => ({ path: 'report.txt', name: 'report.txt', kind: 'text' }) }); await uploading;
    assert.deepEqual(plain(h.run('S.attach')), [{ path: 'b.txt' }]); assert.equal(h.nodes.get('#input').value, 'B draft');
    h.run('selectThread("project-a")'); assert.equal(h.run('S.attach[0].path'), 'report.txt'); assert.equal(h.run('S.attach[0].busy'), false);
  });
  await test('clean settings adopt remote config while edited forms expose review and keep drafts', () => {
    const h = harness(); settingsFields(h); h.nodes.set('#reviewSettings', { hidden: true }); h.nodes.set('#editMessage', {});
    h.context.latest = { ...config(), quality: 'max', _revision: 'new' }; h.run('redrawSettings=()=>{}; receiveConfig(latest)');
    assert.equal(h.run('settingsEdit.base._revision'), 'new'); assert.equal(h.run('settingsEdit.draft.quality'), 'max');
    h.nodes.get('#sMax').value = '7'; h.context.newer = { ...config(), maxParallel: 5, _revision: 'newer' }; h.run('receiveConfig(newer)');
    assert.equal(h.run('settingsEdit.draft.maxParallel'), 7); assert.equal(h.nodes.get('#reviewSettings').hidden, false);
  });
  await test('a stale connection check exposes the same review action as a settings conflict', async () => {
    const h = harness(); settingsFields(h); const row = plain(h.run('connectionMetadata({id:"tool",name:"Tool",kind:"plugin",provider:"codex"})'));
    connectionFields(h, [row]); h.context.row = row; h.nodes.set('#reviewSettings', { hidden: true }); h.nodes.set('#editMessage', {});
    h.run('S.config.connections=[row]; S.connections.connections=[{...row,status:"ready",fingerprint:"proof"}];');
    h.context.request = async () => { throw Object.assign(new Error('Changed elsewhere'), { status: 409 }); }; h.run('api=request');
    await h.run('checkConnection("tool")'); assert.equal(h.nodes.get('#reviewSettings').hidden, false);
  });
  await test('reconnect preserves a pending key and requires review even without other settings edits', () => {
    for (const edited of [false, true]) {
      const h = harness(); settingsFields(h); connectionFields(h, []);
      h.nodes.set('#reviewSettings', { hidden: true }); h.nodes.set('#editMessage', {});
      h.nodes.get('#kName').value = 'service-key'; h.nodes.get('#kValue').value = 'pending-secret';
      if (edited) h.nodes.get('#sMax').value = '7';
      h.context.latest = { ...config(), quality: 'max', _revision: 'reconnected' };
      h.run('S.ready=true; redrawSettings=()=>{}; syncThreadDefaults=()=>{}; syncLeadModels=()=>{}; closeModalIf=()=>{}; draw=()=>{}; toast=()=>{}; handle({type:"hello",state:{threads:[],runs:[],tasks:[],config:latest,profile:S.profile}})');
      assert.equal(h.run('settingsEdit.keyDraft.value'), 'pending-secret');
      assert.equal(h.run('S.config._revision'), 'reconnected');
      assert.equal(h.run('settingsEdit.draft.maxParallel'), edited ? 7 : 4);
      assert.equal(h.run('settingsEdit.base._revision'), 'revision-a');
      assert.equal(h.nodes.get('#reviewSettings').hidden, false);
    }
  });
  await test('config received during a locked check is reconciled on unlock without recapturing stale controls', () => {
    for (const edited of [false, true]) {
      const h = harness(); settingsFields(h); h.nodes.set('#reviewSettings', { hidden: true }); h.nodes.set('#editMessage', {});
      if (edited) h.nodes.get('#sMax').value = '7';
      h.context.latest = { ...config(), maxParallel: 5, _revision: 'during-check' };
      h.run('redrawSettings=()=>{}; captureModalDraft(); setEditorSaving(settingsEdit,true); receiveConfig(latest)');
      assert.equal(h.run('settingsEdit.base._revision'), 'revision-a');
      // Simulate stale DOM after a server-normalized save: unlock must use the stored draft.
      h.nodes.get('#sMax').value = '9'; h.run('setEditorSaving(settingsEdit,false)');
      assert.equal(h.run('settingsEdit.draft.maxParallel'), edited ? 7 : 5);
      assert.equal(h.run('settingsEdit.base._revision'), edited ? 'revision-a' : 'during-check');
      assert.equal(h.run('!!settingsEdit.conflict'), edited);
    }
  });
  await test('connection check conflict review remains visible after a form redraw', () => {
    const h = harness(); settingsFields(h); h.nodes.set('#reviewSettings', { hidden: true }); h.nodes.set('#editMessage', {});
    h.run('editorError({status:409,message:"Changed elsewhere"}); openModal=(kind,markup)=>{globalThis.markup=markup;}; updateEditorStatus=()=>{}; settingsModal()');
    assert.match(h.context.markup, /id="reviewSettings" data-act="settings-review" >Review latest settings/);
  });
  await test('rejected schedule enable restores its saved checkbox state and unlocks the control', async () => {
    const h = harness(); let reject;
    const checkbox = field('', { dataset: { sched: 'once' }, checked: true, closest() { return null; } });
    h.run('S.schedules.set("once",{id:"once",enabled:false}); toast=(text)=>{globalThis.toastMessage=text;};');
    h.context.request = () => new Promise((resolve, fail) => { reject = fail; }); h.run('api=request');
    const pending = h.events.change[0]({ target: checkbox });
    assert.equal(checkbox.disabled, true);
    reject(new Error('Choose a future date and time for this one-time schedule.')); await pending;
    assert.equal(checkbox.checked, false); assert.equal(checkbox.disabled, false);
    assert.match(h.context.toastMessage, /future date and time/);
    assert.equal(h.run('S.schedules.get("once").enabled'), false);
  });
  await test('legacy enabled schedules without a next run explain how to repair their date', () => {
    const h = harness(); h.context.body = {};
    h.run('S.schedules.set("once",{id:"once",threadId:"project-a",enabled:true,nextAt:null,repeat:"once",date:"2000-01-01"}); drawProject(body,{id:"project-a"})');
    assert.match(h.context.body.innerHTML, /Needs a future date — edit this schedule/);
    assert.doesNotMatch(h.context.body.innerHTML, /<small>Off<\/small>/);
  });
  await test('handoff copies only the POST-validated brief and copies nothing after refusal', async () => {
    for (const refused of [false, true]) {
      const h = harness(), calls = []; h.run('toast=()=>{};');
      h.context.request = async (method, route) => { calls.push(method); if (refused) throw Object.assign(new Error('Scope changed'), { status: 409 }); return { prompt: 'Validated current brief', opened: false }; };
      h.context.copy = async (value) => { calls.push(value); return true; }; h.run('api=request; copyText=copy');
      if (refused) await assert.rejects(h.run('openHandoff("task-a")'), /Scope changed/); else await h.run('openHandoff("task-a")');
      assert.deepEqual(calls, refused ? ['POST'] : ['POST', 'Validated current brief']);
    }
  });
  await test('local file links are native keyboard links for Markdown and indexed code paths', () => {
    const h = harness(); h.run('S.cur="project-a"; S.fileIndex=new Set(["report.md"]);');
    for (const text of ['[Open report](report.md)', '`report.md`']) {
      h.context.markdown = text; const rendered = h.run('mdRender(markdown,{id:"project-a",cwd:"/tmp/project"})');
      assert.match(rendered, /href="\/api\/threads\/project-a\/file\?path=report.md"/); assert.match(rendered, /data-tid="project-a"/);
    }
  });
  await test('dialogs focus controls, contain Tab, isolate the app, and restore focus through a viewer', () => {
    const h = harness(); const opener = focusNode(h), first = focusNode(h), last = focusNode(h), viewerButton = focusNode(h);
    const modal = overlayNode(h, 'modal', [first, last]), viewer = overlayNode(h, 'viewer', [viewerButton]); h.nodes.set('#app', {});
    h.context.document.activeElement = opener; h.run('showOverlay("modal","Settings")');
    assert.equal(h.context.document.activeElement, first); assert.equal(h.nodes.get('#app').inert, true);
    last.focus(); let prevented = false; h.context.tabEvent = { key: 'Tab', preventDefault() { prevented = true; } }; h.run('containOverlayFocus(tabEvent)');
    assert.equal(prevented, true); assert.equal(h.context.document.activeElement, first);
    h.context.tabEvent.shiftKey = true; h.run('containOverlayFocus(tabEvent)'); assert.equal(h.context.document.activeElement, last);
    h.run('showOverlay("viewer","File")'); assert.equal(modal.inert, true); assert.equal(h.context.document.activeElement, viewerButton);
    h.run('hideOverlay("viewer")'); assert.equal(h.context.document.activeElement, last); assert.equal(modal.inert, false);
    h.run('hideOverlay("modal")'); assert.equal(h.context.document.activeElement, opener); assert.equal(h.nodes.get('#app').inert, false);
    assert.match(html, /role="dialog" aria-modal="true"/);
  });
  await test('modal shortcuts do not create projects and mobile rail closes independently', () => {
    const h = harness(); composerFields(h); h.nodes.get('#modal').hidden = false;
    h.run('newProject=()=>{globalThis.created=true;};'); h.events.keydown[0]({ key: 'k', metaKey: true, preventDefault() {}, target: {} });
    assert.equal(h.context.created, undefined); h.nodes.get('#modal').hidden = true;
    h.run('setRailOpen(true)'); assert.equal(h.nodes.get('#railBackdrop').hidden, false);
    h.events.keydown[0]({ key: 'Escape', target: {} }); assert.equal(h.nodes.get('#rail').classList.contains('open'), false);
    assert.equal(h.run('S.cur'), 'project-a'); assert.equal(h.nodes.get('#railBackdrop').hidden, true);
    assert.match(html, /id="closeRail"/); assert.match(html, /support-short/);
  });
  await test('board tabs support arrow, Home and End navigation with focus following selection', () => {
    const h = harness(); composerFields(h);
    const tabs = ['agents', 'files', 'project'].map((b) => focusNode(h, { dataset: { b }, closest(selector) { return selector === '#boardTabs' ? true : null; } }));
    h.lists.set('#boardTabs button', tabs); h.run('showPane=(pane)=>{S.pane=pane;};');
    for (const [key, from, to] of [['ArrowRight', 0, 1], ['ArrowLeft', 0, 2], ['Home', 2, 0], ['End', 0, 2]]) {
      let prevented = false; h.events.keydown[0]({ key, target: tabs[from], preventDefault() { prevented = true; } });
      assert.equal(prevented, true); assert.equal(h.run('S.pane'), tabs[to].dataset.b); assert.equal(h.context.document.activeElement, tabs[to]);
    }
  });
  await test('setup guidance offers explicit continuation and human-readable connection conflicts', () => {
    const h = harness();
    h.run('S.tasks.set("blocked",{id:"blocked",status:"failed"});');
    const controls = h.run('needActions({source:{kind:"connection",taskId:"blocked"}})');
    assert.match(controls, /Review tool setup/); assert.match(controls, /Retry blocked task/);
    assert.match(source, /Ticking an item only marks it done; it does not start work/);
    const review = h.run('connectionReview([{id:"a",name:"Old"}],[{id:"a",name:"Mine"}],[connectionMetadata({id:"a",name:"Saved",account:"Work",kind:"key"})])');
    assert.match(review, /Latest saved connection/); assert.match(review, /<span>Account<\/span><b>Work<\/b>/); assert.doesNotMatch(review, /"keyRef"|<pre>/);
    assert.equal(h.run('worthShowing({role:"lead",status:"queued"})'), true);
  });
  await test('agent cards show live output as plain text, not Markdown marks', () => {
    const h = harness();
    assert.equal(h.run('plainLine("Found **4** candidate `programs` in [the list](https://x.test).")'), 'Found 4 candidate programs in the list.');
    assert.equal(h.run('plainLine("## Heading\\n- item *one*")'), 'Heading item one');
    assert.match(h.run('card({id:"t",title:"Research",status:"running",role:"worker",provider:"grok",effort:"medium",last:"Found **4** programs"})'), /data-last="t">Found 4 programs</);
  });
  await test('a re-run folds the earlier answer and labels the update instead of repeating it', () => {
    const h = harness();
    h.run('S.runs.set("r",{id:"r",status:"done",taskIds:[]}); globalThis.list=[{id:"a1",role:"lead",runId:"r",text:"First"},{id:"a2",role:"lead",runId:"r",text:"Second"}];');
    const first = h.run('msgItem(list[0], null, false, list)'), second = h.run('msgItem(list[1], null, true, list)');
    assert.match(first.cls, /superseded/); assert.match(first.html, /replaced after a step was run again/); assert.doesNotMatch(first.html, /First/);
    assert.match(second.html, /Updated answer after a step was run again/); assert.match(second.html, /Second/);
    h.run('S.open.add("a1")'); assert.match(h.run('msgItem(list[0], null, false, list)').html, /First/);
    const single = h.run('msgItem({id:"b",role:"lead",runId:"other",text:"Only"}, null, true, [{id:"b",role:"lead",runId:"other",text:"Only"}])');
    assert.doesNotMatch(single.html, /Updated answer|replaced/);
  });
  await test('a finished run with failed steps offers to run them again from the conversation', async () => {
    const h = harness(), calls = [];
    h.run('S.tasks.set("w1",{id:"w1",role:"worker",status:"failed",title:"Doomed step",error:"Service returned **500**"}); S.tasks.set("w2",{id:"w2",role:"worker",status:"done",title:"Fine"}); S.runs.set("r",{id:"r",status:"done",taskIds:["w1","w2"]});');
    h.run('globalThis.list=[{id:"a",role:"lead",runId:"r",text:"None of the tasks finished.",error:true}];');
    const markup = h.run('msgItem(list[0], null, true, list).html');
    assert.match(markup, /“Doomed step” did not finish/); assert.match(markup, /Service returned 500/); assert.match(markup, /data-act="retry-failed" data-id="r"/);
    h.run('S.runs.get("r").status="working"'); assert.doesNotMatch(h.run('msgItem(list[0], null, true, list).html'), /retry-failed/);
    h.run('S.runs.get("r").status="done"');
    h.context.request = async (method, route) => { calls.push(method + ' ' + route); return {}; };
    h.run('api=request; toast=(m)=>{globalThis.toastMessage=m;}; draw=()=>{};');
    const button = { dataset: { act: 'retry-failed', id: 'r' }, isConnected: true, closest(selector) { return selector === '[data-act]' ? this : null; } };
    await h.events.click[0]({ target: button }); await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, ['POST /api/tasks/w1/retry']); assert.match(h.context.toastMessage, /Running that step again/);
  });
  await test('settings tabs show where unsaved changes are and confirmations clear when you move on', () => {
    const h = harness(); settingsFields(h);
    h.run('settingsEdit.draft.quality="max"; settingsEdit.draft.maxParallel=2; settingsEdit.profile="Changed profile";');
    assert.deepEqual([...h.run('dirtyTabs(settingsEdit)')].sort(), ['advanced', 'general', 'you']);
    h.run('settingsEdit.draft=clone(settingsEdit.base); settingsEdit.profile=settingsEdit.profileBase; settingsEdit.draft.muse.enabled=true;');
    assert.deepEqual([...h.run('dirtyTabs(settingsEdit)')], ['subs']);
    const message = { dataset: {} }; h.nodes.set('#editMessage', message);
    h.run('editorMessage("Changes saved.")'); assert.equal(message.hidden, false);
    h.run('clearTransientMessage()'); assert.equal(message.hidden, true);
    h.run('editorMessage("Changes were not saved: offline", true); clearTransientMessage()'); assert.equal(message.hidden, false);
    // A segmented choice (quality, access) is an edit too, and clears "Changes saved." (ChatGPT review of #31).
    h.run('editorMessage("Changes saved.")'); h.run('updateEditorStatus=()=>{}');
    const other = { classList: classList(), setAttribute() {} }, chosen = { classList: classList(), setAttribute() {} }, group = { children: [other, chosen] };
    chosen.parentElement = group;
    h.events.click[0]({ target: { closest(selector) { return selector === '[data-seg] button' ? chosen : null; } } });
    assert.equal(message.hidden, true); assert.equal(chosen.classList.contains('on'), true);
  });
  await test('composer quality always lights the quality in effect and offers a way back to the default', () => {
    assert.match(html, /class="q-reset" data-q=""/); assert.doesNotMatch(html, /Use app default<\/button>/);
    assert.match(html, /id="threadSettings"[^>]*aria-label="Project settings"/); assert.doesNotMatch(html, /only-wide" id="threadSettings"/);
    assert.match(source, /\(e\.metaKey \|\| e\.ctrlKey\) && e\.key\.toLowerCase\(\) === 's'/);
  });
  await test('stable panel rendering preserves nodes and detects content replaced by another pane', () => {
    const h = harness(); let content = '', writes = 0;
    h.context.panel = { contains: () => false, scrollTop: 28, get innerHTML() { return content; }, set innerHTML(v) { content = v; writes++; } };
    h.run('stableHTML(panel,"<p>Work</p>"); stableHTML(panel,"<p>Work</p>")'); assert.equal(writes, 1);
    content = '<p>Files</p>'; h.run('stableHTML(panel,"<p>Work</p>")'); assert.equal(writes, 2); assert.equal(content, '<p>Work</p>'); assert.equal(h.context.panel.scrollTop, 28);
  });
  await test('explicit collapsed run remains collapsed and unloaded results are not called missing', () => {
    const h = harness(); h.run('S.runs.set("r",{id:"r",threadId:"b",status:"done",taskIds:[],createdAt:1}); S.runDisclosure.set("r",false)');
    const rendered = h.run('runCard(S.runs.get("r"),true,true)');
    assert.doesNotMatch(rendered.split('<summary>')[0], / open/); assert.match(rendered, /Open project result/); assert.match(rendered, /Messages not loaded/); assert.doesNotMatch(rendered, /No final result recorded/);
    h.run('S.msgs.set("b",[])'); assert.match(h.run('runCard(S.runs.get("r"))'), /No final result recorded/);
  });
  await test('workspace counts waiting runs separately from currently running agents', () => {
    const h = harness(); for (const id of ['runStatus','runSetup','send','sendIntentWrap','connectionBanner']) h.nodes.set('#'+id,{innerHTML:'',contains:()=>false});
    h.run('S.ready=true; S.threads.set("a",{id:"a"}); S.runs.set("r",{id:"r",threadId:"a",status:"waiting",taskIds:[],waiting:"earlier work"}); drawWorkspace(S.threads.get("a"));');
    assert.match(h.nodes.get('#runStatus').innerHTML, /1 active run/); assert.equal(h.nodes.get('#sendIntentWrap').hidden,false);
    h.run('S.runs.get("r").status="done"; drawWorkspace(S.threads.get("a"));'); assert.equal(h.nodes.get('#sendIntentWrap').hidden,false);
  });
  await test('disconnected mutations fail clearly without sending or pretending to queue', async () => {
    const h = harness(); h.run('S.everConnected=true; S.ready=false'); let requests=0; h.context.fetch=async()=>{requests++; return {ok:true,json:async()=>({})};};
    await assert.rejects(h.run('api("PATCH","/api/threads/a",{title:"draft"})'), /Reconnect before making changes/); assert.equal(requests,0);
    await h.run('api("GET","/api/state")'); assert.equal(requests,1);
  });
  await test('approval click carries the identity shown to the user', async () => {
    const h=harness(); const calls=[]; h.context.request=async(method,route,body)=>{calls.push({method,route,body}); return {};}; h.run('api=request;');
    const button={dataset:{act:'approve',id:'r',choice:'allow',approval:'approval-2'},closest(selector){return selector==='[data-act]'?this:null;}};
    await h.events.click[0]({target:button}); assert.equal(calls[0].body.approvalId,'approval-2'); assert.equal(calls[0].route,'/api/runs/r/approve');
  });
  await test('recovery retains the blocked project rather than changing the selected project accidentally', () => {
    const h=harness(); h.run('S.cur="a"; S.runs.set("r",{id:"r",threadId:"b"});');
    assert.match(h.run('statusAction({action:"resolve-setup",runId:"r"})'), /data-act="resolve-project" data-id="b"/);
    h.run('selectThread=(id)=>{S.cur=id}; showPane=(pane)=>{S.pane=pane};');
    const button={dataset:{act:'resolve-project',id:'b'},closest(selector){return selector==='[data-act]'?this:null;}};
    h.events.click[0]({target:button}); assert.equal(h.run('S.cur'),'b'); assert.equal(h.run('S.pane'),'project');
  });
  await test('ask intent survives work finishing and is reset only after successful submission', async () => {
    const h=harness(); composerFields(h); h.nodes.set('#sendIntent',field('ask')); h.nodes.set('#sendIntentWrap',{hidden:true}); h.nodes.get('#input').value='What happened?';
    const calls=[]; h.context.request=async(method,route,body)=>{calls.push({route,body}); return {};}; h.run('api=request;');
    assert.equal(await h.run('send("What happened?")'),true); assert.equal(calls[0].body.intent,'ask'); assert.equal(h.nodes.get('#sendIntent').value,'auto');
  });
  await test('each project retains its draft message mode and a failed send keeps it', async () => {
    const h=harness(); composerFields(h); h.nodes.set('#sendIntent',field('ask')); h.nodes.get('#input').value='Question';
    h.run('captureComposer(true); selectThread("b")'); assert.equal(h.nodes.get('#sendIntent').value,'auto');
    h.nodes.get('#sendIntent').value='parallel'; h.run('captureComposer(true); selectThread("project-a")'); assert.equal(h.nodes.get('#sendIntent').value,'ask');
    h.run('api=async()=>{throw new Error("Offline")};'); assert.equal(await h.run('send("Question")'),false); assert.equal(h.nodes.get('#sendIntent').value,'ask');
  });
  await test('retry sends selected provider, exact model and effort without silently dropping a model', async () => {
    const h=harness(); h.nodes.set('#rProv',field('codex')); h.nodes.set('#rModel',field('exact-future-model')); h.nodes.set('#rEff',field('low'));
    const calls=[]; h.context.request=async(method,route,body)=>{calls.push({route,body}); return {};}; h.run('S.sel="t"; api=request; openTask=()=>{};');
    const button={dataset:{act:'retry-task'},closest(selector){return selector==='[data-act]'?this:null;}}; await h.events.click[0]({target:button});
    assert.deepEqual(plain(calls[0].body),{provider:'codex',model:'exact-future-model',effort:'low'}); assert.match(source,/id="rModel" aria-label="Exact model for retry"/);
  });
  await test('Project Manager application retry keeps the run choice and exposes no worker pin controls', async () => {
    const h = harness(); h.nodes.set('#dHead', { innerHTML: '' }); h.nodes.set('#dTabs', { innerHTML: '' });
    h.run('S.sel="apply"; S.tasks.set("apply",{id:"apply",role:"worker",pmApply:true,status:"failed",title:"Apply proposal",usage:{input:0,output:0}}); drawDetailHead();');
    assert.match(h.nodes.get('#dHead').innerHTML, /Run Project Manager apply again/);
    assert.match(h.nodes.get('#dHead').innerHTML, /saved Project Manager and reasoning choice/);
    assert.doesNotMatch(h.nodes.get('#dHead').innerHTML, /id="rProv"|id="rModel"|id="rEff"/);
    const calls = []; h.context.request = async (method, route, body) => { calls.push({ route, body: plain(body) }); return {}; };
    h.run('api=request; openTask=()=>{};'); await clickAction(h, 'retry-task');
    assert.deepEqual(calls, [{ route: '/api/tasks/apply/retry', body: { provider: '', model: '', effort: '' } }]);
    h.run('S.tasks.get("apply").status="running"; S.tasks.get("apply").waiting="another editing agent in this folder"; drawDetailHead();');
    assert.match(h.nodes.get('#dHead').innerHTML, /Waiting for another editing agent in this folder/);
  });
  await test('settings tab selection updates roving keyboard semantics as well as appearance', () => {
    const h=harness(); const tabs=['general','subs','connections'].map(id=>({dataset:{id},classList:classList(),setAttribute(name,v){this[name]=v;}})); h.lists.set('.stabs button',tabs);
    const panes=tabs.map(t=>({dataset:{pane:t.dataset.id}})); h.lists.set('.spane',panes);
    h.run('selectSettingsTab("connections")'); assert.deepEqual(tabs.map(t=>t.tabIndex),[-1,-1,0]); assert.deepEqual(tabs.map(t=>t['aria-selected']),['false','false','true']); assert.deepEqual(panes.map(p=>p.hidden),[true,true,false]);
  });
  await test('lead history and inspector disclosures retain explicit expansion through redraws', () => {
    const h=harness(); h.events.toggle[0]({target:{isConnected:true,dataset:{disclosure:'lead:r'},open:true}});
    assert.match(h.run('disclosure("lead:r")'), / open/);
    h.run('S.runs.set("r",{id:"r",threadId:"a",status:"done",taskIds:["planner"]}); S.tasks.set("planner",{id:"planner",runId:"r",threadId:"a",role:"lead",status:"done",title:"Planning"});');
    assert.match(h.run('runCard(S.runs.get("r"))'), /data-disclosure="lead:r" open/);
    h.events.toggle[0]({target:{isConnected:true,dataset:{disclosure:'lead:r'},open:false}}); assert.doesNotMatch(h.run('disclosure("lead:r")'), / open/);
  });
  await test('decision controls capture bounded settings without putting credentials in configuration', () => {
    const h = harness(); settingsFields(h);
    h.nodes.set('#sDecisions', field('', { checked: true }));
    for (const [id, value] of Object.entries({ sDecisionKey: 'DECISIONS_API_KEY', sDecisionCalls: 8, sDecisionRepairs: 0, sDecisionTimeout: 5 })) h.nodes.set('#' + id, field(value));
    const draft = plain(h.run('readSettingsForm()'));
    assert.deepEqual(draft.decisions, { enabled: true, keyRef: 'DECISIONS_API_KEY', maxCalls: 8, maxRepairs: 0, timeoutSeconds: 5 });
    h.context.nextDraft = draft;
    assert.ok(plain(h.run('changedFields(S.config, nextDraft)')).decisions);
  });
  await test('project decision on/off and inherited settings remain distinct', () => {
    const h = harness();
    h.run('threadEdit = {draft:{cwd:"",machine:"",access:"",quality:"",lead:null,strengths:{}}};');
    threadFields(h, { cwd: '', machine: '', access: '', quality: '', lead: null, strengths: {} });
    h.nodes.set('#tDecisions', field('off')); assert.equal(plain(h.run('readThreadForm()')).decisions, false);
    h.nodes.set('#tDecisions', field('on')); assert.equal(plain(h.run('readThreadForm()')).decisions, true);
    h.nodes.set('#tDecisions', field('')); assert.equal(plain(h.run('readThreadForm()')).decisions, null);
  });
  await test('decision history shows distinct assessment and reported token usage and escapes text', () => {
    const h = harness();
    h.context.runFixture = { decisionSettings: {enabled:true}, assessment: {status:'needs-review',criteria:[{text:'<unsafe>',probability:null}]}, decisions:{calls:[{stage:'<script>',status:'fallback',error:'<error>'}],usage:{input:100,cached:90,output:20,estimatedCost:.00001},unknownUsage:1} };
    const rendered = h.run('decisionDetails(runFixture)');
    assert.match(rendered, /Follow-up or verification needed/); assert.match(rendered, /120 reported tokens/);
    assert.match(rendered, /&lt;unsafe&gt;/); assert.doesNotMatch(rendered, /<script>/); assert.match(rendered, /some usage unavailable/);
    assert.match(h.run('decisionDetails({})'), /off for this run/);
    assert.match(h.run('assessmentNotice({assessment:runFixture.assessment})'), /follow-up needed/);
    assert.match(h.run('assessmentNotice({assessment:runFixture.assessment})'), /&lt;unsafe&gt;/);
  });
  console.log(count + ' settings UI checks passed.');
})().catch((err) => { console.error(err); process.exitCode = 1; });
