// node --test tests/extension.test.mjs
// Exercises background.js through its real message listener with an in-memory chrome mock.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function makeChrome() {
  const session = new Map();
  const local = new Map();
  const sync = new Map();
  const area = (store) => ({
    async get(keys) {
      if (keys === null) return Object.fromEntries(store);
      if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, store.has(k) ? store.get(k) : d]));
    },
    async set(obj) { Object.entries(obj).forEach(([k, v]) => store.set(k, v)); },
    async remove(keys) { [].concat(keys).forEach((k) => store.delete(k)); },
  });
  const listeners = { message: null, command: null };
  const created = [];
  const notifications = [];
  let nextTab = 100;
  const chrome = {
    _session: session, _local: local, _created: created, _notifications: notifications, _listeners: listeners, _native: null,
    _files: new Map([['manifest.json', '{}'], ['background.js', 'v1']]), _reloads: 0, _alarms: [],
    storage: { session: area(session), local: area(local), sync: area(sync) },
    alarms: { create: (name, info) => chrome._alarms.push([name, info]), onAlarm: { addListener: (fn) => { listeners.alarm = fn; } } },
    runtime: {
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      getURL: (path) => `chrome-extension://test/${path}`,
      reload: () => { chrome._reloads += 1; },
      _os: 'mac',
      getPlatformInfo: async () => ({ os: chrome.runtime._os }),
      _copied: [],
      _copyOk: true,
      sendMessage: (m) => {
        if (m?.type !== 'offscreen-copy') return Promise.resolve();
        if (!chrome._offscreenOpen) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
        chrome.runtime._copied.push(m.text);
        return Promise.resolve(chrome.runtime._copyOk ? { ok: true } : { ok: false, error: 'refused' });
      },
      getContexts: async () => (chrome._offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
      lastError: null,
      connectNative() {
        const port = { msg: [], disc: [], disconnect() {}, onMessage: { addListener: (f) => port.msg.push(f) }, onDisconnect: { addListener: (f) => port.disc.push(f) } };
        port.postMessage = (m) => setTimeout(() => {
          if (!chrome._native) { chrome.runtime.lastError = { message: 'Specified native messaging host not found.' }; port.disc.forEach((f) => f()); return; }
          port.msg.forEach((f) => f(chrome._native(m)));
        }, 0);
        return port;
      },
    },
    commands: { onCommand: { addListener: (fn) => { listeners.command = fn; } } },
    tabs: {
      async create({ url, active }) { const tab = { id: nextTab++, url, active, windowId: 7 }; created.push(tab); return tab; },
      async get(id) { return { id, url: 'https://www.youtube.com/watch?v=zjkBMFhNj_g', title: 'Video' }; },
      async sendMessage(_id, msg) {
        if (msg.type === 'yt-ping') return { ok: true };
        return { ok: true, video: { videoId: 'zjkBMFhNj_g', url: 'https://www.youtube.com/watch?v=zjkBMFhNj_g', title: 'Intro to LLMs', channel: 'Andrej Karpathy', durationSec: 3588, captionLabel: 'English', transcript: chrome._transcript ?? '[00:00] hello' } };
      },
      async query() { return [{ id: 1, url: 'https://www.youtube.com/watch?v=zjkBMFhNj_g' }]; },
    },
    windows: { _focused: [], async update(id, props) { chrome.windows._focused.push([id, props]); } },
    scripting: { async executeScript() {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    notifications: { create: (o) => notifications.push(o) },
    _offscreenOpen: false,
    offscreen: {
      async createDocument(opts) { chrome._offscreenOpts = opts; chrome._offscreenOpen = true; },
      async closeDocument() { chrome._offscreenOpen = false; },
    },
  };
  return chrome;
}

globalThis.chrome = makeChrome();
globalThis.fetch = async (url) => ({ text: async () => chrome._files.get(url.replace('chrome-extension://test/', '')) ?? '' });
const bg = await import('../extension/background.js');
const prompt = await import('../extension/prompt.js');

function send(message, sender = {}) {
  return new Promise((resolve) => {
    const async = chrome._listeners.message(message, sender, resolve);
    if (!async) resolve(undefined);
  });
}

// Length of the 1-hour talk measured in the 2026-11-23 build (65,280 characters).
const LONG_TRANSCRIPT = '[00:00] word '.repeat(5022);

beforeEach(() => {
  chrome._transcript = undefined;
  ['route', 'route_gemini', 'route_codex', 'provider', 'claudeSeen', ...['claude', 'gemini', 'codex'].flatMap((p) => [`model_${p}`, `effort_${p}`])].forEach((k) => chrome._local.delete(k));
  chrome.runtime._copied.length = 0;
  chrome.runtime._copyOk = true;
  chrome._session.clear();
  chrome._created.length = 0;
  chrome._notifications.length = 0;
  chrome._native = null;
  chrome.runtime.lastError = null;
});

test('isVideoUrl accepts watch, shorts and live pages only', () => {
  assert.ok(bg.isVideoUrl('https://www.youtube.com/watch?v=zjkBMFhNj_g'));
  assert.ok(bg.isVideoUrl('https://www.youtube.com/shorts/abcdefghijk'));
  assert.ok(bg.isVideoUrl('https://www.youtube.com/live/abcdefghijk'));
  assert.ok(!bg.isVideoUrl('https://www.youtube.com/'));
  assert.ok(!bg.isVideoUrl('https://www.youtube.com/@channel'));
  assert.ok(!bg.isVideoUrl('https://claude.ai/new'));
});

test('detect falls back to claude.ai when the native host is missing', async () => {
  const r = await send({ type: 'detect' });
  assert.equal(r.route, 'browser');
  assert.equal(r.host, false);
  assert.match(r.error, /not found/);
});

test('summarize goes to the native host when the stored choice is Herdr', async () => {
  await chrome.storage.local.set({ route: 'herdr' });
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? { ok: true, claude_path: '/c', herdr_running: true } : { ok: true, route: 'herdr', workspace_label: 'YT: x', message: 'm' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.route, 'herdr');
  const job = seen.find((m) => m.type === 'summarize');
  assert.equal(job.bullets, 10);
  assert.equal(job.video_id, 'zjkBMFhNj_g');
  assert.match(job.document, /exactly 10 bullet points/);
  assert.equal(chrome._created.length, 0);
});

test('summarize falls back to claude.ai when the native launch fails', async () => {
  chrome._native = (m) => (m.type === 'detect' ? { ok: true, claude_path: '/c', herdr_running: false } : { ok: false, message: 'no terminal' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  assert.equal(r.route, 'browser');
  assert.equal(chrome._created.length, 1);
  assert.match(chrome._created[0].url, /^https:\/\/claude\.ai\/new#yt-claude=[0-9a-f-]+$/);
  assert.equal(chrome._created[0].active, true);
  assert.deepEqual(chrome.windows._focused.at(-1), [7, { focused: true, drawAttention: true }]);
});

test('a fallback to claude.ai says which route failed and why, in a notification that outlives the popup', async () => {
  chrome._native = (m) => (m.type === 'detect' ? { ok: true, claude_path: '/c', herdr_running: true } : { ok: false, message: 'herdr agent start failed: agent_pane_busy' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'herdr' });
  assert.equal(r.route, 'browser');
  assert.match(r.fallbackReason, /^Herdr failed: herdr agent start failed: agent_pane_busy$/);
  const note = chrome._notifications.find((n) => n.title === 'YouTube summary sent to claude.ai instead');
  assert.equal(note?.message, r.fallbackReason);
});

test('a claude.ai route chosen on purpose raises no fallback notification', async () => {
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  assert.equal(r.route, 'browser');
  assert.equal(r.fallbackReason, undefined);
  assert.equal(chrome._notifications.length, 0);
});

test('a claude.ai job is claimable by token and again by tab after a reload, until sent', async () => {
  await send({ type: 'summarize', tabId: 1, bullets: 5 });
  const tab = chrome._created[0];
  const token = tab.url.split('yt-claude=')[1];
  const first = await send({ type: 'claude-claim-job', token }, { tab: { id: tab.id } });
  assert.match(first.job.instruction, /exactly 5 bullet points/);
  assert.match(first.job.attachment, /TRANSCRIPT\n\[00:00\] hello/);
  const afterReload = await send({ type: 'claude-claim-job' }, { tab: { id: tab.id } });
  assert.equal(afterReload.job.token, token);
  const otherTab = await send({ type: 'claude-claim-job' }, { tab: { id: 999 } });
  assert.equal(otherTab.job, null);
  await send({ type: 'claude-job-result', token, ok: true, message: 'sent' }, { tab: { id: tab.id } });
  await new Promise((r) => setTimeout(r, 0));
  const afterSend = await send({ type: 'claude-claim-job', token }, { tab: { id: tab.id } });
  assert.equal(afterSend.job, null);
});

test('an expired claude.ai job is not handed out', async () => {
  await chrome.storage.session.set({ 'job:old': { instruction: 'x', attachment: 'y', created: Date.now() - 11 * 60 * 1000 } });
  const r = await send({ type: 'claude-claim-job', token: 'old' }, { tab: { id: 5 } });
  assert.equal(r.job, null);
  assert.equal(chrome._session.has('job:old'), false);
});

test('forceRoute=browser skips the native host', async () => {
  chrome._native = () => { throw new Error('native host must not be called'); };
  await chrome.storage.local.set({ forceRoute: 'browser' });
  const r = await send({ type: 'detect' });
  await chrome.storage.local.remove('forceRoute');
  assert.equal(r.route, 'browser');
});

test('summarize refuses a tab that is not a YouTube video', async () => {
  const original = chrome.tabs.get;
  chrome.tabs.get = async (id) => ({ id, url: 'https://example.com/' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  chrome.tabs.get = original;
  assert.equal(r.ok, false);
  assert.match(r.message, /YouTube video/);
});

test('buildDocument carries the bullet count, details and transcript', () => {
  const video = { videoId: 'abc', url: 'https://www.youtube.com/watch?v=abc', title: 'T', channel: 'C', durationSec: 3725, captionLabel: 'English', description: 'D', transcript: '[00:00] hi' };
  const doc = prompt.buildDocument(video, 10);
  assert.match(doc, /exactly 10 bullet points/);
  assert.match(doc, /- Length: 1:02:05/);
  assert.match(doc, /## Description \(from the uploader\)\n\nD/);
  assert.ok(doc.trimEnd().endsWith('[00:00] hi'));
});

test('formatClock handles minutes and hours', () => {
  assert.equal(prompt.formatClock(59), '0:59');
  assert.equal(prompt.formatClock(3600), '1:00:00');
});

test('sweepJobs removes expired jobs and tab pointers to them, keeps live ones', async () => {
  const now = Date.now();
  await chrome.storage.session.set({
    'job:old': { created: now - 11 * 60 * 1000 }, 'tabjob:1': 'old',
    'job:new': { created: now }, 'tabjob:2': 'new',
    'tabjob:3': 'missing',
  });
  const removed = await bg.sweepJobs(now);
  assert.deepEqual(removed.sort(), ['job:old', 'tabjob:1', 'tabjob:3']);
  assert.ok(chrome._session.has('job:new') && chrome._session.has('tabjob:2'));
});

test('the extension checks its own files every 5 minutes', () => {
  assert.deepEqual(chrome._alarms, [['code-check', { periodInMinutes: 5 }]]);
});

test('reloadIfCodeChanged records the first fingerprint, then reloads only when the files change', async () => {
  chrome._local.delete('loadedCode');
  chrome._reloads = 0;
  assert.equal(await bg.reloadIfCodeChanged(), false);
  const first = chrome._local.get('loadedCode');
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(await bg.reloadIfCodeChanged(), false);
  chrome._files.set('background.js', 'v2');
  assert.equal(await bg.reloadIfCodeChanged(), true);
  assert.equal(chrome._reloads, 1);
  assert.notEqual(chrome._local.get('loadedCode'), first);
  assert.equal(await bg.reloadIfCodeChanged(), false);
  assert.equal(chrome._reloads, 1);
});

test('reloadIfCodeChanged waits while a claude.ai handoff is open', async () => {
  chrome._reloads = 0;
  await chrome.storage.local.set({ loadedCode: 'old' });
  await chrome.storage.session.set({ 'job:x': { created: Date.now() } });
  assert.equal(await bg.reloadIfCodeChanged(), false);
  assert.equal(chrome._reloads, 0);
  chrome._session.clear();
  assert.equal(await bg.reloadIfCodeChanged(), true);
});

test('reloadIfCodeChanged never reloads on Linux, where the extension is loaded from the command line', async () => {
  chrome._reloads = 0;
  chrome.runtime._os = 'linux';
  await chrome.storage.local.set({ loadedCode: 'old' });
  assert.equal(await bg.reloadIfCodeChanged(), false);
  chrome.runtime._os = 'mac';
  assert.equal(chrome._reloads, 0);
});

// ---- route dropdown, Claude app, custom prompt ----

const APP_HOST = { ok: true, host_version: '1.4.0', claude_path: '/c', herdr_running: true, claude_app: true, ide_editors: [{ name: 'VS Code', scheme: 'vscode' }] };

test('availableRoutes and pickRoute honour a usable stored choice only', () => {
  assert.deepEqual(bg.availableRoutes(APP_HOST), { browser: true, app: true, terminal: true, herdr: true, rex: false, ide: true, 'ide:vscode': true });
  assert.deepEqual(bg.availableRoutes(null), { browser: true, app: false, terminal: false, herdr: false, rex: false, ide: false });
  const noHerdr = bg.availableRoutes({ ok: true, claude_path: '/c', herdr_running: false });
  assert.equal(bg.pickRoute(noHerdr, 'terminal'), 'terminal');
  assert.equal(bg.pickRoute(noHerdr, 'herdr'), 'browser');
  assert.equal(bg.pickRoute(noHerdr, 'nonsense'), 'browser');
  assert.equal(bg.pickRoute(noHerdr, null), 'browser');
});

test('detect reports the available routes, the stored choice and the chosen route', async () => {
  chrome._native = () => APP_HOST;
  await chrome.storage.local.set({ route: 'app' });
  const r = await send({ type: 'detect' });
  assert.equal(r.route, 'browser');
  assert.equal(r.chosen, 'app');
  assert.equal(r.available.app, true);
  assert.match(r.labels.herdr, /tab of the Herdr workspace "YouTube summaries"/);
  assert.equal(r.helperOutdated, false);
});

test('an old helper is flagged as out of date', async () => {
  chrome._native = () => ({ ok: true, host_version: '1.0.0', claude_path: '/c', herdr_running: true });
  const r = await send({ type: 'detect' });
  assert.equal(r.helperOutdated, true);
  assert.equal(r.available.app, false);
  assert.equal(r.available.ide, false);
});

test('a 1.1.0 helper is outdated and cannot offer the IDE route', async () => {
  chrome._native = () => ({ ok: true, host_version: '1.1.0', claude_path: '/c', herdr_running: false, claude_app: true });
  const r = await send({ type: 'detect' });
  assert.equal(r.helperOutdated, true);
  assert.equal(r.available.ide, false);
  assert.equal(r.available.app, true);
});

test('the Code choice sends route terminal even with Herdr running', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'terminal', terminal: 'Terminal' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'terminal' });
  assert.equal(r.route, 'terminal');
  assert.equal(seen.find((m) => m.type === 'summarize').route, 'terminal');
});

test('the stored route is used by the keyboard shortcut path', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'terminal', terminal: 'Terminal' }; };
  await chrome.storage.local.set({ route: 'terminal' });
  await chrome._listeners.command('summarize-video');
  assert.equal(seen.find((m) => m.type === 'summarize').route, 'terminal');
});

test('the Herdr route reports the tab and the shared workspace', async () => {
  chrome._native = (m) => (m.type === 'detect' ? APP_HOST : { ok: true, route: 'herdr', tab_label: 'YT: Intro', workspace_label: 'YouTube summaries', message: 'm' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'herdr' });
  assert.match(chrome._notifications.at(-1).message, /Herdr tab "YT: Intro" of workspace "YouTube summaries"/);
});

test('a short video goes whole into the Claude app link, with nothing on the clipboard', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'app' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 10, route: 'app' });
  assert.equal(r.ok, true);
  assert.equal(r.route, 'app');
  assert.equal(r.pasteNeeded, false);
  const open = seen.find((m) => m.type === 'open-app');
  assert.match(open.prefill, /^Summarize this YouTube video in exactly 10 bullet points/);
  assert.match(open.prefill, /TRANSCRIPT\n\[00:00\] hello$/);
  assert.equal(chrome.runtime._copied.length, 0);
  assert.match(chrome._notifications.at(-1).message, /holds the prompt and transcript\. Press Enter\.$/);
  assert.equal(chrome._created.length, 0);
});

