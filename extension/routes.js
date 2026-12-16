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
export const APP_NAMES = { claude: 'Claude app', codex: 'Codex app' };

// Names in the popup's "Opens in" dropdown.
export const OPTION_NAMES = {
  claude: { browser: 'Web (claude.ai)', app: 'App (Claude desktop)', terminal: 'Code (terminal)', herdr: 'Herdr', rex: 'Rex', ide: 'IDE' },
  gemini: { browser: 'Web (gemini.google.com)', app: 'App', terminal: 'CLI (terminal)', herdr: 'Herdr', rex: 'Rex', ide: 'IDE' },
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
    app: 'Gemini has no desktop app the helper can open with a prompt.',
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
    app: ok && ((provider === 'claude' && Boolean(found.claude_app)) || (provider === 'codex' && Boolean(found.codex_app))),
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
    app: provider === 'codex' ? 'a new thread in the Codex app, prompt filled in' : 'a new chat in the Claude app',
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

// Which model a summary will use on a route, as one line for the popup.
export function modelNote(provider, route, found) {
  if (route === 'browser') return `Model: the one picked on ${WEB[provider].site}`;
  if (route === 'app') return `Model: the one picked in the ${APP_NAMES[provider] || 'app'}`;
  const editor = editorsOf(found).find((e) => editorRoute(e) === route);
  if (editor?.kind === 't3code') return 'Model: the one picked in T3 Code';
  if (!found?.ok) return '';
  if (!('models' in found)) return 'Model: run install.py again to see it here';
  const model = found.models?.[provider];
  const cli = cliName(found, provider);
  return model ? `Model: ${modelName(model.id)} (${model.source})` : `Model: ${cli}'s default`;
}

// Short names for a route that failed, in the fallback message.
export function routeName(provider, route, found) {
  if (route === 'terminal') return `${cliName(found, provider)} terminal`;
  if (route === 'app') return APP_NAMES[provider] || 'App';
  const editor = editorsOf(found).find((e) => editorRoute(e) === route);
  if (editor) return editor.name;
  return { herdr: 'Herdr', rex: 'Rex', ide: 'IDE' }[route] || route;
}
