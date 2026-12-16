import { CUSTOM, CUSTOM_PROMPT_MAX, DEFAULT_BULLETS, defaultCustomPrompt, isLength } from './prompt.js';
import { availableRoutes, choiceKeys, cleanChoice, readsToolSettings, DEFAULT_PROVIDER, EFFORT_NAMES, editorUnavailable, effortChoices, isProvider, modelChoices, modelName, modelNote, OPTION_NAMES, pickRoute, routeKey, routeLabels, routeOrder, UNAVAILABLE } from './routes.js';

const YT_VIDEO_URL = /^https:\/\/(www|m)\.youtube\.com\/(watch\?|shorts\/|live\/)/;
const SAVE_DELAY_MS = 300;

const els = {
  title: document.getElementById('video-title'),
  route: document.getElementById('route'),
  model: document.getElementById('model'),
  button: document.getElementById('summarize'),
  status: document.getElementById('status'),
  shortcut: document.getElementById('shortcut'),
  custom: document.getElementById('custom'),
  customPrompt: document.getElementById('custom-prompt'),
  customReset: document.getElementById('custom-reset'),
  customCount: document.getElementById('custom-count'),
  lengthButtons: [...document.querySelectorAll('[data-bullets]')],
  routeSelect: document.getElementById('route-select'),
  providerSelect: document.getElementById('provider-select'),
  versionSelect: document.getElementById('version-select'),
  effortSelect: document.getElementById('effort-select'),
};

let currentTab = null;
let length = DEFAULT_BULLETS;
let route = 'browser';
let provider = DEFAULT_PROVIDER;
let detection = null;
let saveTimer = null;

const lengthOf = (button) => (button.dataset.bullets === CUSTOM ? CUSTOM : Number(button.dataset.bullets));

function showLength(value) {
  els.lengthButtons.forEach((b) => b.setAttribute('aria-checked', String(lengthOf(b) === value)));
  els.custom.hidden = value !== CUSTOM;
}

const routeOptions = () => [...els.routeSelect.options];

function unavailableReason(value, editor) {
  if (detection?.host && detection.helperOutdated) return 'Helper is out of date: run install.py again.';
  if (detection?.host && editor) return editorUnavailable(editor, provider);
  if (detection?.host) return UNAVAILABLE[provider][value] || 'Not available on this machine.';
  return `Native helper not reachable: ${detection?.error || 'not installed'}. Run install.py.`;
}

const available = () => availableRoutes(detection?.detect, provider);
const preference = () => detection?.preferences?.[provider] || null;

function showRoute(value) {
  els.routeSelect.value = value;
  const stored = preference();
  const staleName = OPTION_NAMES[provider][stored] || routeOrder(detection?.detect, provider).find((r) => r.value === stored)?.name;
  if (stored && staleName && !available()[stored]) {
    els.route.textContent = `${staleName} is unavailable: ${unavailableReason(stored)} Using Web.`;
  } else if (detection?.helperOutdated) {
    els.route.textContent = 'Helper is out of date: run install.py again.';
  } else {
    els.route.textContent = routeLabels(provider, detection?.detect)[value] || '';
  }
  els.model.textContent = modelNote(provider, value, detection?.detect, choice());
}

// ---- Version and Effort: the model and effort this provider runs, Default leaving it to the tool ----

const choice = () => cleanChoice(provider, detection?.detect, detection?.choices?.[provider]);

function option(value, text) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  o.disabled = false;
  o.title = '';
  return o;
}

// "Default (Fable)" names what Default runs when the helper knows it and the route runs the tool's settings.
function defaultLabel(kind) {
  if (!readsToolSettings(provider, route, detection?.detect)) return 'Default';
  const set = detection?.detect?.models?.[provider];
  const value = kind === 'model' ? (set?.id && modelName(set.id)) : (set?.effort && (EFFORT_NAMES[set.effort] || set.effort));
  return value ? `Default (${value})` : 'Default';
}

function showChoices() {
  const found = detection?.detect;
  const { model, effort } = choice();
  els.versionSelect.replaceChildren(option('', defaultLabel('model')), ...modelChoices(provider, found).map((m) => option(m.id, m.name)));
  els.versionSelect.value = model || '';
  els.effortSelect.replaceChildren(option('', defaultLabel('effort')), ...effortChoices(provider, found, model).map((e) => option(e, EFFORT_NAMES[e])));
  els.effortSelect.value = effort || '';
}

async function saveChoice(next) {
  const merged = cleanChoice(provider, detection?.detect, { ...choice(), ...next });
  if (detection) detection.choices = { ...detection.choices, [provider]: merged };
  const keys = choiceKeys(provider);
  await chrome.storage.local.set({ [keys.model]: merged.model || '', [keys.effort]: merged.effort || '' });
  showChoices();
  showRoute(route);
}

// The "Opens in" dropdown for the current model: editors ready for it first, then Web, App, Code,
// Herdr, then installed editors that are not ready (disabled, with the reason).
function showRoutes() {
  const usable = available();
  els.routeSelect.replaceChildren(...routeOrder(detection?.detect, provider).map(({ value, name, editor }) => {
    const o = document.createElement('option');
    o.value = value;
    o.disabled = !usable[value];
    o.textContent = usable[value] ? name : `${name} — unavailable`;
    o.title = usable[value] ? '' : unavailableReason(value, editor);
    return o;
  }));
  route = pickRoute(usable, preference());
  showChoices();
  showRoute(route);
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
  provider = isProvider(detection?.provider) ? detection.provider : DEFAULT_PROVIDER;
  els.providerSelect.value = provider;
  showRoutes();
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
  if (detection) detection.preferences = { ...detection.preferences, [provider]: route };
  showChoices();
  showRoute(route);
  await chrome.storage.local.set({ [routeKey(provider)]: route });
});

els.providerSelect.addEventListener('change', async () => {
  if (!isProvider(els.providerSelect.value)) return;
  provider = els.providerSelect.value;
  showRoutes();
  await chrome.storage.local.set({ provider });
});

els.versionSelect.addEventListener('change', () => saveChoice({ model: els.versionSelect.value || null }));
els.effortSelect.addEventListener('change', () => saveChoice({ effort: els.effortSelect.value || null }));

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
  const result = await chrome.runtime.sendMessage({ type: 'summarize', tabId: currentTab.id, bullets: length, customPrompt: els.customPrompt.value, provider, route });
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