test('a long transcript goes on the clipboard through the offscreen document; the link carries the instructions', async () => {
  chrome._transcript = LONG_TRANSCRIPT;
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'app' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'app' });
  assert.equal(r.pasteNeeded, true);
  const open = seen.find((m) => m.type === 'open-app');
  assert.match(open.prefill, /^Summarize this YouTube video in exactly 5 bullet points/);
  assert.match(open.prefill, /The video details and the full transcript follow\.\n\n$/);
  assert.ok(open.prefill.length < 2000);
  assert.deepEqual(chrome._offscreenOpts.reasons, ['CLIPBOARD']);
  assert.equal(chrome._offscreenOpen, false);
  assert.match(chrome.runtime._copied[0], /^VIDEO\n- Title: Intro to LLMs/);
  assert.ok(chrome.runtime._copied[0].endsWith(LONG_TRANSCRIPT));
  assert.match(chrome._notifications.at(-1).message, /transcript is on the clipboard\. Press Cmd\+V, then Enter\.$/);
});

test('the App route names Ctrl+V outside macOS', async () => {
  chrome._transcript = LONG_TRANSCRIPT;
  chrome._native = (m) => (m.type === 'detect' ? APP_HOST : { ok: true, route: 'app' });
  chrome.runtime._os = 'win';
  await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'app' });
  chrome.runtime._os = 'mac';
  assert.match(chrome._notifications.at(-1).message, /Press Ctrl\+V/);
});

