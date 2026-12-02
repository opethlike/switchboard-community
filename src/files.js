'use strict';
// A thread's working folder, as the dashboard and the lead see it: listing,
// safe paths, uploads, and the reports Switchboard saves from long results.
const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
};
const TEXT = /\.(md|txt|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|env|sh|zsh|bash|py|js|mjs|cjs|ts|tsx|jsx|css|scss|html?|xml|plist|sql|rb|go|rs|swift|java|kt|c|h|cpp|cs|php|lua|r|srt|vtt|gitignore|dockerfile)$/i;
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.DS_Store', '.pytest_cache', '.mypy_cache', '.next', 'dist-info']);
const REPORTS = path.join('.switchboard', 'reports');

function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  const mime = MIME[ext] || '';
  if (ext === '.md') return 'markdown';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (TEXT.test(name) || !ext) return 'text';
  return 'file';
}
function mimeOf(name) {
  const ext = path.extname(name).toLowerCase();
  return MIME[ext] || (TEXT.test(name) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}

// rel must stay inside root, including through symlinks. Returns the absolute path or null.
function safeJoin(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, String(rel || '').replace(/^[/\\]+/, ''));
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  try {
    const realBase = fs.realpathSync(base);
    const real = fs.realpathSync(abs);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) return null;
  } catch (e) { if (e.code !== 'ENOENT') return null; }
  return abs;
}

function list(root, rel = '') {
  const dir = safeJoin(root, rel);
  if (!dir) return null;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { dir: rel, entries: [] }; }
  const entries = [];
  for (const name of names) {
    if (name === '.DS_Store') continue;
    let st;
    try { st = fs.statSync(path.join(dir, name)); } catch { continue; }
    entries.push({ name, path: path.join(rel, name), dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs, kind: st.isDirectory() ? 'dir' : kindOf(name) });
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { dir: rel, entries: entries.slice(0, 600) };
}

// Every file under root (a few levels deep), newest first. For the lead's
// planning prompt and the dashboard's "recent" view.
function walk(root, { depth = 4, max = 400 } = {}) {
  const out = [];
  const visit = (rel, d) => {
    if (out.length >= max) return;
    let names = [];
    try { names = fs.readdirSync(path.join(root, rel)); } catch { return; }
    for (const name of names) {
      if (SKIP.has(name) || out.length >= max) continue;
      const r = path.join(rel, name);
      let st;
      try { st = fs.lstatSync(path.join(root, r)); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (d < depth) visit(r, d + 1); }
      else out.push({ path: r, size: st.size, mtime: st.mtimeMs, kind: kindOf(name) });
    }
  };
  visit('', 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);
function ago(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
}
// What is in the folder, as a few lines of text for the lead.
function digest(root, max = 60) {
  const files = walk(root, { depth: 4, max: 1500 });
  if (!files.length) return '(empty)';
  const lines = files.slice(0, max).map((f) => `- ${f.path}  (${fmtSize(f.size)}, ${ago(f.mtime)})`);
  if (files.length > max) lines.push(`- ... and ${files.length - max} older files`);
  return lines.join('\n');
}

const slug = (s, n = 48) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, n).replace(/-$/, '') || 'result';
function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let out = name;
  for (let i = 2; fs.existsSync(path.join(dir, out)) && i < 500; i++) out = `${stem}-${i}${ext}`;
  return out;
}
const cleanName = (name) => path.basename(String(name || 'file')).replace(/[\u0000-\u001f<>:"|?*\\/]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';

// Save a worker's long result as a Markdown file in the thread's folder, so it
// is never trimmed, later workers can read it, and you can open it.
function saveReport(root, title, text, when = new Date()) {
  const dir = path.join(root, REPORTS);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}-${String(when.getHours()).padStart(2, '0')}${String(when.getMinutes()).padStart(2, '0')}`;
  const name = uniqueName(dir, `${stamp}-${slug(title)}.md`);
  fs.writeFileSync(path.join(dir, name), /^#\s/.test(text.trimStart()) ? text : `# ${title}\n\n${text}`);
  return path.join(REPORTS, name);
}

module.exports = { MIME, REPORTS, kindOf, mimeOf, safeJoin, list, walk, digest, slug, uniqueName, cleanName, saveReport, fmtSize, ago };
