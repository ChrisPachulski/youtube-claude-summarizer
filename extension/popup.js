import { BULLET_OPTIONS, DEFAULT_BULLETS } from './prompt.js';

const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;

const els = {
  title: document.getElementById('video-title'),
  route: document.getElementById('route'),
  button: document.getElementById('summarize'),
  status: document.getElementById('status'),
  shortcut: document.getElementById('shortcut'),
  bulletButtons: [...document.querySelectorAll('[data-bullets]')],
};

let currentTab = null;
let bullets = DEFAULT_BULLETS;

function showBullets(value) {
  els.bulletButtons.forEach((b) => b.setAttribute('aria-checked', String(Number(b.dataset.bullets) === value)));
}

function setStatus(state, text) {
  els.status.className = `status ${state || ''}`;
  els.status.textContent = text || '';
}

async function loadBullets() {
  const stored = await chrome.storage.sync.get({ bullets: DEFAULT_BULLETS });
  bullets = BULLET_OPTIONS.includes(stored.bullets) ? stored.bullets : DEFAULT_BULLETS;
  showBullets(bullets);
}

async function loadTab() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isVideo = YT_VIDEO_URL.test(currentTab?.url || '');
  els.title.classList.toggle('muted', !isVideo);
  els.title.textContent = isVideo ? (currentTab.title || '').replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '') : 'Open a YouTube video to summarize it.';
  els.button.disabled = !isVideo;
}

async function loadRoute() {
  const found = await chrome.runtime.sendMessage({ type: 'detect' });
  els.route.textContent = found?.label || 'claude.ai';
  els.route.title = found?.host ? '' : `Native helper not reachable: ${found?.error || 'not installed'}. Run install.py to enable Claude Code.`;
}

async function loadShortcut() {
  const commands = await chrome.commands.getAll();
  const cmd = commands.find((c) => c.name === 'summarize-video');
  els.shortcut.textContent = cmd?.shortcut || 'not set';
}

els.bulletButtons.forEach((b) => b.addEventListener('click', async () => {
  bullets = Number(b.dataset.bullets);
  showBullets(bullets);
  await chrome.storage.sync.set({ bullets });
}));

els.button.addEventListener('click', async () => {
  els.button.disabled = true;
  setStatus('', 'Starting...');
  const result = await chrome.runtime.sendMessage({ type: 'summarize', tabId: currentTab.id, bullets });
  if (!result?.ok) setStatus('error', result?.message || 'Failed.');
  els.button.disabled = false;
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'status') setStatus(message.state === 'working' ? '' : message.state, message.text);
});

loadBullets();
loadTab();
loadRoute();
loadShortcut();