test('the App route falls back to claude.ai when the copy fails', async () => {
  chrome._transcript = LONG_TRANSCRIPT;
  chrome._native = (m) => (m.type === 'detect' ? APP_HOST : { ok: true, route: 'app' });
  chrome.runtime._copyOk = false;
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'app' });
  assert.equal(r.route, 'browser');
  assert.equal(chrome._created.length, 1);
});

test('appHandoff keeps the link under the app and command-line limits', () => {
  const video = { videoId: 'v', url: 'u', title: 'T', channel: 'C', transcript: '' };
  const fits = prompt.appHandoff({ ...video, transcript: 'a'.repeat(10000) }, 5);
  assert.equal(fits.clipboard, null);
  const tooLong = prompt.appHandoff({ ...video, transcript: 'a'.repeat(14000) }, 5);
  assert.ok(tooLong.clipboard.endsWith('a'.repeat(14000)));
  const escapes = prompt.appHandoff({ ...video, transcript: '\u00e9'.repeat(6000) }, 5);
  assert.ok(escapes.clipboard, 'percent-encoded length over 30,000 moves the transcript to the clipboard');
});

test('the App route falls back to claude.ai when the helper cannot open the app', async () => {
  chrome._native = (m) => (m.type === 'detect' ? APP_HOST : { ok: false, reason: 'no-app', message: 'not installed' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'app' });
  assert.equal(r.route, 'browser');
});

test('a custom prompt replaces the bullet instructions in the Claude Code document', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'terminal', terminal: 'Terminal' }; };
  await send({ type: 'summarize', tabId: 1, bullets: 'custom', customPrompt: 'List every tool the speaker names.', route: 'terminal' });
  const job = seen.find((m) => m.type === 'summarize');
  assert.equal(job.bullets, 'custom');
  assert.match(job.document, /## Task\n\nList every tool the speaker names\.\n/);
  assert.doesNotMatch(job.document, /bullet points/);
  assert.match(chrome._notifications.at(-1).message, /^Custom-prompt summary/);
});

test('the stored custom prompt is used for claude.ai when none is passed', async () => {
  await chrome.storage.sync.set({ bullets: 'custom', customPrompt: 'Give me the three best quotes.' });
  await send({ type: 'summarize', tabId: 1, route: 'browser' });
  await chrome.storage.sync.set({ bullets: 5, customPrompt: '' });
  const token = chrome._created[0].url.split('yt-claude=')[1];
  const { job } = await send({ type: 'claude-claim-job', token }, { tab: { id: chrome._created[0].id } });
  assert.match(job.instruction, /^Give me the three best quotes\./);
});

test('an empty custom prompt falls back to the default instructions, and long ones are capped', () => {
  assert.equal(prompt.instructionsFor('custom', '   '), prompt.taskText(5));
  assert.equal(prompt.instructionsFor('custom', 'x'.repeat(5000)).length, prompt.CUSTOM_PROMPT_MAX);
  assert.equal(prompt.instructionsFor(10, 'ignored'), prompt.taskText(10));
});

test('the default instructions summarize from the transcript, then ask for one verdict per bullet', () => {
  for (const bullets of prompt.BULLET_OPTIONS) {
    const text = prompt.taskText(bullets);
    assert.match(text, new RegExp(`^Summarize this YouTube video in exactly ${bullets} bullet points, then fact-check each bullet\\.`));
    assert.match(text, /bullets from the transcript only/);
    assert.match(text, /sources outside the video/);
    for (const verdict of prompt.VERDICTS) assert.ok(text.includes(`  - [${verdict}`), verdict);
    assert.match(text, /"Checked with web search\." or "Checked from memory, no web search\."/);
  }
});

test('the default instructions carry the creator\'s point of view, not only the facts', () => {
  for (const bullets of prompt.BULLET_OPTIONS) {
    const text = prompt.taskText(bullets);
    assert.match(text, /tells a story from a point of view/);
    assert.match(text, /Bullet 1: the point the creator is making, and why they made this video\./);
    assert.match(text, /what it does for the creator's point/);
    assert.match(text, /The last bullet: what the creator wants the viewer to take away or do\./);
  }
});

test('the default instructions fit the custom prompt box, so editing them never cuts the fact check', () => {
  assert.equal(prompt.defaultCustomPrompt(), prompt.taskText(prompt.DEFAULT_BULLETS));
  for (const bullets of prompt.BULLET_OPTIONS) assert.ok(prompt.taskText(bullets).length <= prompt.CUSTOM_PROMPT_MAX);
  assert.equal(prompt.instructionsFor('custom', prompt.defaultCustomPrompt()), prompt.defaultCustomPrompt());
});

test('Chrome 157+ copies straight from the service worker, without an offscreen document', async () => {
  const written = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: async (t) => { written.push(t); } }, configurable: true });
  chrome._offscreenOpts = null;
  try {
    assert.equal(await bg.copyToClipboard('hello'), 'service-worker');
  } finally {
    delete globalThis.navigator.clipboard;
  }
  assert.deepEqual(written, ['hello']);
  assert.equal(chrome._offscreenOpts, null);
});

