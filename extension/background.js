// Service worker: picks the model and route and runs a summary.
//
// Model. The popup's "Model" dropdown picks Claude (the default), Gemini or Codex (stored per
// machine). Each model remembers its own route.
// Routes. The popup's "Opens in" dropdown (Web / App / Code or CLI / Herdr / IDE) picks one.
// With no stored choice, or one this machine cannot use, the route is browser (Web).
// What the native host (native_host/) reports decides which routes this machine can use:
//   herdr    - the model's CLI (Claude Code; Antigravity CLI or Gemini CLI; Codex CLI)
//              installed and a Herdr server running: a new tab in the one Herdr workspace
//              every summary shares.
//   rex      - the model's CLI installed and a Rex server running: a new window in the one Rex
//              session "YouTube summaries" (made on first use).
//   terminal - the model's CLI installed: new terminal window running it on the transcript.
//   app      - Claude: the Claude desktop app, through its claude:// link with the message
//              filled in; a transcript too long for the link goes on the clipboard.
//              Codex: the Codex desktop app (ChatGPT), through codex://new with a prompt
//              that points at the transcript file. Gemini has no app route.
//   ide      - Claude only: Anthropic's Claude Code extension in VS Code, Cursor, Windsurf,
//              VS Code Insiders or VSCodium, through <scheme>://anthropic.claude-code/open
//              with the prompt filled in; the user presses Enter there.
//   browser  - always: a new conversation on claude.ai, gemini.google.com or chatgpt.com.
//              Every other route falls back to it.

import { appHandoff, buildBrowserParts, buildDocument, CUSTOM, DEFAULT_BULLETS, isLength } from './prompt.js';
import { APP_NAMES, availableRoutes, choiceKeys, claudeFullId, cleanChoice, DEFAULT_PROVIDER, editorIdOf, isEditorRoute, isProvider, pickRoute, PROVIDERS, routeKey, routeLabels, routeName, WEB, webChoice } from './routes.js';

export { availableRoutes, pickRoute, ROUTES } from './routes.js';

const HOST_NAME = 'com.ytclaude.summarizer';
const DETECT_TIMEOUT_MS = 20000;
const SUMMARIZE_TIMEOUT_MS = 120000;
// Long enough to log in to the website and land back on the tab.
const JOB_TTL_MS = 10 * 60 * 1000;
const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;

// Oldest helper that understands the model choice and lists each editor (VS Code forks, T3 Code).
const MIN_HOST_VERSION = '1.4.0';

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

export function olderVersion(version, minimum) {
  const parts = (v) => String(v || '0').split('.').map((n) => Number(n) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  }
  return false;
}

// The model to use: the one asked for, else the stored one, else Claude.
async function storedChoices(requested) {
  const choiceNames = PROVIDERS.flatMap((p) => Object.values(choiceKeys(p)));
  const stored = await chrome.storage.local.get(['forceRoute', 'provider', 'claudeSeen', ...PROVIDERS.map(routeKey), ...choiceNames]);
  const provider = isProvider(requested) ? requested : isProvider(stored.provider) ? stored.provider : DEFAULT_PROVIDER;
  const preferences = Object.fromEntries(PROVIDERS.map((p) => [p, stored[routeKey(p)] || null]));
  // The model and effort the popup picked per provider; empty means Default.
  const picked = Object.fromEntries(PROVIDERS.map((p) => [p, { model: stored[choiceKeys(p).model] || null, effort: stored[choiceKeys(p).effort] || null }]));
  return { provider, preferences, picked, claudeSeen: stored.claudeSeen || {}, forceRoute: stored.forceRoute };
}

