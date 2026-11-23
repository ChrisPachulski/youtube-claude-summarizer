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
      sendMessage: () => Promise.resolve(),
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
        return { ok: true, video: { videoId: 'zjkBMFhNj_g', url: 'https://www.youtube.com/watch?v=zjkBMFhNj_g', title: 'Intro to LLMs', channel: 'Andrej Karpathy', durationSec: 3588, captionLabel: 'English', transcript: '[00:00] hello' } };
      },
      async query() { return [{ id: 1, url: 'https://www.youtube.com/watch?v=zjkBMFhNj_g' }]; },
    },
    windows: { _focused: [], async update(id, props) { chrome.windows._focused.push([id, props]); } },
    scripting: { async executeScript() {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    notifications: { create: (o) => notifications.push(o) },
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

beforeEach(() => {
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

test('routeFromDetection picks herdr, terminal or browser', () => {
  assert.equal(bg.routeFromDetection({ ok: true, claude_path: '/c', herdr_running: true }), 'herdr');
  assert.equal(bg.routeFromDetection({ ok: true, claude_path: '/c', herdr_running: false }), 'terminal');
  assert.equal(bg.routeFromDetection({ ok: true, claude_path: null, herdr_running: true }), 'browser');
  assert.equal(bg.routeFromDetection(undefined), 'browser');
});

test('detect falls back to claude.ai when the native host is missing', async () => {
  const r = await send({ type: 'detect' });
  assert.equal(r.route, 'browser');
  assert.equal(r.host, false);
  assert.match(r.error, /not found/);
});

test('summarize goes to the native host when Claude Code is installed', async () => {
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
