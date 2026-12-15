import { CUSTOM, CUSTOM_PROMPT_MAX, DEFAULT_BULLETS, defaultCustomPrompt, isLength } from './prompt.js';

const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;
const SAVE_DELAY_MS = 300;
const ROUTE_UNAVAILABLE = {
  app: 'Claude desktop app not found by the helper.',
  terminal: 'Claude Code not found by the helper.',
  herdr: 'Needs Claude Code and a running Herdr server.',
  ide: 'Needs VS Code, Cursor, Windsurf, VS Code Insiders or VSCodium with Anthropic\'s Claude Code extension.',
};

const els = {
  title: document.getElementById('video-title'),
  route: document.getElementById('route'),
  button: document.getElementById('summarize'),
  status: document.getElementById('status'),
  shortcut: document.getElementById('shortcut'),
  custom: document.getElementById('custom'),
  customPrompt: document.getElementById('custom-prompt'),
  customReset: document.getElementById('custom-reset'),
  customCount: document.getElementById('custom-count'),
  lengthButtons: [...document.querySelectorAll('[data-bullets]')],
  routeSelect: document.getElementById('route-select'),
};

let currentTab = null;
let length = DEFAULT_BULLETS;
let route = 'browser';
let detection = null;
let saveTimer = null;

const lengthOf = (button) => (button.dataset.bullets === CUSTOM ? CUSTOM : Number(button.dataset.bullets));

function showLength(value) {
  els.lengthButtons.forEach((b) => b.setAttribute('aria-checked', String(lengthOf(b) === value)));
  els.custom.hidden = value !== CUSTOM;
}

const routeOptions = () => [...els.routeSelect.options];

function unavailableReason(value) {
  if (detection?.host && detection.helperOutdated) return 'Helper is out of date: run install.py again.';
  if (detection?.host) return ROUTE_UNAVAILABLE[value] || 'Not available on this machine.';
  return `Native helper not reachable: ${detection?.error || 'not installed'}. Run install.py.`;
}

function showRoute(value) {
  els.routeSelect.value = value;
  const stored = detection?.preference;
  const staleName = routeOptions().find((o) => o.value === stored)?.dataset.name;
  if (stored && staleName && !detection?.available?.[stored]) {
    els.route.textContent = `${staleName} is unavailable: ${unavailableReason(stored)} Using Web.`;
  } else if (detection?.helperOutdated) {
    els.route.textContent = 'Helper is out of date: run install.py again.';
  } else {
    els.route.textContent = detection?.labels?.[value] || '';
  }
}

function setStatus(state, text) {
  els.status.className = `status ${state || ''}`;
  els.status.textContent = text || '';
}

function showCount() {
  els.customCount.textContent = `${els.customPrompt.value.length} / ${CUSTOM_PROMPT_MAX}`;
}

async function saveCustomPrompt() {
  clearTimeout(saveTimer);
  saveTimer = null;
  await chrome.storage.sync.set({ customPrompt: els.customPrompt.value }).catch((err) => setStatus('error', `Prompt not saved: ${err.message}`));
}

async function loadLength() {
  const stored = await chrome.storage.sync.get({ bullets: DEFAULT_BULLETS, customPrompt: '' });
  length = isLength(stored.bullets) ? stored.bullets : DEFAULT_BULLETS;
  els.customPrompt.maxLength = CUSTOM_PROMPT_MAX;
  els.customPrompt.value = stored.customPrompt || defaultCustomPrompt();
  showCount();
  showLength(length);
}

async function loadTab() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isVideo = YT_VIDEO_URL.test(currentTab?.url || '');
  els.title.classList.toggle('muted', !isVideo);
  els.title.textContent = isVideo ? (currentTab.title || '').replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '') : 'Open a YouTube video to summarize it.';
  els.button.disabled = !isVideo;
}

async function loadRoute() {
  detection = await chrome.runtime.sendMessage({ type: 'detect' });
  const available = detection?.available || { browser: true };
  routeOptions().forEach((o) => {
    const usable = Boolean(available[o.value]);
    o.dataset.name ||= o.textContent;
    o.disabled = !usable;
    o.textContent = usable ? o.dataset.name : `${o.dataset.name} — unavailable`;
    o.title = usable ? '' : unavailableReason(o.value);
  });
  route = available[detection?.chosen] ? detection.chosen : 'browser';
  showRoute(route);
}

async function loadShortcut() {
  const commands = await chrome.commands.getAll();
  const cmd = commands.find((c) => c.name === 'summarize-video');
  els.shortcut.textContent = cmd?.shortcut || 'not set';
}

els.lengthButtons.forEach((b) => b.addEventListener('click', async () => {
  length = lengthOf(b);
  showLength(length);
  await chrome.storage.sync.set({ bullets: length });
  if (length === CUSTOM) els.customPrompt.focus();
}));

els.routeSelect.addEventListener('change', async () => {
  if (els.routeSelect.selectedOptions[0]?.disabled) { showRoute(route); return; }
  route = els.routeSelect.value;
  if (detection) detection.preference = route;
  showRoute(route);
  await chrome.storage.local.set({ route });
});

els.customPrompt.addEventListener('input', () => {
  showCount();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveCustomPrompt, SAVE_DELAY_MS);
});

els.customReset.addEventListener('click', async () => {
  els.customPrompt.value = defaultCustomPrompt();
  showCount();
  await saveCustomPrompt();
});

els.button.addEventListener('click', async () => {
  els.button.disabled = true;
  setStatus('', 'Starting...');
  if (saveTimer) await saveCustomPrompt();
  const result = await chrome.runtime.sendMessage({ type: 'summarize', tabId: currentTab.id, bullets: length, customPrompt: els.customPrompt.value, route });
  if (!result?.ok) setStatus('error', result?.message || 'Failed.');
  els.button.disabled = false;
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'status') setStatus(message.state === 'working' ? '' : message.state, message.text);
});

loadLength();
loadTab();
loadRoute();
loadShortcut();
