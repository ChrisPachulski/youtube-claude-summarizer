// Which model (provider) and route a summary uses, and which routes this machine can offer.
// Shared by the service worker and the popup; no side effects.

export const PROVIDERS = ['claude', 'gemini', 'codex'];
export const DEFAULT_PROVIDER = 'claude';
// Fixed routes; each editor adds its own "ide:<id>" route. "ide" alone means the first usable editor
// (the stored value from before 1.7.0).
export const ROUTES = ['browser', 'app', 'terminal', 'herdr', 'rex', 'ide'];
const BASE_ROUTES = ['browser', 'app', 'terminal', 'herdr', 'rex'];
const EDITOR_PREFIX = 'ide:';
export const PROVIDER_NAMES = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };
// The Model dropdown's labels: each model family with the company behind it.
export const PROVIDER_LABELS = { claude: 'Claude (Anthropic)', gemini: 'Gemini (Google)', codex: 'Codex (OpenAI)' };

// The website each provider's Web route opens; content/chat.js fills in its message box.
export const WEB = {
  claude: { url: 'https://claude.ai/new', site: 'claude.ai' },
  gemini: { url: 'https://gemini.google.com/app', site: 'gemini.google.com' },
  codex: { url: 'https://chatgpt.com/', site: 'chatgpt.com' },
};

// What the helper runs when it reports no name (a helper older than 1.3.0 knows only Claude Code).
const DEFAULT_CLI = { claude: 'Claude Code', gemini: 'Antigravity CLI', codex: 'Codex CLI' };
export const APP_NAMES = { claude: 'Claude app', codex: 'Codex app', gemini: 'Antigravity app' };

// Names in the popup's "Opens in" dropdown.
export const OPTION_NAMES = {
  claude: { browser: 'Web (claude.ai)', app: 'App (Claude desktop)', terminal: 'Code (terminal)', herdr: 'Herdr', rex: 'Rex', ide: 'IDE' },
  gemini: { browser: 'Web (gemini.google.com)', app: 'App (Antigravity)', terminal: 'CLI (terminal)', herdr: 'Herdr', rex: 'Rex', ide: 'IDE' },
  codex: { browser: 'Web (chatgpt.com)', app: 'App (Codex desktop)', terminal: 'CLI (terminal)', herdr: 'Herdr', rex: 'Rex', ide: 'IDE' },
};

// Why a route is greyed out, when the helper answered.
export const UNAVAILABLE = {
  claude: {
    app: 'Claude desktop app not found by the helper.',
    terminal: 'Claude Code not found by the helper.',
    herdr: 'Needs Claude Code and a running Herdr server.',
    rex: 'Needs Claude Code and a running Rex server.',
    ide: "Needs VS Code, Cursor, Windsurf or another VS Code-based editor with Anthropic's Claude Code extension, or T3 Code.",
  },
  gemini: {
    app: 'Antigravity desktop app not found by the helper.',
    terminal: 'Neither the Antigravity CLI (agy) nor the Gemini CLI was found by the helper.',
    herdr: 'Needs the Antigravity or Gemini CLI and a running Herdr server.',
    rex: 'Needs the Antigravity or Gemini CLI and a running Rex server.',
    ide: 'No editor link fills in a Gemini prompt.',
  },
  codex: {
    app: 'Codex desktop app (ChatGPT) not found by the helper.',
    terminal: 'Codex CLI not found by the helper.',
    herdr: 'Needs the Codex CLI and a running Herdr server.',
    rex: 'Needs the Codex CLI and a running Rex server.',
    ide: "Needs a VS Code-based editor with OpenAI's Codex extension, or T3 Code.",
  },
};

export function isProvider(value) {
  return PROVIDERS.includes(value);
}

// Storage key of the remembered route for a provider; Claude keeps the key from before 1.6.0.
export function routeKey(provider) {
  return provider === 'claude' ? 'route' : `route_${provider}`;
}

export function cliOf(found, provider) {
  if (!found?.ok) return null;
  if (found.clis) return found.clis[provider] || null;
  return provider === 'claude' && found.claude_path ? { path: found.claude_path, name: 'Claude Code' } : null;
}

// Editors and agent apps the helper found. A helper before 1.4.0 lists only Claude Code-ready
// VS Code-family editors, as ide_editors.
export function editorsOf(found) {
  if (!found?.ok) return [];
  if (Array.isArray(found.editors)) return found.editors;
  return (found.ide_editors || []).map((e) => ({ id: e.scheme, name: e.name, scheme: e.scheme, kind: 'vscode', claude: true, codex: false }));
}