test('a refused service-worker write falls back to the offscreen document', async () => {
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('NotAllowedError'); } }, configurable: true });
  try {
    assert.equal(await bg.copyToClipboard('hi'), 'offscreen');
  } finally {
    delete globalThis.navigator.clipboard;
  }
  assert.deepEqual(chrome.runtime._copied.at(-1), 'hi');
});

test('olderVersion compares dotted versions', () => {
  assert.equal(bg.olderVersion('1.0.0', '1.1.0'), true);
  assert.equal(bg.olderVersion('1.1.0', '1.1.0'), false);
  assert.equal(bg.olderVersion('1.10.0', '1.9.0'), false);
  assert.equal(bg.olderVersion(undefined, '1.1.0'), true);
});

// ---- IDE route ----

test('IDE is available only when the helper lists an editor with the Claude Code extension', async () => {
  assert.equal(bg.availableRoutes({ ...APP_HOST, ide_editors: [] }).ide, false);
  assert.equal(bg.availableRoutes({ ...APP_HOST, ide_editors: undefined }).ide, false);
  assert.equal(bg.availableRoutes({ ok: true, claude_path: null, ide_editors: [{ name: 'Cursor', scheme: 'cursor' }] }).ide, true);
  assert.equal(bg.availableRoutes(null).ide, false);
  assert.ok(bg.ROUTES.includes('ide'));
  chrome._native = () => ({ ...APP_HOST, ide_editors: [] });
  const r = await send({ type: 'detect' });
  assert.equal(r.available.ide, false);
  assert.equal(r.helperOutdated, false);
  assert.match(r.labels.ide, /Claude Code tab in your editor/);
});

test('the default route is Web whatever the machine can do', async () => {
  chrome._native = () => APP_HOST;
  const r = await send({ type: 'detect' });
  assert.equal(r.route, 'browser');
  assert.equal(r.chosen, 'browser');
  assert.equal(r.preference, null);
});

test('the IDE choice sends open-ide with the transcript document and tells the user to press Enter', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'ide', editor: 'VS Code', message: 'm' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 10, route: 'ide' });
  assert.equal(r.ok, true);
  assert.equal(r.route, 'ide');
  const job = seen.find((m) => m.type === 'open-ide');
  assert.equal(job.video_id, 'zjkBMFhNj_g');
  assert.equal(job.bullets, 10);
  assert.match(job.document, /exactly 10 bullet points/);
  assert.ok(!seen.some((m) => m.type === 'summarize'));
  assert.match(chrome._notifications.at(-1).message, /VS Code's Claude Code tab\. Press Enter in the editor/);
  assert.equal(chrome._created.length, 0);
});

test('the IDE route carries the custom prompt', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'ide', editor: 'Cursor' }; };
  await send({ type: 'summarize', tabId: 1, bullets: 'custom', customPrompt: 'List every tool the speaker names.', route: 'ide' });
  const job = seen.find((m) => m.type === 'open-ide');
  assert.equal(job.bullets, 'custom');
  assert.match(job.document, /## Task\n\nList every tool the speaker names\.\n/);
  assert.match(chrome._notifications.at(-1).message, /^Custom-prompt summary/);
});

test('the IDE route falls back to claude.ai when the helper cannot open an editor', async () => {
  chrome._native = (m) => (m.type === 'detect' ? APP_HOST : { ok: false, reason: 'no-ide', message: 'no editor' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, route: 'ide' });
  assert.equal(r.route, 'browser');
  assert.match(r.fallbackReason, /^VS Code failed: no editor/);
  assert.equal(chrome._created.length, 1);
});

test('a stored IDE choice falls back to Web when no editor is found', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? { ...APP_HOST, ide_editors: [] } : { ok: true, route: 'herdr', tab_label: 'T', workspace_label: 'W' }; };
  await chrome.storage.local.set({ route: 'ide' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  assert.equal(r.route, 'browser');
  assert.ok(!seen.some((m) => m.type === 'open-ide'));
});

// ---- popup dropdown ----

// Runs the real popup.js against a small DOM stand-in built from the real popup.html options.
async function openPopup() {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
  const optionsOf = (id) => [...html.match(new RegExp(`<select id="${id}"[\\s\\S]*?</select>`))[0].matchAll(/<option value="(\w+)"([^>]*)>([^<]*)<\/option>/g)].map(([, value, attrs, text]) => (
    { value, textContent: text, disabled: /\bdisabled\b/.test(attrs), title: '', dataset: {} }
  ));
  const generic = () => ({ textContent: '', className: '', hidden: false, disabled: false, dataset: {}, classList: { toggle() {} }, setAttribute() {}, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, focus() {} });
  const makeSelect = (id, value) => {
    const select = { ...generic(), options: optionsOf(id), value, get selectedOptions() { return select.options.filter((o) => o.value === select.value); }, replaceChildren(...nodes) { select.options = nodes; } };
    return select;
  };
  const select = makeSelect('route-select', 'browser');
  const model = makeSelect('provider-select', 'claude');
  const elements = { 'route-select': select, 'provider-select': model, 'version-select': makeSelect('version-select', ''), 'effort-select': makeSelect('effort-select', '') };
  globalThis.document = { getElementById: (id) => (elements[id] ||= generic()), querySelectorAll: () => [], createElement: () => ({ value: '', textContent: '', disabled: false, title: '', dataset: {} }) };
  const savedListener = chrome._listeners.message;
  const savedSend = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = (m) => (m?.type === 'detect' ? new Promise((resolve) => savedListener(m, {}, resolve)) : savedSend(m));
  chrome.commands.getAll = async () => [];
  await import('../extension/popup.js?' + Math.random());
  await new Promise((resolve) => setTimeout(resolve, 50));
  chrome._listeners.message = savedListener;
  chrome.runtime.sendMessage = savedSend;
  return {
    select,
    get options() { return select.options; },
    detail: elements.route,
    pick: async (value) => { select.value = value; await select.listeners.change(); },
    model,
    pickModel: async (value) => { model.value = value; await model.listeners.change(); },
  };
}

const labelsOf = (popup) => popup.options.map((o) => o.textContent);

test('the Opens in dropdown lists a Claude-ready editor first, then Web, App, Code, Herdr, labelled', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
  assert.match(html, /<label [^>]*for="route-select"[^>]*>Opens in<\/label>\s*<select id="route-select"/);
  assert.doesNotMatch(html, /data-route=/);
  chrome._native = () => APP_HOST;
  const popup = await openPopup();
  assert.deepEqual(popup.options.map((o) => o.value), ['ide:vscode', 'browser', 'app', 'terminal', 'herdr', 'rex']);
  assert.deepEqual(labelsOf(popup), ['VS Code', 'Web (claude.ai)', 'App (Claude desktop)', 'Code (terminal)', 'Herdr', 'Rex — unavailable']);
  assert.ok(popup.options.filter((o) => o.value !== 'rex').every((o) => !o.disabled && o.title === ''));
  assert.equal(popup.options.find((o) => o.value === 'rex').title, 'Needs Claude Code and a running Rex server.');
});

