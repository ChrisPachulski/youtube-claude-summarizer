// Which model (provider) and route a summary uses, and which routes this machine can offer.
// Shared by the service worker and the popup; no side effects.

export const PROVIDERS = ['claude', 'gemini', 'codex'];
export const DEFAULT_PROVIDER = 'claude';
export const ROUTES = ['browser', 'app', 'terminal', 'herdr', 'ide'];
export const PROVIDER_NAMES = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };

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
  claude: { browser: 'Web (claude.ai)', app: 'App (Claude desktop)', terminal: 'Code (terminal)', herdr: 'Herdr', ide: 'IDE (VS Code, Cursor…)' },
  gemini: { browser: 'Web (gemini.google.com)', app: 'App', terminal: 'CLI (terminal)', herdr: 'Herdr', ide: 'IDE' },
  codex: { browser: 'Web (chatgpt.com)', app: 'App (Codex desktop)', terminal: 'CLI (terminal)', herdr: 'Herdr', ide: 'IDE' },
};

// Why a route is greyed out, when the helper answered.
export const UNAVAILABLE = {
  claude: {
    app: 'Claude desktop app not found by the helper.',
    terminal: 'Claude Code not found by the helper.',
    herdr: 'Needs Claude Code and a running Herdr server.',
    ide: "Needs VS Code, Cursor, Windsurf, VS Code Insiders or VSCodium with Anthropic's Claude Code extension.",
  },
  gemini: {
    app: 'Gemini has no desktop app the helper can open with a prompt.',
    terminal: 'Neither the Antigravity CLI (agy) nor the Gemini CLI was found by the helper.',
    herdr: 'Needs the Antigravity or Gemini CLI and a running Herdr server.',
    ide: 'No editor link fills in a Gemini prompt.',
  },
  codex: {
    app: 'Codex desktop app (ChatGPT) not found by the helper.',
    terminal: 'Codex CLI not found by the helper.',
    herdr: 'Needs the Codex CLI and a running Herdr server.',
    ide: "Codex's editor extension has no link that fills in a prompt; use App or CLI.",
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

export function availableRoutes(found, provider = DEFAULT_PROVIDER) {
  const ok = Boolean(found?.ok);
  const cli = Boolean(cliOf(found, provider));
  return {
    browser: true,
    app: ok && ((provider === 'claude' && Boolean(found.claude_app)) || (provider === 'codex' && Boolean(found.codex_app))),
    terminal: cli,
    herdr: cli && Boolean(found.herdr_running),
    ide: ok && provider === 'claude' && Array.isArray(found.ide_editors) && found.ide_editors.length > 0,
  };
}

// The stored choice when this machine can use it, else Web.
export function pickRoute(available, preference) {
  return ROUTES.includes(preference) && available[preference] ? preference : 'browser';
}

export function cliName(found, provider) {
  return cliOf(found, provider)?.name || DEFAULT_CLI[provider];
}

export function routeLabels(provider, found) {
  const cli = cliName(found, provider);
  return {
    herdr: `${cli} in a new tab of the Herdr workspace "YouTube summaries"`,
    terminal: `${cli} in a new terminal window`,
    app: provider === 'codex' ? 'a new thread in the Codex app, prompt filled in' : 'a new chat in the Claude app',
    ide: 'a new Claude Code tab in your editor, prompt filled in',
    browser: `a new ${WEB[provider].site} conversation`,
  };
}

// Short names for a route that failed, in the fallback message.
export function routeName(provider, route, found) {
  if (route === 'terminal') return `${cliName(found, provider)} terminal`;
  if (route === 'app') return APP_NAMES[provider] || 'App';
  return { herdr: 'Herdr', ide: 'IDE' }[route] || route;
}