const editorRoute = (editor) => `${EDITOR_PREFIX}${editor.id}`;
export const isEditorRoute = (route) => typeof route === 'string' && route.startsWith(EDITOR_PREFIX);
export const editorIdOf = (route) => (isEditorRoute(route) ? route.slice(EDITOR_PREFIX.length) : null);

// Gemini has no editor route; Claude and Codex use the editors that can take them.
const editorsFor = (found, provider) => (provider === 'gemini' ? [] : editorsOf(found));
const takes = (editor, provider) => Boolean(editor[provider]);

export function availableRoutes(found, provider = DEFAULT_PROVIDER) {
  const ok = Boolean(found?.ok);
  const cli = Boolean(cliOf(found, provider));
  const editors = Object.fromEntries(editorsFor(found, provider).map((e) => [editorRoute(e), takes(e, provider)]));
  return {
    browser: true,
    app: ok && Boolean({ claude: found.claude_app, codex: found.codex_app, gemini: found.antigravity_app }[provider]),
    terminal: cli,
    herdr: cli && Boolean(found.herdr_running),
    rex: cli && Boolean(found.rex_running),
    ide: Object.values(editors).some(Boolean),
    ...editors,
  };
}

// The stored choice when this machine can use it, else Web. "ide" means the first usable editor.
export function pickRoute(available, preference) {
  if (preference === 'ide') return Object.keys(available).find((k) => isEditorRoute(k) && available[k]) || 'browser';
  return (ROUTES.includes(preference) || isEditorRoute(preference)) && available[preference] ? preference : 'browser';
}

// The "Opens in" list: editors ready for this model first, then Web, App, Code, Herdr, Rex, then the
// editors that are installed but lack what this model needs.
export function routeOrder(found, provider) {
  const editors = editorsFor(found, provider);
  const entry = (e) => ({ value: editorRoute(e), name: e.name, editor: e });
  return [
    ...editors.filter((e) => takes(e, provider)).map(entry),
    ...BASE_ROUTES.map((value) => ({ value, name: OPTION_NAMES[provider][value] })),
    ...editors.filter((e) => !takes(e, provider)).map(entry),
  ];
}

export function editorUnavailable(editor, provider) {
  if (editor.kind === 't3code') return provider === 'codex' ? 'T3 Code runs the Codex CLI, which the helper did not find.' : 'T3 Code runs Claude Code, which the helper did not find.';
  return provider === 'codex' ? `Install OpenAI's Codex extension in ${editor.name}.` : `Install Anthropic's Claude Code extension in ${editor.name}.`;
}

export function editorLabel(editor, provider) {
  if (provider === 'claude' && editor.kind === 'vscode') return `a new Claude Code tab in ${editor.name}, prompt filled in`;
  return `${editor.name}, with the prompt on the clipboard`;
}

export function cliName(found, provider) {
  return cliOf(found, provider)?.name || DEFAULT_CLI[provider];
}

export function routeLabels(provider, found) {
  const cli = cliName(found, provider);
  const editors = Object.fromEntries(editorsFor(found, provider).map((e) => [editorRoute(e), editorLabel(e, provider)]));
  return {
    herdr: `${cli} in a new tab of the Herdr workspace "YouTube summaries"`,
    rex: `${cli} in a new window of the Rex session "YouTube summaries"`,
    terminal: `${cli} in a new terminal window`,
    app: { codex: 'the finished summary in a new Codex app thread', gemini: 'a new Antigravity app conversation, sent for you on macOS' }[provider] || 'a new chat in the Claude app',
    ide: 'a new Claude Code tab in your editor, prompt filled in',
    browser: `a new ${WEB[provider].site} conversation`,
    ...editors,
  };
}

const title = (word) => word.charAt(0).toUpperCase() + word.slice(1);

