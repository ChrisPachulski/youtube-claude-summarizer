// Service worker: picks the route and runs a summary.
//
// Route, decided per request through the native host (native_host/yt_claude_host.py):
//   herdr    - Claude Code installed and a Herdr server running: new Herdr workspace.
//   terminal - Claude Code installed, no Herdr: new terminal window running Claude Code.
//   browser  - no native host or no Claude Code: new claude.ai conversation.

import { buildBrowserParts, buildDocument, DEFAULT_BULLETS, BULLET_OPTIONS } from './prompt.js';

const HOST_NAME = 'com.ytclaude.summarizer';
const DETECT_TIMEOUT_MS = 20000;
const SUMMARIZE_TIMEOUT_MS = 120000;
// Long enough to log in to claude.ai and land back on the tab.
const JOB_TTL_MS = 10 * 60 * 1000;
const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;

const ROUTE_LABELS = {
  herdr: 'Claude Code in a new Herdr workspace',
  terminal: 'Claude Code in a new terminal window',
  browser: 'a new claude.ai conversation',
};

export function isVideoUrl(url) {
  return YT_VIDEO_URL.test(url || '');
}

function nativeRequest(message, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let port;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port?.disconnect(); } catch { /* already closed */ }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('native host timed out')), timeoutMs);
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (err) {
      finish(reject, err);
      return;
    }
    port.onMessage.addListener((reply) => finish(resolve, reply));
    port.onDisconnect.addListener(() => finish(reject, new Error(chrome.runtime.lastError?.message || 'native host disconnected')));
    port.postMessage(message);
  });
}

export function routeFromDetection(found) {
  if (!found?.ok || !found.claude_path) return 'browser';
  return found.herdr_running ? 'herdr' : 'terminal';
}

async function detectRoute() {
  // Developer override, see README.
  const { forceRoute } = await chrome.storage.local.get('forceRoute');
  if (forceRoute === 'browser') return { route: 'browser', host: false, error: 'forced to claude.ai by forceRoute' };
  try {
    const found = await nativeRequest({ type: 'detect' }, DETECT_TIMEOUT_MS);
    return { route: routeFromDetection(found), host: true, detect: found };
  } catch (err) {
    return { route: 'browser', host: false, error: err.message };
  }
}

async function getBullets() {
  const { bullets } = await chrome.storage.sync.get({ bullets: DEFAULT_BULLETS });
  return BULLET_OPTIONS.includes(bullets) ? bullets : DEFAULT_BULLETS;
}

// ---- status reporting: popup (if open), badge, and a notification for the end state ----

function broadcast(status) {
  chrome.runtime.sendMessage({ type: 'status', ...status }).catch(() => {});
}

function badge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function notify(title, message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: message.slice(0, 300) });
}

function progress(text) {
  badge('...', '#6b7280');
  broadcast({ state: 'working', text });
}

function done(text) {
  badge('OK', '#15803d');
  setTimeout(() => badge(''), 8000);
  broadcast({ state: 'done', text });
  notify('YouTube summary', text);
}

function failed(text) {
  badge('ERR', '#b91c1c');
  setTimeout(() => badge(''), 15000);
  broadcast({ state: 'error', text });
  notify('YouTube summary failed', text);
}

// ---- transcript from the YouTube tab ----

async function ensureYouTubeScript(tabId) {
  const alive = await chrome.tabs.sendMessage(tabId, { type: 'yt-ping' }).catch(() => null);
  if (!alive) await chrome.scripting.executeScript({ target: { tabId }, files: ['content/youtube.js'] });
}

async function fetchVideo(tabId) {
  await ensureYouTubeScript(tabId);
  const reply = await chrome.tabs.sendMessage(tabId, { type: 'yt-get-transcript' });
  if (!reply?.ok) throw new Error(reply?.error || 'Could not read the transcript.');
  return reply.video;
}

// ---- browser route ----

// A job stays claimable until it is sent or expires, so a reload (Cloudflare check, login
// redirect) on the same tab still finds it. Lookup is by URL token, else by tab id.

// Drops every expired or orphaned claude.ai job, so nothing lingers in browser storage.
export async function sweepJobs(now = Date.now()) {
  const all = await chrome.storage.session.get(null);
  const expiredJobs = Object.keys(all).filter((k) => k.startsWith('job:') && now - all[k].created > JOB_TTL_MS);
  const live = new Set(Object.keys(all).filter((k) => k.startsWith('job:') && !expiredJobs.includes(k)).map((k) => k.slice(4)));
  const orphanTabs = Object.keys(all).filter((k) => k.startsWith('tabjob:') && !live.has(all[k]));
  const stale = [...expiredJobs, ...orphanTabs];
  if (stale.length) await chrome.storage.session.remove(stale);
  return stale;
}

async function openClaudeWeb(video, bullets) {
  await sweepJobs();
  const token = crypto.randomUUID();
  const job = { ...buildBrowserParts(video, bullets), created: Date.now(), title: video.title };
  await chrome.storage.session.set({ [`job:${token}`]: job });
  const tab = await chrome.tabs.create({ url: `https://claude.ai/new#yt-claude=${token}`, active: true });
  await chrome.windows.update(tab.windowId, { focused: true, drawAttention: true }).catch(() => {});
  await chrome.storage.session.set({ [`tabjob:${tab.id}`]: token });
}

