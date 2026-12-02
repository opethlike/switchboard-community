'use strict';
// The hub's web server: the dashboard, its live event stream, the files in each
// thread's folder, and the endpoints nodes (other Macs) use to pick up work.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const config = require('./config');
const connections = require('./connections');
const files = require('./files');
const { Orchestrator } = require('./orchestrator');

const WEB = path.join(__dirname, '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const MAX_UPLOAD = 300 << 20;

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (!a.internal && a.family === 'IPv4') out.push(a.address);
  return out;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function startHub(cfg, { quiet, persistConfig = false, exit = () => process.exit(0) } = {}) {
  if (config.readHubRuntime()) throw new Error('Switchboard is already running for this configuration on the main computer. Stop it before starting another.');
  let orch;
  let restarting = false;
  const clients = new Set();
  const liveChecks = new Set(), connectionVersions = new Map(), keyVersions = new Map();
  const bump = (versions, key) => versions.set(key, (versions.get(key) || 0) + 1);
  const saveKey = (name, value) => {
    const keys = config.setKey(name, value);
    bump(keyVersions, name);
    for (const row of cfg.connections || []) if (row.keyRef === name) delete (orch.state.connectionChecks ||= {})[row.id];
    orch.save(); orch.sendStatus();
    return keys;
  };
  setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();

  // Names this hub answers to. Anything else in the Host header is refused, so
  // a web page cannot reach the hub by pointing its own domain at this Mac.
  const hostNames = () => {
    const h = os.hostname().toLowerCase();
    return new Set(['localhost', '127.0.0.1', '[::1]', config.LOCAL_HOST.toLowerCase(), h, h.replace(/\.local$/, ''), h.replace(/\.local$/, '') + '.local', ...lanAddresses(), ...(cfg.allowedHosts || []).map((x) => String(x).toLowerCase())]);
  };
  const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const tokenOf = (req) => {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7);
    const m = /(?:^|;\s*)sb=([^;]+)/.exec(req.headers.cookie || '');
    return m ? decodeURIComponent(m[1]) : '';
  };
  const authed = (req) => isLoopback(req) || safeEqual(tokenOf(req), cfg.token);
  const shareUrl = () => `http://${config.LOCAL_HOST}:${cfg.port}/#token=${cfg.token}`;

  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 8 << 20) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (restarting) return reject(Object.assign(new Error('Switchboard is restarting on the main computer. Reconnect before making changes.'), { status: 503 }));
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('Send valid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });

  // A read error after the headers are out (the file vanished, or cannot be read) just ends that response.
  const pipeFile = (abs, res, range) => { const s = fs.createReadStream(abs, range); s.on('error', () => res.destroy()); s.pipe(res); };
  // One file from a thread's folder, with byte ranges so video and audio can seek.
  function sendFile(req, res, abs, download) {
    let st;
    try { st = fs.statSync(abs); } catch { return json(res, 404, { error: 'No such file' }); }
    if (!st.isFile()) return json(res, 404, { error: 'No such file' });
    const name = path.basename(abs);
    const type = files.mimeOf(name);
    const head = {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    };
    // A page an agent wrote is shown as a document, never run as part of the dashboard.
    if (/html|svg|xml/.test(type)) head['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src data: 'self'; media-src 'self'; style-src 'unsafe-inline'";
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2]) && st.size > 0) {
      let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
      end = Math.min(end, st.size - 1);
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return pipeFile(abs, res, { start, end });
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    pipeFile(abs, res);
  }
  function receiveFile(req, res, root, name) {
    const dir = path.join(root, 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const final = files.uniqueName(dir, files.cleanName(name));
    const abs = path.join(dir, final);
    const out = fs.createWriteStream(abs, { flags: 'wx' });
    let size = 0;
    let failed = false;
    const fail = (code, error) => { if (failed) return; failed = true; out.destroy(); fs.rm(abs, { force: true }, () => {}); if (!res.headersSent) json(res, code, { error }); req.destroy(); };
    req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) fail(413, 'That file is too large to attach (300 MB at most)'); });
    req.on('error', () => fail(400, 'The upload was interrupted'));
    out.on('error', (e) => fail(500, e.message));
    out.on('finish', () => { if (!failed) json(res, 200, { path: path.join('uploads', final), name: final, size, kind: files.kindOf(final) }); });
    req.pipe(out);
  }

  const server = http.createServer(async (req, res) => {
    if (!orch) return json(res, 503, { error: 'Switchboard is still starting on the main computer' });
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
      // A Tailscale name is accepted from the network (where the token is still
      // required), never for requests that arrive from this Mac itself.
      if (!hostNames().has(host) && !(host.endsWith('.ts.net') && !isLoopback(req))) return json(res, 403, { error: 'Unknown host name' });
      if (!orch) return json(res, 503, { error: 'Switchboard is starting on the main computer. Try again in a moment.' });
      const upload = /^\/api\/threads\/[\w-]+\/upload$/.test(p);
      if (req.method !== 'GET') {
        if (restarting) return json(res, 503, { error: 'Switchboard is restarting on the main computer. Reconnect before making changes.' });
        // Only our own page (or a node, which sends no Origin) may change anything.
        const origin = req.headers.origin;
        if (origin) { let oh = ''; try { oh = new URL(origin).host.toLowerCase(); } catch {} if (oh !== String(req.headers.host || '').toLowerCase()) return json(res, 403, { error: 'Cross-site request refused' }); }
        // A DELETE carries no body, and a browser will not send one across sites without asking first.
        if (!upload && req.method !== 'DELETE' && !/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON only' });
      }

      // ---- static dashboard ----
      if (req.method === 'GET' && !p.startsWith('/api/')) {
        let rel = p === '/' ? 'index.html' : p;
        try { rel = decodeURIComponent(rel); } catch {}
        const file = path.normalize(path.join(WEB, rel));
        let st = null;
        try { st = fs.statSync(file); } catch {}
        if (!file.startsWith(WEB + path.sep) || !st || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
        const ext = path.extname(file);
        res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': ext === '.woff2' ? 'public, max-age=604800' : 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        const stream = fs.createReadStream(file);
        stream.on('error', () => res.destroy());      // a file that vanished or cannot be read must not take the hub down
        return stream.pipe(res);
      }

      if (p === '/api/login' && req.method === 'POST') {
        const body = await readBody(req);
        if (!safeEqual(body.token, cfg.token)) return json(res, 401, { error: 'Wrong token' });
        res.setHeader('Set-Cookie', `sb=${encodeURIComponent(cfg.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
        return json(res, 200, { ok: true });
      }
      if (!authed(req)) return json(res, 401, { error: 'Sign in with the access link from the main computer' });
      const GET = req.method === 'GET', POST = req.method === 'POST';
      const m = (re) => re.exec(p);
      let x;

      // ---- live stream ----
      if (p === '/api/events' && GET) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`data: ${JSON.stringify({ type: 'hello', state: orch.snapshot() })}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (p === '/api/state' && GET) return json(res, 200, orch.snapshot());

      // ---- nodes ----
      if (p.startsWith('/api/node/') && POST) {
        const body = await readBody(req);
        if (p === '/api/node/hello') return json(res, 200, orch.nodeHello(body));
        if (p === '/api/node/push') { orch.nodePush(body.id, body.items); return json(res, 200, { ok: true }); }
        if (p === '/api/node/poll') {
          const cmds = await orch.nodePoll(body.id, body.catalog, body.ack, body.commandSession);
          return cmds === null ? json(res, 410, { error: 'Unknown node; say hello again' }) : json(res, 200, { commands: cmds, lean: cfg.lean });
        }
      }

      // ---- threads ----
      if (p === '/api/threads' && POST) return json(res, 200, orch.createThread(await readBody(req)));
      if ((x = m(/^\/api\/threads\/([\w-]+)$/))) {
        if (GET) { const d = orch.threadDetail(x[1]); return d ? json(res, 200, d) : json(res, 404, { error: 'No such project' }); }
        if (req.method === 'PATCH') { const t = orch.updateThread(x[1], await readBody(req)); return t ? json(res, 200, t) : json(res, 404, { error: 'No such project' }); }
        if (req.method === 'DELETE') { orch.deleteThread(x[1]); return json(res, 200, { ok: true }); }
      }
      if ((x = m(/^\/api\/threads\/([\w-]+)\/messages$/)) && POST) {
        const body = await readBody(req);
        try { return json(res, 200, orch.sendMessage(x[1], body.text, { quality: body.quality, files: body.files, intent: body.intent })); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if ((x = m(/^\/api\/threads\/([\w-]+)\/needs$/)) && POST) {
        const t = orch.editNeed(x[1], await readBody(req));
        return t ? json(res, 200, t) : json(res, 404, { error: 'No such project' });
      }
      // The thread's folder: list it, open a file, attach one.
      if ((x = m(/^\/api\/threads\/([\w-]+)\/(files|file|upload)$/))) {
        const th = orch.state.threads[x[1]];
        if (!th) return json(res, 404, { error: 'No such project' });
        const root = orch.root(th);
        if (!root) return json(res, 409, { error: 'This project\'s folder is on another computer, so its files cannot be shown here' });
        if (x[2] === 'files' && GET) {
          if (url.searchParams.get('recent')) return json(res, 200, { root, entries: fs.existsSync(root) ? files.walk(root, { depth: 5, max: 300 }).slice(0, 120) : [] });
          const l = files.list(root, url.searchParams.get('dir') || '');
          return l ? json(res, 200, { root, ...l }) : json(res, 400, { error: 'That folder is outside the project\'s folder' });
        }
        if (x[2] === 'file' && GET) {
          const abs = files.safeJoin(root, url.searchParams.get('path') || '');
          if (!abs) return json(res, 400, { error: 'That path is outside the project\'s folder' });
          return sendFile(req, res, abs, !!url.searchParams.get('download'));
        }
        if (x[2] === 'upload' && POST) return receiveFile(req, res, root, url.searchParams.get('name') || 'file');
      }

      // ---- tasks and runs ----
      if ((x = m(/^\/api\/tasks\/([\w-]+)$/)) && GET) { const d = orch.taskDetail(x[1]); return d ? json(res, 200, d) : json(res, 404, { error: 'No such task' }); }
      if ((x = m(/^\/api\/tasks\/([\w-]+)\/events$/)) && GET) return json(res, 200, { events: orch.taskEvents(x[1]) });
      if ((x = m(/^\/api\/tasks\/([\w-]+)\/cancel$/)) && POST) { orch.cancelTask(x[1]); return json(res, 200, { ok: true }); }
      if ((x = m(/^\/api\/tasks\/([\w-]+)\/retry$/)) && POST) {
        const t = orch.retryTask(x[1], await readBody(req));
        return t ? json(res, 200, t) : json(res, 409, { error: 'That task cannot be re-run right now' });
      }
      // A step waiting to be handed to an app the user runs: open it with the brief copied, take its reply, or skip.
      if ((x = m(/^\/api\/tasks\/([\w-]+)\/handoff$/)) && POST) {
        const body = await readBody(req);
        const r = orch.handOffAction(x[1], body.action, body.text, isLoopback(req));
        return r ? json(res, 200, r) : json(res, 409, { error: 'That step is not waiting to be handed over' });
      }
      if ((x = m(/^\/api\/runs\/([\w-]+)\/(cancel|approve|escalate|feedback)$/)) && POST) {
        const body = await readBody(req);
        if (x[2] === 'cancel') { orch.cancelRun(x[1]); return json(res, 200, { ok: true }); }
        const r = x[2] === 'approve' ? orch.approve(x[1], body.choice, body.approvalId) : x[2] === 'escalate' ? orch.escalate(x[1]) : orch.feedback(x[1], Number(body.v) || 0);
        return r ? json(res, 200, r) : json(res, 409, { error: 'There is nothing to do that to right now' });
      }

      // ---- schedules ----
      if (p === '/api/schedules' && POST) {
        try { return json(res, 200, orch.createSchedule(await readBody(req))); } catch (e) { return json(res, 400, { error: e.message, ...(e.fields ? { fields: e.fields } : {}) }); }
      }
      if ((x = m(/^\/api\/schedules\/([\w-]+)$/))) {
        if (req.method === 'PATCH') { const s = orch.updateSchedule(x[1], await readBody(req)); return s ? json(res, 200, s) : json(res, 404, { error: 'No such schedule' }); }
        if (req.method === 'DELETE') { orch.deleteSchedule(x[1]); return json(res, 200, { ok: true }); }
      }
      if ((x = m(/^\/api\/schedules\/([\w-]+)\/run$/)) && POST) {
        const s = orch.state.schedules[x[1]];
        if (!s) return json(res, 404, { error: 'No such schedule' });
        try { return json(res, 200, orch.sendMessage(s.threadId, s.text, { scheduled: true })); } catch (e) { return json(res, 400, { error: e.message }); }
      }

      // ---- settings ----
      // The CLI checks that it is talking to this configuration's running hub
      // before changing anything. A listener belonging to another home is not
      // permission to fall back to writing its files directly.
      if (p === '/api/runtime' && GET) {
        if (!isLoopback(req)) return json(res, 403, { error: 'Open this on the main computer itself' });
        return json(res, 200, { kind: 'switchboard-hub', home: path.resolve(config.HOME), port: cfg.port, lan: cfg.lan });
      }
      if (p === '/api/connections' && GET) return json(res, 200, { ...orch.connectionView(), revision: config.revision(cfg) });
      if ((x = m(/^\/api\/connections\/([a-z0-9_-]+)\/key$/)) && req.method === 'PUT') {
        if (!isLoopback(req)) return json(res, 403, { error: 'Add keys on the main computer itself' });
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['expectedFingerprint', 'value'].includes(key))) return json(res, 400, { error: 'Send the saved connection fingerprint and its new key value' });
        const row = (cfg.connections || []).find((entry) => entry.id === x[1]);
        if (!row) return json(res, 404, { error: 'Save this connection before adding its key' });
        if (body.expectedFingerprint !== connections.fingerprint(row)) return json(res, 409, { error: 'This connection changed. Save and review its current setup before changing its key.' });
        if (row.kind !== 'key' || !row.keyRef || !['hub', orch.hubId].includes(row.machine)) return json(res, 400, { error: 'Choose a key connection on the main computer and save its key name first' });
        try { return json(res, 200, { keys: saveKey(row.keyRef, body.value), ...orch.connectionView(), revision: config.revision(cfg) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if ((x = m(/^\/api\/connections\/([a-z0-9_-]+)\/check$/)) && POST) {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['expectedFingerprint', 'confirmed', 'mode'].includes(key)) || (body.confirmed !== undefined && typeof body.confirmed !== 'boolean') || (body.mode !== undefined && !['local', 'live'].includes(body.mode)) || (body.mode === 'live' && body.confirmed)) return json(res, 400, { error: 'Send a connection fingerprint, optional confirmation, and local or live check mode' });
        const row = (cfg.connections || []).find((entry) => entry.id === x[1]);
        if (!row) return json(res, 404, { error: 'No such connection' });
        if (body.expectedFingerprint !== connections.fingerprint(row)) return json(res, 409, { error: 'This connection changed. Reload and review its account and setup before checking it.' });
        if (liveChecks.has(row.id)) return json(res, 409, { error: 'A service test is already running for this connection. Wait for its result.' });
        const ctx = orch.connectionContext();
        const proof = connections.check(row, ctx, body);
        const previous = ctx.checks?.[row.id];
        if (!body.confirmed && previous?.fingerprint === proof.fingerprint) proof.confirmed = previous.confirmed === true;
        if (body.mode === 'live') {
          if (row.kind !== 'key' || row.service !== 'elevenlabs') return json(res, 400, { error: 'A live account-details test is available only for ElevenLabs key connections' });
          const readiness = connections.status(row, cfg, ctx);
          if (readiness.status !== 'ready') return json(res, 400, { error: readiness.message });
          let key;
          try { key = config.loadKeys()[row.keyRef]; } catch { return json(res, 400, { error: 'Saved keys could not be read. Repair the key store on the main computer before testing.' }); }
          if (!key) return json(res, 400, { error: 'Save the key before testing this connection' });
          const identity = connections.keyIdentity(key), version = connectionVersions.get(row.id) || 0, keyVersion = keyVersions.get(row.keyRef) || 0;
          liveChecks.add(row.id);
          try {
            const verification = await connections.testService(row, key);
            if (restarting || orch.stopped) return json(res, 503, { error: 'The main computer is restarting. Reconnect before testing again.' });
            const latest = (cfg.connections || []).find((entry) => entry.id === row.id);
            let currentIdentity;
            try { currentIdentity = connections.keyIdentity(config.loadKeys()[row.keyRef]); } catch {}
            if (!latest || connections.fingerprint(latest) !== proof.fingerprint || currentIdentity !== identity || (connectionVersions.get(row.id) || 0) !== version || (keyVersions.get(row.keyRef) || 0) !== keyVersion) return json(res, 409, { error: 'This connection or its saved key changed during the test. Review the saved setup and test again.' });
            proof.verification = verification; proof.keyIdentity = identity;
          } finally { liveChecks.delete(row.id); }
        } else if (previous?.fingerprint === proof.fingerprint && previous.keyIdentity && previous.keyIdentity === ctx.keyIdentities?.[row.keyRef]) {
          proof.verification = previous.verification; proof.keyIdentity = previous.keyIdentity;
        }
        (orch.state.connectionChecks ||= {})[row.id] = proof;
        orch.save(); orch.sendStatus();
        return json(res, 200, { ...orch.connectionView(), revision: config.revision(cfg) });
      }
      if (p === '/api/config' && GET) return json(res, 200, config.publicView(cfg));
      if (p === '/api/config' && req.method === 'PUT') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Settings must be an object' });
        const { _revision, ...patch } = body;
        if (_revision !== undefined && _revision !== config.revision(cfg)) return json(res, 409, { error: 'Settings changed in another window. Reload settings and review your changes before saving.' });
        const before = new Map((cfg.connections || []).map((row) => [row.id, connections.fingerprint(row)]));
        config.applyPatch(cfg, patch);
        if (Object.hasOwn(patch, 'connections')) {
          // An edit or removal revokes the old confirmation even if someone
          // later restores the same metadata values.
          const current = new Map((cfg.connections || []).map((row) => [row.id, connections.fingerprint(row)]));
          for (const id of new Set([...before.keys(), ...current.keys()])) if (before.get(id) !== current.get(id)) bump(connectionVersions, id);
          for (const [id, proof] of Object.entries(orch.state.connectionChecks || {})) if (current.get(id) !== proof.fingerprint) delete orch.state.connectionChecks[id];
          orch.save();
        }
        orch.send('config', { config: config.publicView(cfg) });
        if (Object.hasOwn(patch, 'maxParallel')) orch._pumpAll();
        if (Object.hasOwn(patch, 'connections') || Object.hasOwn(patch, 'decisions') || Object.hasOwn(patch, 'disabledProviders') || Object.hasOwn(patch, 'muse')) orch.sendStatus();
        return json(res, 200, config.publicView(cfg));
      }
      if (p === '/api/profile' && req.method === 'PUT') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Shared context must be an object' });
        config.saveProfile(body.text, body.expected);
        orch.send('profile', { profile: config.loadProfile() });
        return json(res, 200, { profile: config.loadProfile() });
      }
      // Keys and the access link are handled only on the hub Mac itself, so they never cross the network in the clear.
      if (p === '/api/keys' && req.method === 'PUT') {
        if (!isLoopback(req)) return json(res, 403, { error: 'Add keys on the main computer itself' });
        const body = await readBody(req);
        try { return json(res, 200, { keys: saveKey(body.name, body.value) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/share' && GET) {
        if (!isLoopback(req)) return json(res, 403, { error: 'Open this on the main computer itself' });
        return json(res, 200, { lan: cfg.lan, url: shareUrl(), hub: `http://${config.LOCAL_HOST}:${cfg.port}`, token: cfg.token });
      }
      if (p === '/api/token' && POST) {
        if (!isLoopback(req)) return json(res, 403, { error: 'Open this on the main computer itself' });
        config.rotateToken(cfg);
        return json(res, 200, { url: shareUrl() });
      }
      if (p === '/api/refresh' && POST) { await orch.refresh(); return json(res, 200, { machines: orch.machineList() }); }
      if ((x = m(/^\/api\/providers\/(\w+)\/test$/)) && POST) return json(res, 200, await orch.testProvider(x[1], (await readBody(req)).machine));
      // The login service starts the hub again as soon as it exits, on whatever code is on disk.
      if (p === '/api/restart' && GET) return json(res, 200, orch.restartImpact());
      if (p === '/api/restart' && POST) {
        if (!orch.isService()) return json(res, 409, { error: 'Switchboard was started by hand on this main computer, so it cannot restart itself. Stop it and start it again in Terminal.' });
        const body = await readBody(req);
        const impact = orch.restartImpact();
        if ((impact.running || impact.interruptedRuns.length) && (body.confirm !== true || body.impactRevision !== impact.revision)) return json(res, 423, { error: 'Review the current work and confirm the restart. The impact may have changed since you opened the preview.', impact });
        if (body.impactRevision !== undefined && body.impactRevision !== impact.revision) return json(res, 423, { error: 'The restart impact has changed. Review it again before restarting.', impact });
        restarting = true;
        orch.shutdown();
        json(res, 200, { ok: true, impact });
        return void setTimeout(exit, 250);
      }
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      if (!res.headersSent) json(res, Number.isInteger(e.status) && e.status >= 400 && e.status <= 599 ? e.status : 500, { error: e.message, ...(e.fields ? { fields: e.fields } : {}) });
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    let runtime;
    const clearRuntime = () => { if (runtime) config.clearHubRuntime(runtime); };
    server.once('close', () => { clearRuntime(); process.removeListener('exit', clearRuntime); });
    server.once('error', (e) => { orch?.shutdown(); reject(e); });
    server.listen(cfg.port, cfg.lan ? '0.0.0.0' : '127.0.0.1', async () => {
      try {
      if (!cfg.port) cfg.port = server.address().port;
      runtime = config.registerHubRuntime(cfg.port);
      process.once('exit', clearRuntime);
      // Startup flags may change the saved port or sharing mode. Only the hub
      // that owns this home may persist them; a losing starter must write nothing.
      if (persistConfig) config.save(cfg);
      // Recovery writes shared state, so only the registered hub may construct it.
      orch = new Orchestrator(cfg);
      orch.on('broadcast', (msg) => {
        const data = `data: ${JSON.stringify(msg)}\n\n`;
        for (const res of clients) res.write(data);
      });
      await orch.refresh();
      if (!quiet) {
        console.log(`\n  Switchboard ${config.VERSION} hub is running on ${cfg.machineName}\n`);
        console.log(`  This computer     http://localhost:${cfg.port}`);
        // The link carries the access token, so it is shown on request rather than written to a log.
        console.log(cfg.lan ? '  Other computers   run `switchboard link` on this main computer for the link' : '  Other computers   off (start with --lan to share this view on your network)');
        const cat = orch.machines.get(orch.hubId).catalog;
        console.log('');
        for (const [k, c] of Object.entries(cat)) {
          if (k === 'muse' && !(cfg.muse && cfg.muse.enabled) && !c.installed) continue;
          console.log(`  ${c.label.padEnd(8)} ${!c.installed ? 'not installed' : c.authed ? 'ready' : 'needs sign-in'}${c.hint ? `  ->  ${c.hint}` : ''}`);
        }
        console.log('');
      }
      resolve({ server, orch });
      } catch (e) { orch?.shutdown(); server.close(); reject(e); }
    });
  });
}

module.exports = { startHub };
