'use strict';
// Apps you run yourself that the Project Manager can hand a step to: the Muse app, the
// ChatGPT app. They are built to be talked to and have no command line, so
// Switchboard cannot start one working. What it can do is write the brief, put
// it on the clipboard, bring the app to the front, and wait for the result:
// either the report the brief asks the app to save in the thread's folder, or
// the reply you paste back.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TARGETS = {
  'muse-app': {
    name: 'Muse', app: 'Muse',
    can: 'Meta\'s personal agent on this computer. With the user\'s approval it acts inside their own apps and browser: Messages, Mail, Calendar, Notes, files, and web forms and sites they are already signed in to (YouTube Studio, a bank, a store).',
  },
  'chatgpt-app': {
    name: 'ChatGPT', app: 'ChatGPT',
    can: 'the user\'s ChatGPT app. It has their saved memory and past chats (which workers cannot see), and its agent mode can work on websites.',
  },
  'flow-app': {
    name: 'Google Flow', url: 'https://labs.google/fx/tools/flow',
    can: 'Google\'s subscription web app for Veo video and image generation. This is an assisted handoff: the user reviews the prompt, signed-in Google account, available quota and credit estimate, generates the media, then saves it in the working folder and returns its path. Do not purchase credits or claim automatic generation.',
  },
  'gemini-app': {
    name: 'Gemini web app', url: 'https://gemini.google.com/app',
    can: 'Google\'s subscription web app for supported image and Lyria music generation. This is an assisted handoff: the user checks their Google account, feature availability and quota, submits the prompt, saves the media in the working folder and returns its path. Do not buy credits or claim that Antigravity\'s sign-in proves web-app access.',
  },
};
const OFF = process.env.SWITCHBOARD_FAKE === '1';        // tests never touch the clipboard or open apps

// "muse-app", "Muse app", "museapp" and "muse_app" all mean the same target.
function resolve(use) {
  const k = String(use || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!k.endsWith('app')) return '';
  return Object.keys(TARGETS).find((id) => id.replace(/-/g, '') === k) || '';
}

function installed(id) {
  const t = TARGETS[id];
  if (!t) return false;
  if (OFF) return true;
  if (t.url) return process.platform === 'darwin'; // can open a fixed web URL; no sign-in claim
  return ['/Applications', path.join(os.homedir(), 'Applications')].some((dir) => fs.existsSync(path.join(dir, `${t.app}.app`)));
}
// Which of these apps are on this computer: { 'muse-app': { name, installed }, ... }
function detect() {
  return Object.fromEntries(Object.entries(TARGETS).map(([id, t]) => [id, { name: t.name, installed: installed(id), ...(t.url ? { web: true } : {}) }]));
}

// Put the brief on this computer's clipboard and bring the app forward. The paste and
// the send stay with you: typing into another app would need macOS Accessibility
// access and would break whenever that app's window changed.
function open(id, text) {
  const t = TARGETS[id];
  if (!t || OFF || process.platform !== 'darwin') return false;
  try {
    const copy = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    copy.on('error', () => {});
    copy.stdin.on('error', () => {});
    copy.stdin.end(String(text || ''));
    const app = spawn('open', t.url ? [t.url] : ['-a', t.app], { stdio: 'ignore', detached: true });
    app.on('error', () => {});
    app.unref();
    return true;
  } catch { return false; }
}

module.exports = { TARGETS, resolve, installed, detect, open };
