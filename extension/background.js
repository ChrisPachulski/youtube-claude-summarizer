// Service worker: picks the route and runs a summary.
//
// Routes. The popup's Web / App / Code / Herdr / IDE toggle picks one (stored per machine);
// a route this machine cannot use falls back to the automatic choice, which is the
// first of herdr, terminal, browser that the native host (native_host/) reports:
//   herdr    - Claude Code installed and a Herdr server running: a new tab in the one
//              Herdr workspace every summary shares.
//   terminal - Claude Code installed: new terminal window running Claude Code.
//   app      - Claude desktop app installed: the helper opens a new chat through the
//              app's claude:// link with the message filled in; a transcript too long for
//              the link goes on the clipboard (browser API, the same on every OS).
//   ide      - Anthropic's Claude Code extension in VS Code, Cursor, Windsurf, VS Code
//              Insiders or VSCodium: the helper opens <scheme>://anthropic.claude-code/open
//              with the prompt filled in; the user presses Enter there.
//   browser  - always: new claude.ai conversation. Every other route falls back to it.

import { appHandoff, buildBrowserParts, buildDocument, CUSTOM, DEFAULT_BULLETS, isLength } from './prompt.js';

const HOST_NAME = 'com.ytclaude.summarizer';
const DETECT_TIMEOUT_MS = 20000;
const SUMMARIZE_TIMEOUT_MS = 120000;
// Long enough to log in to claude.ai and land back on the tab.
const JOB_TTL_MS = 10 * 60 * 1000;
const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;

export const ROUTES = ['browser', 'app', 'terminal', 'herdr', 'ide'];
// Short names for a route that failed, in the fallback message.
const ROUTE_NAMES = { herdr: 'Herdr', terminal: 'Claude Code terminal', app: 'Claude app', ide: 'IDE' };
const ROUTE_LABELS = {
  herdr: 'Claude Code in a new tab of the Herdr workspace "YouTube summaries"',
  terminal: 'Claude Code in a new terminal window',
  app: 'a new chat in the Claude app',
  ide: 'a new Claude Code tab in your editor, prompt filled in',
  browser: 'a new claude.ai conversation',
};
// Oldest helper that understands routes, custom prompts, the app and the IDE.
const MIN_HOST_VERSION = '1.2.0';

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

export function availableRoutes(found) {
  const ok = Boolean(found?.ok);
  return {
    browser: true,
    app: ok && Boolean(found.claude_app),
    terminal: ok && Boolean(found.claude_path),
    herdr: ok && Boolean(found.claude_path) && Boolean(found.herdr_running),
    ide: ok && Array.isArray(found.ide_editors) && found.ide_editors.length > 0,
  };
}

// The stored choice when this machine can use it, else the automatic route.
export function pickRoute(available, preference, automatic) {
  return ROUTES.includes(preference) && available[preference] ? preference : automatic;
}

export function olderVersion(version, minimum) {
  const parts = (v) => String(v || '0').split('.').map((n) => Number(n) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  }
  return false;
}

async function detectRoute() {
  const { forceRoute, route: preference } = await chrome.storage.local.get(['forceRoute', 'route']);
  const finish = (r) => ({ ...r, preference: preference || null, chosen: pickRoute(r.available, preference, r.route) });
  // Developer override, see README.
  if (forceRoute === 'browser') return finish({ route: 'browser', available: availableRoutes(null), host: false, error: 'forced to claude.ai by forceRoute' });
  try {
    const found = await nativeRequest({ type: 'detect' }, DETECT_TIMEOUT_MS);
    return finish({ route: routeFromDetection(found), available: availableRoutes(found), host: true, detect: found, helperOutdated: olderVersion(found?.host_version, MIN_HOST_VERSION) });
  } catch (err) {
    return finish({ route: 'browser', available: availableRoutes(null), host: false, error: err.message });
  }
}

async function getLength() {
  const { bullets } = await chrome.storage.sync.get({ bullets: DEFAULT_BULLETS });
  return isLength(bullets) ? bullets : DEFAULT_BULLETS;
}

async function getCustomPrompt() {
  const { customPrompt } = await chrome.storage.sync.get({ customPrompt: '' });
  return typeof customPrompt === 'string' ? customPrompt : '';
}

export function lengthWords(length) {
  return length === CUSTOM ? 'Custom-prompt' : `${length}-bullet`;
}

// ---- clipboard, for the Claude app route ----

// Same browser APIs on Windows, macOS and Linux. Chrome 157+ lets a service worker with
// "clipboardWrite" write directly; earlier versions need an offscreen document (Chrome
// docs, chrome.offscreen). Returns which path copied the text.
const OFFSCREEN_URL = 'offscreen.html';