test('an unusable choice is disabled, marked unavailable, and carries its reason in the option title', async () => {
  chrome._native = () => ({ ok: true, host_version: '1.4.0', claude_path: '/c', herdr_running: false, claude_app: false, ide_editors: [] });
  const popup = await openPopup();
  const byValue = Object.fromEntries(popup.options.map((o) => [o.value, o]));
  assert.equal(byValue.browser.disabled, false);
  assert.equal(byValue.terminal.disabled, false);
  assert.equal(byValue.app.disabled, true);
  assert.equal(byValue.app.textContent, 'App (Claude desktop) — unavailable');
  assert.equal(byValue.app.title, 'Claude desktop app not found by the helper.');
  assert.equal(byValue.herdr.textContent, 'Herdr — unavailable');
  assert.equal(byValue.herdr.title, 'Needs Claude Code and a running Herdr server.');
  assert.equal(byValue.ide, undefined);
});

test('with the helper missing or outdated, the other choices say why', async () => {
  let popup = await openPopup();
  assert.match(popup.options.find((o) => o.value === 'terminal').title, /^Native helper not reachable: .*Run install\.py\.$/);
  assert.equal(popup.select.value, 'browser');
  chrome._native = () => ({ ok: true, host_version: '1.0.0', claude_path: '/c', herdr_running: true });
  popup = await openPopup();
  assert.equal(popup.options.find((o) => o.value === 'app').title, 'Helper is out of date: run install.py again.');
});

test('with nothing stored the popup shows Web even when Herdr and Code work, and Summarize and the shortcut use Web', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return APP_HOST; };
  const popup = await openPopup();
  assert.equal(popup.select.value, 'browser');
  assert.equal(chrome._local.has('route'), false);
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  assert.equal(r.route, 'browser');
  await chrome._listeners.command('summarize-video');
  assert.equal(chrome._created.length, 2);
  assert.ok(!seen.some((m) => m.type === 'summarize' || m.type === 'open-ide' || m.type === 'open-app'));
});

test('changing the dropdown stores the choice, a reopened popup shows it, and the shortcut uses it', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? APP_HOST : { ok: true, route: 'terminal', terminal: 'Terminal' }; };
  let popup = await openPopup();
  await popup.pick('terminal');
  assert.equal(chrome._local.get('route'), 'terminal');
  popup = await openPopup();
  assert.equal(popup.select.value, 'terminal');
  assert.equal(popup.detail.textContent, 'Claude Code in a new terminal window');
  await chrome._listeners.command('summarize-video');
  assert.equal(seen.find((m) => m.type === 'summarize').route, 'terminal');
  await popup.pick('browser');
  assert.equal(chrome._local.get('route'), 'browser');
});

test('picking a disabled option stores nothing', async () => {
  chrome._native = () => ({ ok: true, host_version: '1.4.0', claude_path: '/c', herdr_running: false });
  const popup = await openPopup();
  await popup.pick('herdr');
  assert.equal(chrome._local.has('route'), false);
  assert.equal(popup.select.value, 'browser');
});

test('a stored choice this machine cannot use falls back to Web and the detail line says why', async () => {
  chrome._native = () => ({ ...APP_HOST, ide_editors: [] });
  await chrome.storage.local.set({ route: 'ide' });
  const popup = await openPopup();
  assert.equal(popup.select.value, 'browser');
  assert.match(popup.detail.textContent, /^IDE is unavailable: Needs VS Code, Cursor.* Using Web\.$/);
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5 });
  assert.equal(r.route, 'browser');
  assert.equal(r.fallbackReason, undefined);
  assert.equal(bg.pickRoute({ browser: true, herdr: false }, 'herdr'), 'browser');
});

test('the manifest version is 1.12.3', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '1.12.3');
});

// ---- model choice: Claude (default), Gemini, Codex ----

const AGY = { path: '/bin/agy', exe: 'agy', name: 'Antigravity CLI', args: ['-i'] };
const CODEX = { path: '/bin/codex', exe: 'codex', name: 'Codex CLI', args: [] };
const ALL_HOST = { ...APP_HOST, codex_app: true, clis: { claude: { path: '/c', exe: 'claude', name: 'Claude Code', args: [] }, gemini: AGY, codex: CODEX } };

test('each model offers its own routes: Gemini has no app or IDE, Codex has its app but no IDE', () => {
  assert.deepEqual(bg.availableRoutes(ALL_HOST, 'gemini'), { browser: true, app: false, terminal: true, herdr: true, rex: false, ide: false });
  assert.deepEqual(bg.availableRoutes(ALL_HOST, 'codex'), { browser: true, app: true, terminal: true, herdr: true, rex: false, ide: false, 'ide:vscode': false });
  assert.deepEqual(bg.availableRoutes(ALL_HOST, 'claude'), { browser: true, app: true, terminal: true, herdr: true, rex: false, ide: true, 'ide:vscode': true });
  assert.deepEqual(bg.availableRoutes({ ...ALL_HOST, codex_app: false, clis: { ...ALL_HOST.clis, codex: null } }, 'codex'), { browser: true, app: false, terminal: false, herdr: false, rex: false, ide: false, 'ide:vscode': false });
});

test('a helper from before the model choice offers Gemini and Codex only on the web', () => {
  const old = { ok: true, host_version: '1.2.0', claude_path: '/c', herdr_running: true, claude_app: true };
  assert.deepEqual(bg.availableRoutes(old, 'gemini'), { browser: true, app: false, terminal: false, herdr: false, rex: false, ide: false });
  assert.deepEqual(bg.availableRoutes(old, 'codex'), { browser: true, app: false, terminal: false, herdr: false, rex: false, ide: false });
});

test('detect reports the stored model, its own remembered route and labels naming its CLI', async () => {
  chrome._native = () => ALL_HOST;
  await chrome.storage.local.set({ provider: 'gemini', route: 'ide', route_gemini: 'herdr' });
  const r = await send({ type: 'detect' });
  assert.equal(r.provider, 'gemini');
  assert.equal(r.chosen, 'herdr');
  assert.deepEqual(r.preferences, { claude: 'ide', gemini: 'herdr', codex: null });
  assert.match(r.labels.herdr, /^Antigravity CLI in a new tab/);
  assert.equal(r.labels.browser, 'a new gemini.google.com conversation');
  const claude = await send({ type: 'detect', provider: 'claude' });
  assert.equal(claude.chosen, 'ide:vscode', 'a stored "ide" from before 1.7.0 means the first ready editor');
});

test('the Codex CLI choice sends provider codex to the helper', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? ALL_HOST : { ok: true, route: 'terminal', terminal: 'Terminal', message: 'Codex CLI opened in a new Terminal window.' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'terminal' });
  assert.equal(r.ok, true);
  const job = seen.find((m) => m.type === 'summarize');
  assert.equal(job.provider, 'codex');
  assert.equal(job.route, 'terminal');
  assert.match(chrome._notifications.at(-1).message, /Codex CLI opened/);
});

test('the Codex app choice hands the helper the transcript document, not the clipboard', async () => {
  chrome._transcript = LONG_TRANSCRIPT;
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? ALL_HOST : { ok: true, route: 'app' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 10, provider: 'codex', route: 'app' });
  assert.equal(r.route, 'app');
  const open = seen.find((m) => m.type === 'open-app');
  assert.equal(open.provider, 'codex');
  assert.equal(open.video_id, 'zjkBMFhNj_g');
  assert.match(open.document, /exactly 10 bullet points/);
  assert.equal(open.prefill, undefined);
  assert.equal(chrome.runtime._copied.length, 0);
  assert.match(chrome._notifications.at(-1).message, /^Codex app, 10-bullet summary of /);
});