// refresh: the popup asks the helper to re-read slow model lists (agy models); a summary never waits on that.
async function detectRoute(requestedProvider, refresh = false) {
  const { provider, preferences, picked, claudeSeen, forceRoute } = await storedChoices(requestedProvider);
  const preference = preferences[provider];
  const finish = (r) => ({ ...r, provider, preferences, preference, claudeSeen, choices: Object.fromEntries(PROVIDERS.map((p) => [p, cleanChoice(p, r.detect, picked[p])])), labels: routeLabels(provider, r.detect), available: availableRoutes(r.detect, provider), chosen: pickRoute(availableRoutes(r.detect, provider), preference) });
  // Developer override, see README.
  if (forceRoute === 'browser') return finish({ route: 'browser', detect: null, host: false, error: 'forced to the website by forceRoute' });
  try {
    const found = await nativeRequest(refresh ? { type: 'detect', refresh: true } : { type: 'detect' }, DETECT_TIMEOUT_MS);
    return finish({ route: 'browser', host: true, detect: found, helperOutdated: olderVersion(found?.host_version, MIN_HOST_VERSION) });
  } catch (err) {
    return finish({ route: 'browser', detect: null, host: false, error: err.message });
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

async function openClaudeApp(video, length, customPrompt, choice = {}, claudeSeen = {}) {
  const { prefill, clipboard } = appHandoff(video, length, customPrompt);
  if (clipboard) await copyToClipboard(clipboard);
  const model = claudeFullId(choice.model, claudeSeen);
  const reply = await nativeRequest({ type: 'open-app', prefill, ...(model ? { model } : {}) }, DETECT_TIMEOUT_MS);
  return { ...reply, pasteNeeded: Boolean(clipboard) };
}

// Codex and Antigravity desktop apps: the helper writes the transcript file. For Codex it runs the summary
// in the background and opens the finished thread; Antigravity opens with the prompt filled in.
async function openAgentApp(provider, video, length, customPrompt, choice = {}) {
  const pick = provider === 'codex' ? { model: choice.model || undefined, effort: choice.effort || undefined } : {};
  const job = { type: 'open-app', provider, video_id: video.videoId, title: video.title, bullets: length, document: buildDocument(video, length, customPrompt), ...pick };
  return nativeRequest(job, SUMMARIZE_TIMEOUT_MS);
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

// Drops every expired or orphaned website job, so nothing lingers in browser storage.
export async function sweepJobs(now = Date.now()) {
  const all = await chrome.storage.session.get(null);
  const expiredJobs = Object.keys(all).filter((k) => k.startsWith('job:') && now - all[k].created > JOB_TTL_MS);
  const live = new Set(Object.keys(all).filter((k) => k.startsWith('job:') && !expiredJobs.includes(k)).map((k) => k.slice(4)));
  const orphanTabs = Object.keys(all).filter((k) => k.startsWith('tabjob:') && !live.has(all[k]));
  const stale = [...expiredJobs, ...orphanTabs];
  if (stale.length) await chrome.storage.session.remove(stale);
  return stale;
}

// claude.ai selects a model from ?model=<full id>; the content script picks the rest from the site's menus.
export function webUrl(provider, choice) {
  const url = new URL(WEB[provider].url);
  if (provider === 'claude' && choice?.fullId) url.searchParams.set('model', choice.fullId);
  return url.toString();
}

async function openWeb(provider, video, length, customPrompt, choice = {}, claudeSeen = {}) {
  await sweepJobs();
  const token = crypto.randomUUID();
  const pick = webChoice(provider, choice, claudeSeen);
  const job = { ...buildBrowserParts(video, length, customPrompt), created: Date.now(), title: video.title, site: WEB[provider].site, choice: pick };
  await chrome.storage.session.set({ [`job:${token}`]: job });
  const tab = await chrome.tabs.create({ url: `${webUrl(provider, pick)}#yt-claude=${token}`, active: true });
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

// Hands a job only to a page on the site it was opened for.
export function siteMatches(job, tabUrl) {
  if (!job.site || !tabUrl) return true;
  try {
    return new URL(tabUrl).hostname === job.site;
  } catch {
    return false;
  }
}

async function claimJob(token, tab) {
  const found = await findJob(token, tab?.id);
  return found && siteMatches(found.job, tab?.url) ? { ...found.job, token: found.token } : null;
}

async function finishJob(token, tabId) {
  await chrome.storage.session.remove([`job:${token}`, `tabjob:${tabId}`]);
}

// ---- main flow ----

let running = false;

// options: bullets (5, 10 or 'custom'), customPrompt, provider, route; each falls back to the stored choice.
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
    const detection = await detectRoute(options.provider);
    const { provider, labels } = detection;
    const route = pickRoute(detection.available, options.route ?? detection.preference);
    const choice = 'model' in options || 'effort' in options
      ? cleanChoice(provider, detection.detect, { model: options.model, effort: options.effort })
      : detection.choices?.[provider] || { model: null, effort: null };
    const claudeSeen = detection.claudeSeen || {};
    const site = WEB[provider].site;
    let fallbackReason = null;
    if (route === 'app' && provider !== 'claude') {
      progress(`Starting the ${APP_NAMES[provider]}...`);
      const reply = await openAgentApp(provider, video, length, customPrompt, choice).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        done(`${APP_NAMES[provider]}, ${what} summary of "${video.title}": ${reply.message || 'the prompt is filled in. Press Enter there to send it.'}`);
        return { ok: true, route: 'app', provider, ...reply };
      }
      fallbackReason = `${APP_NAMES[provider]} failed: ${reply.message}`;
      progress(`${fallbackReason}. Using ${site} instead...`);
    } else if (route === 'app') {
      progress(`Opening ${labels.app}...`);
      const reply = await openClaudeApp(video, length, customPrompt, choice, claudeSeen).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        const paste = (await chrome.runtime.getPlatformInfo()).os === 'mac' ? 'Cmd+V' : 'Ctrl+V';
        const next = reply.pasteNeeded
          ? `the instructions are in the message box and the transcript is on the clipboard. Press ${paste}, then Enter.`
          : 'the message box holds the prompt and transcript. Press Enter.';
        done(`Claude app opened for the ${what} summary of "${video.title}": ${next}`);
        return { ok: true, route: 'app', pasteNeeded: reply.pasteNeeded };
      }
      fallbackReason = `${APP_NAMES.claude} failed: ${reply.message}`;
      progress(`${fallbackReason}. Using ${site} instead...`);
    } else if (route !== 'browser') {
      progress(`Opening ${labels[route]}...`);
      const job = { type: isEditorRoute(route) ? 'open-ide' : 'summarize', route: isEditorRoute(route) ? 'ide' : route, editor: editorIdOf(route) || undefined, provider, video_id: video.videoId, title: video.title, bullets: length, document: buildDocument(video, length, customPrompt), ...(isEditorRoute(route) ? {} : { model: choice.model || undefined, effort: choice.effort || undefined }) };
      const reply = await nativeRequest(job, SUMMARIZE_TIMEOUT_MS).catch((err) => ({ ok: false, message: err.message }));
      if (reply.ok) {
        if (isEditorRoute(route)) {
          done(reply.clipboard
            ? `${what} summary of "${video.title}": ${reply.message}`
            : `${what} summary of "${video.title}": the prompt is filled in in ${reply.editor || 'your editor'}'s Claude Code tab. Press Enter in the editor to run it.`);
          return { ok: true, route: 'ide', provider, ...reply };
        }
        const where = reply.route === 'herdr' ? `Herdr tab "${reply.tab_label}" of workspace "${reply.workspace_label}"`
          : reply.route === 'rex' ? `Rex window "${reply.tab_label}" of session "${reply.session_label}"` : `${reply.terminal} window`;
        done(`${what} summary of "${video.title}" started in ${where}. ${reply.message || ''}`.trim());
        return { ok: true, route: reply.route, provider, ...reply };
      }
      fallbackReason = `${routeName(provider, route, detection.detect)} failed: ${reply.message}`;
      progress(`${fallbackReason}. Using ${site} instead...`);
    }
    await openWeb(provider, video, length, customPrompt, choice, claudeSeen);
    // The popup closes when the website takes focus, so the reason also goes in a notification that stays.
    if (fallbackReason) notify(`YouTube summary sent to ${site} instead`, fallbackReason);
    broadcast({ state: 'working', text: fallbackReason ? `${fallbackReason}. Opened ${site} instead; sending the transcript...` : `Opened ${site}; sending the transcript...` });
    return fallbackReason ? { ok: true, route: 'browser', provider, fallbackReason } : { ok: true, route: 'browser', provider };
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
// itself, once no summary or website handoff is in flight (a reload clears them).
const CODE_FILES = ['manifest.json', 'background.js', 'prompt.js', 'routes.js', 'popup.html', 'popup.js', 'popup.css', 'offscreen.html', 'offscreen.js', 'content/youtube.js', 'content/chat.js'];
const CODE_CHECK_MINUTES = 5;

export async function codeFingerprint() {
  // A file that is gone counts as empty, so renaming one never stops the reload.
  const read = (file) => fetch(chrome.runtime.getURL(file), { cache: 'no-store' }).then((r) => r.text()).catch(() => '');
  const texts = await Promise.all(CODE_FILES.map(read));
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
      return reply(detectRoute(message.provider, true).then((r) => ({ ...r, label: r.labels[r.chosen] })));
    case 'summarize':
      return reply(chrome.tabs.get(message.tabId).then((tab) => summarizeTab(tab, { bullets: message.bullets, customPrompt: message.customPrompt, provider: message.provider, route: message.route })));
    case 'claude-models':
      // Full ids claude.ai's menu showed, so the Claude app link names the newest of each family.
      if (sender.tab?.url && siteMatches({ site: 'claude.ai' }, sender.tab.url) && message.ids && typeof message.ids === 'object') {
        const ids = Object.fromEntries(Object.entries(message.ids).filter(([k, v]) => /^[a-z]+$/.test(k) && /^claude-[a-z0-9-]+$/.test(String(v))));
        chrome.storage.local.set({ claudeSeen: ids }).catch(() => {});
      }
      return false;
    case 'claude-claim-job':
      return reply(claimJob(message.token, sender.tab).then((job) => ({ job })));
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