export async function copyToClipboard(text) {
  if (globalThis.navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return 'service-worker';
    } catch { /* Chrome 156 or earlier: use the offscreen document */ }
  }
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (!open.length) {
    await chrome.offscreen.createDocument({ url: OFFSCREEN_URL, reasons: ['CLIPBOARD'], justification: 'Copy the summary prompt for the Claude desktop app.' });
  }
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'offscreen-copy', text });
    if (!reply?.ok) throw new Error(reply?.error || 'Could not copy the prompt to the clipboard.');
    return 'offscreen';
  } finally {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function openClaudeApp(video, length, customPrompt) {
  const { prefill, clipboard } = appHandoff(video, length, customPrompt);
  if (clipboard) await copyToClipboard(clipboard);
  const reply = await nativeRequest({ type: 'open-app', prefill }, DETECT_TIMEOUT_MS);
  return { ...reply, pasteNeeded: Boolean(clipboard) };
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

async function openClaudeWeb(video, length, customPrompt) {
  await sweepJobs();
  const token = crypto.randomUUID();
  const job = { ...buildBrowserParts(video, length, customPrompt), created: Date.now(), title: video.title };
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

// options: bullets (5, 10 or 'custom'), customPrompt, route; each falls back to the stored choice.
async function summarizeTab(tab, options = {}) {
  if (running) return { ok: false, message: 'A summary is already starting.' };
  if (!tab || !isVideoUrl(tab.url)) {
    failed('Open a YouTube video first.');
    return { ok: false, message: 'Open a YouTube video first.' };
  }
  running = true;
  try {
    const length = isLength(options.bullets) ? options.bullets : await getLength();
    const customPrompt = typeof options.customPrompt === 'string' ? options.customPrompt : await getCustomPrompt();
    const what = lengthWords(length);
    progress('Reading the transcript...');
    const video = await fetchVideo(tab.id);
    progress('Checking where to open it...');
    const detection = await detectRoute();
    const route = pickRoute(detection.available, options.route ?? detection.preference, detection.route);
    let fallbackReason = null;
    if (route === 'app') {
      progress(`Opening ${ROUTE_LABELS.app}...`);
      const reply = await openClaudeApp(video, length, customPrompt).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        const paste = (await chrome.runtime.getPlatformInfo()).os === 'mac' ? 'Cmd+V' : 'Ctrl+V';
        const next = reply.pasteNeeded
          ? `the instructions are in the message box and the transcript is on the clipboard. Press ${paste}, then Enter.`
          : 'the message box holds the prompt and transcript. Press Enter.';
        done(`Claude app opened for the ${what} summary of "${video.title}": ${next}`);
        return { ok: true, route: 'app', pasteNeeded: reply.pasteNeeded };
      }
      fallbackReason = `${ROUTE_NAMES.app} failed: ${reply.message}`;
      progress(`${fallbackReason}. Using claude.ai instead...`);
    } else if (route !== 'browser') {
      progress(`Opening ${ROUTE_LABELS[route]}...`);
      const job = { type: route === 'ide' ? 'open-ide' : 'summarize', route, video_id: video.videoId, title: video.title, bullets: length, document: buildDocument(video, length, customPrompt) };
      const reply = await nativeRequest(job, SUMMARIZE_TIMEOUT_MS).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        if (route === 'ide') {
          done(`${what} summary of "${video.title}": the prompt is filled in in ${reply.editor || 'your editor'}'s Claude Code tab. Press Enter in the editor to run it.`);
          return { ok: true, route: 'ide', ...reply };
        }
        const where = reply.route === 'herdr' ? `Herdr tab "${reply.tab_label}" of workspace "${reply.workspace_label}"` : `${reply.terminal} window`;
        done(`${what} summary of "${video.title}" started in ${where}. ${reply.message || ''}`.trim());
        return { ok: true, route: reply.route, ...reply };
      }
      fallbackReason = `${ROUTE_NAMES[route]} failed: ${reply.message}`;
      progress(`${fallbackReason}. Using claude.ai instead...`);
    }
    await openClaudeWeb(video, length, customPrompt);
    // The popup closes when claude.ai takes focus, so the reason also goes in a notification that stays.
    if (fallbackReason) notify('YouTube summary sent to claude.ai instead', fallbackReason);
    broadcast({ state: 'working', text: fallbackReason ? `${fallbackReason}. Opened claude.ai instead; sending the transcript...` : 'Opened claude.ai; sending the transcript...' });
    return fallbackReason ? { ok: true, route: 'browser', fallbackReason } : { ok: true, route: 'browser' };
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
const CODE_FILES = ['manifest.json', 'background.js', 'prompt.js', 'popup.html', 'popup.js', 'popup.css', 'offscreen.html', 'offscreen.js', 'content/youtube.js', 'content/claude.js'];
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
      return reply(detectRoute().then((r) => ({ ...r, labels: ROUTE_LABELS, label: ROUTE_LABELS[r.chosen] })));
    case 'summarize':
      return reply(chrome.tabs.get(message.tabId).then((tab) => summarizeTab(tab, { bullets: message.bullets, customPrompt: message.customPrompt, route: message.route })));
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