test('the Antigravity app choice hands the helper the document, model and effort', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? { ...ALL_HOST, antigravity_app: true } : { ok: true, route: 'app', message: 'Antigravity app opened on a new conversation with the prompt filled in. Press Enter there to send it.' }; };
  await chrome.storage.local.set({ model_gemini: 'gemini-4-neon', effort_gemini: 'high' });
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'gemini', route: 'app' });
  assert.equal(r.route, 'app');
  const open = seen.find((m) => m.type === 'open-app');
  assert.equal(open.provider, 'gemini');
  assert.match(open.document, /exactly 5 bullet points/);
  assert.equal(open.model, 'gemini-4-neon');
  assert.equal(open.effort, 'high');
  assert.match(chrome._notifications.at(-1).message, /^Antigravity app, 5-bullet summary of .*Press Enter there/);
});

test('Gemini on the web opens gemini.google.com, and a failed Codex route falls back to chatgpt.com', async () => {
  chrome._native = (m) => (m.type === 'detect' ? ALL_HOST : { ok: false, message: 'no terminal' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'gemini', route: 'browser' });
  assert.match(chrome._created[0].url, /^https:\/\/gemini\.google\.com\/app#yt-claude=[0-9a-f-]+$/);
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'terminal' });
  assert.equal(r.route, 'browser');
  assert.match(r.fallbackReason, /^Codex CLI terminal failed: no terminal$/);
  assert.match(chrome._created[1].url, /^https:\/\/chatgpt\.com\/#yt-claude=/);
  assert.ok(chrome._notifications.some((n) => n.title === 'YouTube summary sent to chatgpt.com instead'));
});

test('a website job is handed only to a page on its own site', async () => {
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'browser' });
  const tab = chrome._created[0];
  const token = tab.url.split('yt-claude=')[1];
  const wrong = await send({ type: 'claude-claim-job', token }, { tab: { id: tab.id, url: 'https://claude.ai/new' } });
  assert.equal(wrong.job, null);
  const right = await send({ type: 'claude-claim-job', token }, { tab: { id: tab.id, url: 'https://chatgpt.com/' } });
  assert.equal(right.job.site, 'chatgpt.com');
});

test('the Model dropdown lists Claude first, and switching it relabels and re-checks the routes', async () => {
  chrome._native = () => ALL_HOST;
  const popup = await openPopup();
  assert.deepEqual(popup.model.options.map((o) => o.value), ['claude', 'gemini', 'codex']);
  assert.equal(popup.model.value, 'claude');
  await popup.pickModel('codex');
  assert.equal(chrome._local.get('provider'), 'codex');
  const byValue = Object.fromEntries(popup.options.map((o) => [o.value, o]));
  assert.equal(byValue.browser.textContent, 'Web (chatgpt.com)');
  assert.equal(byValue.app.textContent, 'App (Codex desktop)');
  assert.deepEqual(popup.options.map((o) => o.value), ['browser', 'app', 'terminal', 'herdr', 'rex', 'ide:vscode']);
  assert.equal(byValue['ide:vscode'].disabled, true);
  assert.equal(byValue['ide:vscode'].title, "Install OpenAI's Codex extension in VS Code.");
  await popup.pick('app');
  assert.equal(chrome._local.get('route_codex'), 'app');
  assert.equal(chrome._local.has('route'), false);
  await popup.pickModel('gemini');
  assert.equal(popup.select.value, 'browser');
  assert.equal(Object.fromEntries(popup.options.map((o) => [o.value, o])).app.title, 'Antigravity desktop app not found by the helper.');
  const reopened = await openPopup();
  assert.equal(reopened.model.value, 'gemini');
});

test('a code file that has gone missing does not stop the self-reload check', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { if (url.endsWith('content/chat.js')) throw new TypeError('Failed to fetch'); return realFetch(url); };
  try {
    assert.match(await bg.codeFingerprint(), /^[0-9a-f]{64}$/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the stub content/claude.js stays, so 1.5.x copies can fingerprint their files and reload into this version', async () => {
  const { readFile } = await import('node:fs/promises');
  const stub = await readFile(new URL('../extension/content/claude.js', import.meta.url), 'utf8');
  assert.match(stub, /Not loaded by the manifest/);
  const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(!manifest.content_scripts.some((c) => c.js.includes('content/claude.js')));
});

// ---- one option per editor, ready ones first ----

const EDITORS_HOST = {
  ...ALL_HOST,
  editors: [
    { id: 'vscode', name: 'VS Code', scheme: 'vscode', kind: 'vscode', claude: false, codex: true },
    { id: 'cursor', name: 'Cursor', scheme: 'cursor', kind: 'vscode', claude: true, codex: false },
    { id: 'trae', name: 'Trae', scheme: 'trae', kind: 'vscode', claude: false, codex: false },
    { id: 't3code', name: 'T3 Code', scheme: 't3code', kind: 't3code', claude: true, codex: true },
  ],
};

test('each editor is its own option: the ones ready for the model go on top, the rest after Herdr, disabled', async () => {
  chrome._native = () => EDITORS_HOST;
  const popup = await openPopup();
  assert.deepEqual(popup.options.map((o) => o.value), ['ide:cursor', 'ide:t3code', 'browser', 'app', 'terminal', 'herdr', 'rex', 'ide:vscode', 'ide:trae']);
  assert.deepEqual(labelsOf(popup), ['Cursor', 'T3 Code', 'Web (claude.ai)', 'App (Claude desktop)', 'Code (terminal)', 'Herdr', 'Rex — unavailable', 'VS Code — unavailable', 'Trae — unavailable']);
  assert.equal(popup.options.find((o) => o.value === 'ide:vscode').title, "Install Anthropic's Claude Code extension in VS Code.");
  await popup.pick('ide:t3code');
  assert.equal(chrome._local.get('route'), 'ide:t3code');
  assert.equal(popup.detail.textContent, 'T3 Code, with the prompt on the clipboard');
  await popup.pickModel('codex');
  assert.deepEqual(popup.options.map((o) => o.value), ['ide:vscode', 'ide:t3code', 'browser', 'app', 'terminal', 'herdr', 'rex', 'ide:cursor', 'ide:trae']);
  await popup.pickModel('gemini');
  assert.deepEqual(popup.options.map((o) => o.value), ['browser', 'app', 'terminal', 'herdr', 'rex']);
});

test('an editor choice sends open-ide with that editor and reports a clipboard handoff in its own words', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? EDITORS_HOST : { ok: true, route: 'ide', editor: 'VS Code', clipboard: true, message: 'VS Code opened with the prompt on the clipboard: in the Codex panel, press Cmd+V, then Enter.' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'ide:vscode' });
  assert.equal(r.ok, true);
  const job = seen.find((m) => m.type === 'open-ide');
  assert.equal(job.editor, 'vscode');
  assert.equal(job.provider, 'codex');
  assert.match(chrome._notifications.at(-1).message, /^5-bullet summary of "Intro to LLMs": VS Code opened with the prompt on the clipboard/);
});

test('an editor that cannot take the model is never sent to the helper', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return EDITORS_HOST; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'ide:trae' });
  assert.equal(r.route, 'browser');
  assert.ok(!seen.some((m) => m.type === 'open-ide'));
});

