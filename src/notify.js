'use strict';
// Telling you when something finished or needs you. A banner on the hub Mac,
// and, if you set a topic in Settings, a push to your phone through ntfy.sh.
const { execFile } = require('child_process');

const OFF = process.env.SWITCHBOARD_FAKE === '1';        // tests stay silent
const quote = (s) => '"' + String(s || '').replace(/[\\"]/g, '\\$&').replace(/[\r\n]+/g, ' ').slice(0, 180) + '"';

function mac(title, body) {
  if (OFF || process.platform !== 'darwin') return;
  execFile('osascript', ['-e', `display notification ${quote(body)} with title "Switchboard" subtitle ${quote(title)}`], { timeout: 5000 }, () => {});
}

// Only the thread's title and a one-line status leave the Mac, never the content.
async function ntfy(topic, title, body, click) {
  if (OFF || !topic) return;
  try {
    await fetch('https://ntfy.sh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ topic, title: String(title).slice(0, 120), message: String(body).slice(0, 300), ...(click ? { click } : {}) }),
    });
  } catch {}
}

module.exports = { mac, ntfy };