// A model id as people say it: "claude-opus-5-5" is "Opus 5.5", "gpt-6.3-astra" is "GPT-6.3 Astra",
// "gemini-4-neon-high" is "Gemini 4 Neon High", the alias "fable" is "Fable". Anything else stays as written.
export function modelName(id) {
  if (typeof id !== 'string' || !id) return '';
  const bare = id.replace(/\[[^\]]*\]$/, '');
  let m = bare.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  if (m) return `${title(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  m = bare.match(/^gpt-([\d.]+)(?:-([a-z]+))?$/);
  if (m) return `GPT-${m[1]}${m[2] ? ` ${title(m[2])}` : ''}`;
  m = bare.match(/^gemini-([\d.]+)((?:-[a-z]+)+)$/);
  if (m) return `Gemini ${m[1]} ${m[2].slice(1).split('-').map(title).join(' ')}`;
  if (/^[a-z]+$/.test(bare)) return title(bare);
  return bare;
}

// ---- model and effort picked in the popup ----

export const EFFORT_NAMES = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const EFFORT_ORDER = Object.keys(EFFORT_NAMES);
const FIVE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Claude's models by alias. Claude Code takes the alias and so always runs the newest of the family;
// claude.ai and the Claude app take only a full id, refreshed from claude.ai's own menu when the
// content script reads it (see claudeFullId).
export const CLAUDE_MODELS = [
  { id: 'fable', name: 'Fable', fullId: 'claude-fable-5-2', efforts: FIVE_EFFORTS },
  { id: 'opus', name: 'Opus', fullId: 'claude-opus-5-5', efforts: FIVE_EFFORTS },
  { id: 'sonnet', name: 'Sonnet', fullId: 'claude-sonnet-5-5', efforts: FIVE_EFFORTS },
  { id: 'haiku', name: 'Haiku', fullId: 'claude-haiku-5-5', efforts: FIVE_EFFORTS },
];

// What the popup offers when the helper has no list of its own (Codex or Antigravity not installed):
// the models the websites' pickers show.
const WEB_MODELS = {
  codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'].map((id) => ({ id, name: modelName(id), efforts: FIVE_EFFORTS })),
  gemini: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'].map((id) => ({ id, name: modelName(id), efforts: ['low', 'medium', 'high', 'xhigh'] })),
};

export const choiceKeys = (provider) => ({ model: `model_${provider}`, effort: `effort_${provider}` });

export function modelChoices(provider, found) {
  if (provider === 'claude') return CLAUDE_MODELS;
  const listed = found?.catalog?.[provider];
  if (!Array.isArray(listed) || !listed.length) return WEB_MODELS[provider] || [];
  return listed.map((m) => ({ id: m.id, name: modelName(m.id) || m.name, efforts: (m.efforts || []).filter((e) => EFFORT_ORDER.includes(e)) }));
}

// The efforts the chosen model takes; with the model left at Default, every effort any listed model takes.
export function effortChoices(provider, found, modelId) {
  const models = modelChoices(provider, found);
  const model = models.find((m) => m.id === modelId);
  const efforts = model ? model.efforts : EFFORT_ORDER.filter((e) => models.some((m) => m.efforts.includes(e)));
  return efforts.length ? efforts : FIVE_EFFORTS;
}

// A stored choice that the current lists no longer offer counts as Default.
export function cleanChoice(provider, found, stored = {}) {
  const model = modelChoices(provider, found).some((m) => m.id === stored.model) ? stored.model : null;
  const effort = effortChoices(provider, found, model).includes(stored.effort) ? stored.effort : null;
  return { model, effort };
}

export function claudeFullId(alias, seen = {}) {
  if (!alias) return null;
  if (alias.startsWith('claude-')) return alias;
  return seen?.[alias] || CLAUDE_MODELS.find((m) => m.id === alias)?.fullId || null;
}

// What a website's picker calls the chosen model and effort, for content/chat.js to find in its menus.
const SITE_EFFORT_LABELS = { 'claude.ai': { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' } };
export function webChoice(provider, choice = {}, seen = {}) {
  const site = WEB[provider].site;
  const model = choice.model || null;
  const effort = choice.effort || null;
  let modelLabel = null;
  if (model && provider === 'claude') modelLabel = CLAUDE_MODELS.find((m) => m.id === model)?.name || modelName(model);
  else if (model && provider === 'gemini') modelLabel = (model.match(/^gemini-[\d.]+-([a-z]+)/) || [])[1];
  else if (model) modelLabel = modelName(model);
  const effortLabel = effort && provider !== 'gemini' ? (SITE_EFFORT_LABELS[site]?.[effort] || EFFORT_NAMES[effort]) : null;
  return {
    model,
    effort: provider === 'gemini' ? null : effort,
    modelLabel: modelLabel ? modelLabel.charAt(0).toUpperCase() + modelLabel.slice(1) : null,
    effortLabel,
    fullId: provider === 'claude' ? claudeFullId(model, seen) : null,
  };
}

export const CHOICE_HOST_VERSION = '1.7.0';
export const APP_RUN_HOST_VERSION = '1.8.0';                    // the Codex app route runs codex exec with the choice
export const ANTIGRAVITY_SEND_HOST_VERSION = '1.9.0';           // the helper sends to the Antigravity app on macOS, in the choice
const olderThan = (version, minimum) => {
  const parts = (v) => String(v || '0').split('.').map((n) => Number(n) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  return false;
};

// Whether a route runs the chosen model and effort: true, or the reason it cannot.
export function choiceReach(provider, route, found) {
  const editor = editorsOf(found).find((e) => editorRoute(e) === route);
  if (route !== 'browser' && !editor && route !== 'ide' && found?.ok && olderThan(found.host_version, CHOICE_HOST_VERSION)) {
    const old = 'the helper is too old to apply it: run install.py again';
    return { model: old, effort: old };
  }
  if (editor || route === 'ide') {
    const name = editor?.name || 'the editor';
    return { model: `${name} uses its own model menu`, effort: `${name} uses its own effort menu` };
  }
  if (route === 'browser') return { model: true, effort: provider === 'gemini' ? 'gemini.google.com has no effort setting' : true };
  if (route === 'app') {
    if (provider === 'codex') {
      const reach = !olderThan(found?.host_version, APP_RUN_HOST_VERSION) || found?.codex_trusted ? true : 'Codex reads it once install.py has run again';
      return { model: reach, effort: reach };
    }
    if (provider === 'gemini') {
      if (found?.platform && found.platform !== 'darwin') return { model: 'the Antigravity app uses its own model menu', effort: 'the Antigravity app uses its own effort menu' };
      const reach = olderThan(found?.host_version, ANTIGRAVITY_SEND_HOST_VERSION) ? 'the helper sends it in the choice once install.py has run again' : true;
      return { model: reach, effort: reach };
    }
    return { model: true, effort: 'the Claude app takes effort only from its own menu' };
  }
  if (provider === 'gemini' && cliOf(found, provider)?.exe === 'gemini') return { model: 'the Gemini CLI runs the model set in its own settings', effort: 'the Gemini CLI has no effort setting' };
  return { model: true, effort: true };
}

// Routes that run what the tool's own settings say when Version and Effort stay at Default.
export function readsToolSettings(provider, route, found) {
  if (['terminal', 'herdr', 'rex'].includes(route)) return true;
  if (route === 'app') return provider === 'codex';
  return editorsOf(found).find((e) => editorRoute(e) === route)?.kind === 'vscode';
}

// What a route runs when the popup leaves model and effort at Default.
function defaultText(provider, route, found) {
  if (route === 'browser') return { model: `the one picked on ${WEB[provider].site}`, effort: '' };
  if (route === 'app' && provider !== 'codex') return { model: `the one picked in the ${APP_NAMES[provider] || 'app'}`, effort: '' };
  const editor = editorsOf(found).find((e) => editorRoute(e) === route);
  if (editor?.kind === 't3code') return { model: 'the one picked in T3 Code', effort: '' };
  if (!found?.ok) return { model: '', effort: '' };
  if (!('models' in found)) return { model: 'run install.py again to see it here', effort: '' };
  const model = found.models?.[provider];
  const effort = model?.effort ? `${EFFORT_NAMES[model.effort] || model.effort} effort` : '';
  if (!model?.id) return { model: `${cliName(found, provider)}'s default`, effort };
  return { model: `${modelName(model.id)} (${model.source})`, effort };
}