test('the Rex choice runs the model CLI in the shared Rex session, and needs a running Rex server', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? { ...ALL_HOST, rex_running: true } : { ok: true, route: 'rex', tab_label: 'YT: Intro', session_label: 'YouTube summaries', message: 'Codex CLI is summarizing in a new Rex window.' }; };
  const r = await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'rex' });
  assert.equal(r.route, 'rex');
  const job = seen.find((m) => m.type === 'summarize');
  assert.equal(job.route, 'rex');
  assert.equal(job.provider, 'codex');
  assert.match(chrome._notifications.at(-1).message, /Rex window "YT: Intro" of session "YouTube summaries"/);
  assert.equal(bg.availableRoutes({ ...ALL_HOST, rex_running: false }, 'claude').rex, false);
  const labels = (await send({ type: 'detect', provider: 'gemini' })).labels;
  assert.equal(labels.rex, 'Antigravity CLI in a new window of the Rex session "YouTube summaries"');
});


// ---- which model a summary uses ----

test('modelName says a model id the way people say it', async () => {
  const { modelName } = await import('../extension/routes.js');
  assert.equal(modelName('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelName('claude-sonnet-5-5[1m]'), 'Sonnet 5.5');
  assert.equal(modelName('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(modelName('fable'), 'Fable');
  assert.equal(modelName('gpt-6.3-astra'), 'GPT-6.3 Astra');
  assert.equal(modelName('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(modelName('gemini-4-neon-high'), 'Gemini 4 Neon High');
  assert.equal(modelName('Gemini 4 Neon (High)'), 'Gemini 4 Neon (High)');
  assert.equal(modelName(''), '');
});

test('modelNote names the configured model on CLI routes and the picker elsewhere', async () => {
  const { modelNote } = await import('../extension/routes.js');
  const found = { ok: true, clis: { claude: { name: 'Claude Code' }, codex: { name: 'Codex CLI' }, gemini: { name: 'Antigravity CLI' } }, models: { claude: { id: 'fable', source: 'Claude Code settings' }, codex: { id: 'gpt-6.3-astra', source: 'Codex config' }, gemini: null }, editors: [{ id: 'vscode', name: 'VS Code', kind: 'vscode', claude: true, codex: true }, { id: 't3code', name: 'T3 Code', kind: 't3code', claude: true, codex: true }] };
  assert.equal(modelNote('claude', 'terminal', found), 'Model: Fable (Claude Code settings)');
  assert.equal(modelNote('claude', 'herdr', found), 'Model: Fable (Claude Code settings)');
  assert.equal(modelNote('codex', 'ide:vscode', found), 'Model: GPT-6.3 Astra (Codex config)');
  assert.equal(modelNote('gemini', 'rex', found), "Model: Antigravity CLI's default");
  assert.equal(modelNote('claude', 'ide:t3code', found), 'Model: the one picked in T3 Code');
  assert.equal(modelNote('claude', 'browser', found), 'Model: the one picked on claude.ai');
  assert.equal(modelNote('codex', 'app', found), 'Model: GPT-6.3 Astra (Codex config)');
  assert.equal(modelNote('gemini', 'app', found), 'Model: the one picked in the Antigravity app');
  assert.equal(modelNote('claude', 'terminal', { ok: true, claude_path: '/c' }), 'Model: run install.py again to see it here');
});

test('the Model dropdown names each company, and the popup shows the model under Opens in', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
  assert.match(html, />Claude \(Anthropic\)</);
  assert.match(html, />Gemini \(Google\)</);
  assert.match(html, />Codex \(OpenAI\)</);
  chrome._native = () => ({ ...APP_HOST, models: { claude: { id: 'claude-opus-5-5', source: 'Claude Code settings' }, codex: null, gemini: null } });
  await chrome.storage.local.set({ route: 'terminal' });
  const popup = await openPopup();
  assert.equal(popup.select.value, 'terminal');
  assert.equal(document.getElementById('model').textContent, 'Model: Opus 5.5 (Claude Code settings)');
  await popup.pick('browser');
  assert.equal(document.getElementById('model').textContent, 'Model: the one picked on claude.ai');
});


// ---- model and effort picked in the popup ----

test('the model and effort lists come from the helper, else from the websites', async () => {
  const r = await import('../extension/routes.js');
  assert.deepEqual(r.modelChoices('claude', null).map((m) => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
  assert.deepEqual(r.modelChoices('codex', null).map((m) => m.name), ['GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna']);
  const found = { ok: true, catalog: { codex: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'high', 'ultra', 'persistent'] }], gemini: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }] } };
  assert.deepEqual(r.modelChoices('codex', found), [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'high', 'ultra'] }]);
  assert.deepEqual(r.effortChoices('codex', found, 'gpt-6.2-sol'), ['low', 'high', 'ultra']);
  assert.deepEqual(r.effortChoices('gemini', found, null), ['low', 'high']);
  assert.deepEqual(r.cleanChoice('codex', found, { model: 'gpt-gone', effort: 'ultra' }), { model: null, effort: 'ultra' });
  assert.deepEqual(r.cleanChoice('codex', found, { model: 'gpt-6.2-sol', effort: 'max' }), { model: 'gpt-6.2-sol', effort: null });
});

test('each website gets the names its own menu uses, and claude.ai the full id', async () => {
  const r = await import('../extension/routes.js');
  assert.deepEqual(r.webChoice('claude', { model: 'opus', effort: 'xhigh' }, { opus: 'claude-opus-5-6' }), { model: 'opus', effort: 'xhigh', modelLabel: 'Opus', effortLabel: 'Extra', fullId: 'claude-opus-5-6' });
  assert.equal(r.webChoice('claude', { model: 'sonnet' }).fullId, 'claude-sonnet-5-5');
  assert.deepEqual(r.webChoice('codex', { model: 'gpt-6.1-terra', effort: 'xhigh' }), { model: 'gpt-6.1-terra', effort: 'xhigh', modelLabel: 'GPT-6.1 Terra', effortLabel: 'Extra high', fullId: null });
  assert.deepEqual(r.webChoice('gemini', { model: 'gemini-4-neon', effort: 'high' }), { model: 'gemini-4-neon', effort: null, modelLabel: 'Neon', effortLabel: null, fullId: null });
});

test('the model line names the choice, and what a route cannot take', async () => {
  const r = await import('../extension/routes.js');
  const found = { ok: true, host_version: '1.7.0', clis: { claude: { name: 'Claude Code', exe: 'claude' }, codex: { name: 'Codex CLI', exe: 'codex' } }, models: { claude: { id: 'fable', effort: 'high', source: 'Claude Code settings' } }, editors: [{ id: 'vscode', name: 'VS Code', kind: 'vscode', claude: true, codex: true }], codex_trusted: false };
  assert.equal(r.modelNote('claude', 'terminal', found), 'Model: Fable (Claude Code settings) · High effort');
  assert.equal(r.modelNote('claude', 'herdr', found, { model: 'opus', effort: 'max' }), 'Model: Opus · Max effort');
  assert.equal(r.modelNote('claude', 'browser', found, { model: 'haiku', effort: 'low' }), 'Model: Haiku · Low effort');
  assert.equal(r.modelNote('claude', 'app', found, { model: 'opus', effort: 'max' }), 'Model: Opus (the Claude app takes effort only from its own menu)');
  assert.equal(r.modelNote('gemini', 'browser', found, { model: 'gemini-4-neon', effort: 'high' }), 'Model: Gemini 4 Neon (gemini.google.com has no effort setting)');
  assert.equal(r.modelNote('codex', 'app', found, { model: 'gpt-6.1-terra' }), "Model: Codex CLI's default (Codex reads it once install.py has run again)");
  assert.equal(r.modelNote('codex', 'app', { ...found, codex_trusted: true }, { model: 'gpt-6.1-terra', effort: 'high' }), 'Model: GPT-6.1 Terra · High effort');
  assert.equal(r.modelNote('codex', 'app', { ...found, host_version: '1.8.0' }, { model: 'gpt-6.1-terra', effort: 'high' }), 'Model: GPT-6.1 Terra · High effort');
  assert.equal(r.modelNote('gemini', 'app', { ...found, host_version: '1.9.0', platform: 'darwin' }, { model: 'gemini-4-neon', effort: 'high' }), 'Model: Gemini 4 Neon · High effort');
  assert.equal(r.modelNote('gemini', 'app', { ...found, host_version: '1.9.0', platform: 'linux' }, { model: 'gemini-4-neon' }), 'Model: the one picked in the Antigravity app (the Antigravity app uses its own model menu)');
  assert.match(r.modelNote('gemini', 'app', { ...found, host_version: '1.8.0', platform: 'darwin' }, { model: 'gemini-4-neon' }), /once install\.py has run again/);
  assert.equal(r.modelNote('claude', 'ide:vscode', found, { model: 'opus' }), 'Model: Fable (Claude Code settings) · High effort (VS Code uses its own model menu)');
  assert.equal(r.modelNote('claude', 'terminal', { ...found, host_version: '1.6.0' }, { model: 'opus' }), 'Model: Fable (Claude Code settings) · High effort (the helper is too old to apply it: run install.py again)');
});