async function findJob(token, tabId) {
  const tabKey = `tabjob:${tabId}`;
  const resolved = token || (await chrome.storage.session.get(tabKey))[tabKey];
  if (!resolved) return null;
  const key = `job:${resolved}`;
  const job = (await chrome.storage.session.get(key))[key];
  if (!job || Date.now() - job.created > JOB_TTL_MS) {
    await chrome.storage.session.remove([key, tabKey]);
    return null;
  }
  return { token: resolved, job };
}

async function claimJob(token, tabId) {
  const found = await findJob(token, tabId);
  return found ? { ...found.job, token: found.token } : null;
}

async function finishJob(token, tabId) {
  await chrome.storage.session.remove([`job:${token}`, `tabjob:${tabId}`]);
}

// ---- main flow ----

let running = false;

async function summarizeTab(tab, bulletsOverride) {
  if (running) return { ok: false, message: 'A summary is already starting.' };
  if (!tab || !isVideoUrl(tab.url)) {
    failed('Open a YouTube video first.');
    return { ok: false, message: 'Open a YouTube video first.' };
  }
  running = true;
  try {
    const bullets = BULLET_OPTIONS.includes(bulletsOverride) ? bulletsOverride : await getBullets();
    progress('Reading the transcript...');
    const video = await fetchVideo(tab.id);
    progress('Checking for Claude Code...');
    const { route } = await detectRoute();
    if (route !== 'browser') {
      progress(`Opening ${ROUTE_LABELS[route]}...`);
      const reply = await nativeRequest({ type: 'summarize', video_id: video.videoId, title: video.title, bullets, document: buildDocument(video, bullets) }, SUMMARIZE_TIMEOUT_MS).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        const where = reply.route === 'herdr' ? `Herdr workspace "${reply.workspace_label}"` : `${reply.terminal} window`;
        done(`${bullets}-bullet summary of "${video.title}" started in ${where}. ${reply.message || ''}`.trim());
        return { ok: true, route: reply.route, ...reply };
      }
      progress(`Claude Code launch failed (${reply.message}); using claude.ai instead...`);
    }
    await openClaudeWeb(video, bullets);
    broadcast({ state: 'working', text: 'Opened claude.ai; sending the transcript...' });
    return { ok: true, route: 'browser' };
  } catch (err) {
    failed(err.message);
    return { ok: false, message: err.message };
  } finally {
    running = false;
  }
}

// ---- self-update ----

// An unpacked extension reads its files from the repo folder, but the browser keeps
// running the background script it loaded. After a git pull the extension reloads
// itself, once no summary or claude.ai handoff is in flight (a reload clears them).
const CODE_FILES = ['manifest.json', 'background.js', 'prompt.js', 'popup.html', 'popup.js', 'popup.css', 'content/youtube.js', 'content/claude.js'];
const CODE_CHECK_MINUTES = 5;

export async function codeFingerprint() {
  const texts = await Promise.all(CODE_FILES.map(async (file) => (await fetch(chrome.runtime.getURL(file), { cache: 'no-store' })).text()));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('\0')));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Returns true when it reloads. The new fingerprint is stored first, so a reload that
// does not take can never turn into a reload loop. Skipped on Linux: the setup there
// loads the extension from the command line with Developer mode off, and a reload in
// that state disables it (the browser picks up new code at its next start instead).
export async function reloadIfCodeChanged() {
  if (running) return false;
  if ((await chrome.runtime.getPlatformInfo()).os === 'linux') return false;
  const session = await chrome.storage.session.get(null);
  if (Object.keys(session).some((k) => k.startsWith('job:'))) return false;
  const current = await codeFingerprint();
  const { loadedCode } = await chrome.storage.local.get('loadedCode');
  if (loadedCode === current) return false;
  await chrome.storage.local.set({ loadedCode: current });
  if (!loadedCode) return false;
  chrome.runtime.reload();
  return true;
}

chrome.runtime.onInstalled.addListener(() => {
  codeFingerprint().then((loadedCode) => chrome.storage.local.set({ loadedCode })).catch(() => {});
});
chrome.alarms.create('code-check', { periodInMinutes: CODE_CHECK_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'code-check') reloadIfCodeChanged().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const reply = (promise) => {
    promise.then(sendResponse, (err) => sendResponse({ ok: false, message: String(err?.message || err) }));
    return true;
  };
  switch (message?.type) {
    case 'detect':
      return reply(detectRoute().then((r) => ({ ...r, label: ROUTE_LABELS[r.route] })));
    case 'summarize':
      return reply(chrome.tabs.get(message.tabId).then((tab) => summarizeTab(tab, message.bullets)));
    case 'claude-claim-job':
      return reply(claimJob(message.token, sender.tab?.id).then((job) => ({ job })));
    case 'claude-job-result':
      if (message.ok) {
        finishJob(message.token, sender.tab?.id);
        done(message.message);
      } else {
        failed(message.message);
      }
      return false;
    default:
      return false;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'summarize-video') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await summarizeTab(tab);
});

sweepJobs().catch(() => {});