// Which model and effort a summary will use on a route, as one line for the popup, naming
// any part of the choice the route cannot take.
export function modelNote(provider, route, found, choice = {}) {
  const fallback = defaultText(provider, route, found);
  if (!fallback.model && !choice.model && !choice.effort) return '';
  const reach = choiceReach(provider, route, found);
  const picked = choice.model ? (modelChoices(provider, found).find((m) => m.id === choice.model)?.name || modelName(choice.model)) : null;
  const modelText = picked && reach.model === true ? picked : fallback.model;
  const effortText = choice.effort && reach.effort === true ? `${EFFORT_NAMES[choice.effort]} effort` : fallback.effort;
  const misses = [...new Set([choice.model && reach.model !== true ? reach.model : null, choice.effort && reach.effort !== true ? reach.effort : null].filter(Boolean))];
  return `Model: ${modelText}${effortText ? ` · ${effortText}` : ''}${misses.length ? ` (${misses.join('; ')})` : ''}`;
}

// Short names for a route that failed, in the fallback message.
export function routeName(provider, route, found) {
  if (route === 'terminal') return `${cliName(found, provider)} terminal`;
  if (route === 'app') return APP_NAMES[provider] || 'App';
  const editor = editorsOf(found).find((e) => editorRoute(e) === route);
  if (editor) return editor.name;
  return { herdr: 'Herdr', rex: 'Rex', ide: 'IDE' }[route] || route;
}