const CHOICE_HOST = { ok: true, host_version: '1.7.0', claude_path: '/c', clis: { claude: { path: '/c', exe: 'claude', name: 'Claude Code' }, codex: { path: '/x', exe: 'codex', name: 'Codex CLI' } }, herdr_running: true, claude_app: true, codex_app: true, codex_trusted: true, editors: [{ id: 'vscode', name: 'VS Code', scheme: 'vscode', kind: 'vscode', claude: true, codex: false }], ide_editors: [{ name: 'VS Code', scheme: 'vscode' }] };

test('the stored model and effort reach the CLI, both apps and the website, and never an editor link', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? CHOICE_HOST : { ok: true, route: m.route || 'app', terminal: 'Terminal', message: 'ok' }; };
  await chrome.storage.local.set({ model_claude: 'opus', effort_claude: 'xhigh', model_codex: 'gpt-6.1-terra', effort_codex: 'high' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'terminal' });
  assert.deepEqual((({ model, effort }) => ({ model, effort }))(seen.find((m) => m.type === 'summarize')), { model: 'opus', effort: 'xhigh' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'ide:vscode' });
  const ide = seen.find((m) => m.type === 'open-ide');
  assert.equal('model' in ide || 'effort' in ide, false);
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'app' });
  assert.equal(seen.filter((m) => m.type === 'open-app').at(-1).model, 'claude-opus-5-5');
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'app' });
  const codexApp = seen.filter((m) => m.type === 'open-app').at(-1);
  assert.deepEqual([codexApp.provider, codexApp.model, codexApp.effort], ['codex', 'gpt-6.1-terra', 'high']);
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'browser' });
  const tab = chrome._created.at(-1);
  assert.match(tab.url, /^https:\/\/claude\.ai\/new\?model=claude-opus-5-5#yt-claude=/);
  const claimed = await send({ type: 'claude-claim-job', token: tab.url.split('yt-claude=')[1] }, { tab: { id: tab.id, url: 'https://claude.ai/new?model=claude-opus-5-5' } });
  assert.deepEqual(claimed.job.choice, { model: 'opus', effort: 'xhigh', modelLabel: 'Opus', effortLabel: 'Extra', fullId: 'claude-opus-5-5' });
});

test('claude.ai teaches the Claude app link the newest full id of each family', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? CHOICE_HOST : { ok: true, route: 'app' }; };
  await send({ type: 'claude-models', ids: { opus: 'claude-opus-5-6', bad: 'rm -rf' } }, { tab: { id: 9, url: 'https://claude.ai/new' } });
  await send({ type: 'claude-models', ids: { opus: 'claude-opus-9-9' } }, { tab: { id: 9, url: 'https://evil.example/' } });
  await chrome.storage.local.set({ model_claude: 'opus' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'app' });
  assert.equal(seen.find((m) => m.type === 'open-app').model, 'claude-opus-5-6');
});

test('the popup offers Version and Effort for the chosen model and stores them per provider', async () => {
  chrome._native = () => ({ ...CHOICE_HOST, models: { claude: { id: 'fable', effort: null, source: 'Claude Code settings' } } });
  await chrome.storage.local.set({ route: 'terminal' });
  const popup = await openPopup();
  const version = document.getElementById('version-select');
  const effort = document.getElementById('effort-select');
  assert.deepEqual(version.options.map((o) => o.textContent), ['Default (Fable)', 'Fable', 'Opus', 'Sonnet', 'Haiku']);
  assert.deepEqual(effort.options.map((o) => o.value), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  version.value = 'sonnet';
  await version.listeners.change();
  effort.value = 'max';
  await effort.listeners.change();
  assert.equal(chrome._local.get('model_claude'), 'sonnet');
  assert.equal(chrome._local.get('effort_claude'), 'max');
  assert.equal(document.getElementById('model').textContent, 'Model: Sonnet · Max effort');
  await popup.pickModel('codex');
  assert.equal(version.value, '');
});


test('Default names the tool setting only where the route runs it, and the Gemini CLI keeps its own model', async () => {
  const r = await import('../extension/routes.js');
  const found = { ok: true, host_version: '1.7.0', models: {}, clis: { gemini: { name: 'Gemini CLI', exe: 'gemini' } }, editors: [{ id: 't3code', name: 'T3 Code', kind: 't3code', claude: true, codex: true }, { id: 'vscode', name: 'VS Code', kind: 'vscode', claude: true, codex: true }] };
  assert.deepEqual(['terminal', 'herdr', 'rex', 'browser', 'app', 'ide:vscode', 'ide:t3code'].map((route) => r.readsToolSettings('claude', route, found)), [true, true, true, false, false, true, false]);
  assert.equal(r.readsToolSettings('codex', 'app', found), true);
  assert.equal(r.modelNote('gemini', 'terminal', found, { model: 'gemini-4-neon' }), "Model: Gemini CLI's default (the Gemini CLI runs the model set in its own settings)");
  chrome._native = () => ({ ...CHOICE_HOST, models: { claude: { id: 'fable', effort: 'high', source: 'Claude Code settings' } } });
  await chrome.storage.local.set({ route: 'browser' });
  const popup = await openPopup();
  assert.equal(document.getElementById('version-select').options[0].textContent, 'Default');
  await popup.pick('terminal');
  assert.equal(document.getElementById('version-select').options[0].textContent, 'Default (Fable)');
  assert.equal(document.getElementById('effort-select').options[0].textContent, 'Default (High)');
});

test('the popup asks the helper to refresh slow model lists, a summary never does', async () => {
  const seen = [];
  chrome._native = (m) => { seen.push(m); return m.type === 'detect' ? CHOICE_HOST : { ok: true, route: 'terminal', terminal: 'Terminal', message: 'ok' }; };
  await send({ type: 'detect' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'claude', route: 'terminal' });
  assert.deepEqual(seen.filter((m) => m.type === 'detect').map((m) => Boolean(m.refresh)), [true, false]);
});

test('the Codex app status carries the helper message', async () => {
  chrome._native = (m) => (m.type === 'detect' ? CHOICE_HOST : { ok: true, route: 'app', message: 'Codex is writing it now. The Codex app opens on the finished thread when the run ends.' });
  await send({ type: 'summarize', tabId: 1, bullets: 5, provider: 'codex', route: 'app' });
  assert.match(chrome._notifications.at(-1).message, /Codex is writing it now/);
});
