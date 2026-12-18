// Runs on claude.ai, gemini.google.com and chatgpt.com. When the background worker opened
// this tab for a summary, it types the task into the message box, pastes the transcript
// after it (a long paste may become an attachment) and sends the message.

(() => {
  if (globalThis.__ytClaudeInjectorLoaded) return;
  globalThis.__ytClaudeInjectorLoaded = true;

  const CLAIM_TRIES = 10;
  // Read at document_start, before the app rewrites the URL.
  const TOKEN = (location.hash.match(/yt-claude=([A-Za-z0-9-]+)/) || [])[1];
  const EDITOR_WAIT_MS = 45000;
  // Long pastes upload as attachments before send enables.
  const SEND_WAIT_MS = 60000;
  const PATH_POLL_MS = 2000;
  // Per site: the message box, the send button, and the paths that mean "log in first".
  const SITES = {
    'claude.ai': {
      editor: 'div.ProseMirror[contenteditable="true"], [contenteditable="true"][data-testid="chat-input"], div[contenteditable="true"][role="textbox"]',
      send: 'button[aria-label="Send message"], button[aria-label="Send Message"], button[aria-label*="Send" i], button[data-testid="send-button"]',
      login: /^\/(login|logout|signup)/,
    },
    'gemini.google.com': {
      // The Lexical box (data-test-id="prompt-input") replaced the Quill one (.ql-editor) in December 2026.
      editor: '[data-test-id="prompt-input"][contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"][role="textbox"]',
      send: 'button[data-test-id="send-button"], button.send-button, button[aria-label="Send message"], button[aria-label*="Send" i]',
      login: null,
    },
    'chatgpt.com': {
      editor: '#prompt-textarea[contenteditable="true"], div.ProseMirror[contenteditable="true"], textarea#prompt-textarea, textarea#mobile-composer-prompt, textarea[aria-label*="ChatGPT" i]',
      send: 'button[data-testid="send-button"], button#composer-submit-button, button[aria-label="Send"], button[aria-label="Send prompt"], button[aria-label="Send message"]',
      login: /^\/auth\//,
    },
  };
  const SITE = SITES[location.hostname] || SITES['claude.ai'];
  const SITE_NAME = SITES[location.hostname] ? location.hostname : 'claude.ai';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(find, timeoutMs, stepMs = 250) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = find();
      if (found) return found;
      await sleep(stepMs);
    }
    return null;
  }

  // With a URL token the job must exist, so retry briefly; without one, ask once by tab.
  async function claimJob() {
    const tries = TOKEN ? CLAIM_TRIES : 1;
    for (let i = 0; i < tries; i += 1) {
      const reply = await chrome.runtime.sendMessage({ type: 'claude-claim-job', token: TOKEN }).catch(() => null);
      if (reply?.job) return reply.job;
      if (i + 1 < tries) await sleep(500);
    }
    return null;
  }

  function sendButton() {
    const candidates = [...document.querySelectorAll(SITE.send)];
    return candidates.find((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.offsetParent !== null) || null;
  }

  function uploadsPending() {
    return !!document.querySelector('[data-testid*="file-thumbnail"] [role="progressbar"], [aria-busy="true"][data-testid*="attachment"], [data-testid*="upload"] [role="progressbar"]');
  }

  function typeText(editor, text) {
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      editor.setSelectionRange(editor.value.length, editor.value.length);
    } else {
      const sel = window.getSelection();
      sel.selectAllChildren(editor);
      sel.collapseToEnd();
    }
    document.execCommand('insertText', false, text);
  }

  // The first text replaces whatever the box holds: a site may restore an old draft into it.
  // gemini.google.com's Lexical box takes in a selection only after its selectionchange event,
  // so when the old text survives the first try, the retries give the select-all a beat before
  // typing. A site may restyle what was typed (a "- " line becomes a list), so the check allows
  // shorter text but not longer, and wants the end of the task in place.
  async function replaceText(editor, text) {
    const flat = (s) => s.replace(/\s+/g, ' ').trim();
    const want = flat(text);
    for (let i = 0; i < 3; i += 1) {
      editor.focus();
      if (editor instanceof HTMLTextAreaElement) editor.select();
      else window.getSelection().selectAllChildren(editor);
      if (i > 0) await sleep(100);
      document.execCommand('insertText', false, text);
      await sleep(150);
      const got = flat(editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText);
      if (got.length <= want.length && got.endsWith(want.slice(-40))) return true;
    }
    return false;
  }

  // ---- the model and effort picked in the popup, chosen in the site's own menus ----

  const MENU_WAIT_MS = 3000;
  const SLIDER_SAVE_MS = 1200;
  const textOf = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !el.closest('[inert], [aria-hidden="true"]');
  const menuItems = (root = document) => [...root.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].filter(visible);

  // Radix menus open and select on pointer events, not on a bare click().
  function press(el) {
    const init = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', init));
    el.dispatchEvent(new MouseEvent('mousedown', init));
    el.dispatchEvent(new PointerEvent('pointerup', init));
    el.dispatchEvent(new MouseEvent('mouseup', init));
    el.click();
  }

  const closeMenus = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  async function openMenu(button) {
    closeMenus();
    await waitFor(() => !document.querySelector('[role="menu"]'), 1500, 100);   // a closing menu would swallow the press
    await sleep(150);
    press(button);
    return waitFor(() => menuItems().length && document.querySelector('[role="menu"]'), MENU_WAIT_MS, 100);
  }

  async function openSubmenu(trigger) {
    const before = document.querySelectorAll('[role="menu"]').length;
    trigger.focus();
    trigger.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await waitFor(() => document.querySelectorAll('[role="menu"]').length > before, MENU_WAIT_MS, 100);
    const menus = [...document.querySelectorAll('[role="menu"]')];
    return menus[menus.length - 1];
  }

  // Which of a slider's levels an effort means, by name, else by position.
  const EFFORT_WORDS = { none: ['none', 'instant'], low: ['low', 'light', 'instant'], medium: ['medium', 'standard'], high: ['high'], xhigh: ['extra high', 'extra', 'xhigh', 'heavy'], max: ['max', 'maximum', 'pro'], ultra: ['ultra', 'pro'] };
  const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  function levelFor(effort, names) {
    const words = EFFORT_WORDS[effort] || [effort];
    const named = names.findIndex((n) => words.includes(n.toLowerCase()));
    if (named >= 0) return named;
    if (effort === 'max' || effort === 'ultra') return names.length - 1;   // the highest the model offers
    if (effort === 'none' || effort === 'low') return 0;
    const rank = Math.max(0, EFFORT_RANK.indexOf(effort));
    return Math.round((rank / (EFFORT_RANK.length - 1)) * (names.length - 1));
  }

  // What a site took in place of what was asked for, told to the user with the result.
  const substitutions = [];

  const PICKERS = {
    'claude.ai': {
      button: () => document.querySelector('[data-testid="model-selector-dropdown"]'),
      label: (b) => b.getAttribute('aria-label') || textOf(b),
      // Full ids for the Claude app link: "Opus 5.5" is claude-opus-5-5.
      learn(rows) {
        const ids = {};
        for (const row of rows) {
          const m = textOf(row).match(/^([A-Z][a-z]+) (\d+)(?:\.(\d+))?/);
          if (m) ids[m[1].toLowerCase()] = `claude-${m[1].toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ''}`;
        }
        if (Object.keys(ids).length) chrome.runtime.sendMessage({ type: 'claude-models', ids }).catch(() => {});
      },
      async model(choice) {
        const button = this.button();
        if (this.label(button).includes(choice.modelLabel)) return true;   // ?model= in the URL already chose it
        await openMenu(button);
        const rows = menuItems().filter((i) => i.getAttribute('role') === 'menuitemradio');
        this.learn(rows);
        const row = rows.find((i) => textOf(i).startsWith(choice.modelLabel));
        if (!row) return false;
        press(row);
        await sleep(400);
        return this.label(this.button()).includes(choice.modelLabel);
      },
      async effort(choice) {
        const words = (l) => l.split(/\s+/);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (words(this.label(this.button())).includes(choice.effortLabel)) return true;
          await this.pickEffort(choice);
        }
        return words(this.label(this.button())).includes(choice.effortLabel);
      },
      async pickEffort(choice) {
        await openMenu(this.button());
        this.learn(menuItems().filter((i) => i.getAttribute('role') === 'menuitemradio'));
        const trigger = menuItems().find((i) => textOf(i).startsWith('Effort'));
        if (!trigger) return false;
        const sub = await openSubmenu(trigger);
        const row = sub && menuItems(sub).find((i) => textOf(i).startsWith(choice.effortLabel));
        if (!row) return false;
        press(row);
        await sleep(400);
        closeMenus();
        await sleep(300);
        return true;
      },
    },
    'chatgpt.com': {
      button: () => document.querySelector('button[aria-label="Select ChatGPT model"]'),
      current: () => textOf(document.querySelector('[data-model-selection-label]')?.parentElement),
      async model(choice) {
        await openMenu(this.button());
        const listRow = () => menuItems().find((i) => i.getAttribute('role') === 'menuitemradio' && textOf(i) === choice.modelLabel);
        if (!listRow()) {
          const toggle = document.querySelector('[data-model-picker-view-toggle="true"]');
          if (toggle) press(toggle);
          await waitFor(listRow, MENU_WAIT_MS, 100);
        }
        const row = listRow();
        if (!row) return false;
        if (row.getAttribute('aria-checked') !== 'true') press(row);
        await sleep(500);
        closeMenus();
        await sleep(200);
        await openMenu(this.button());
        const ok = this.current().startsWith(choice.modelLabel.replace(/^GPT-/, ''));
        closeMenus();
        return ok;
      },
      // The Power slider: arrow keys step it, and its status says "High, 3 of 6."
      async effort(choice) {
        await openMenu(this.button());
        const slider = await waitFor(() => document.querySelector('[data-reasoning-slider="true"]'), MENU_WAIT_MS, 100);
        if (!slider) { closeMenus(); return false; }
        const status = () => textOf(slider.closest('[data-model-picker-power-slider]')?.parentElement?.querySelector('[role="status"]') || document.querySelector('[data-model-picker-power-slider]')?.parentElement?.querySelector('[role="status"]'));
        const parse = () => { const m = status().match(/^([^,]+), (\d+) of (\d+)/); return m ? { name: m[1], at: Number(m[2]), of: Number(m[3]) } : null; };
        const step = async (key) => { slider.focus(); slider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); await sleep(250); };
        let now = parse();
        if (!now) { closeMenus(); return false; }
        while (now.at > 1) { await step('ArrowLeft'); const next = parse(); if (!next || next.at === now.at) break; now = next; }
        // One slider runs across models (Sol Instant ... Astra Pro): with a model picked, only its own steps count.
        const own = choice.modelLabel ? choice.modelLabel.replace(/^GPT-/, '') : null;
        const steps = [{ name: now.name, model: this.current() }];
        while (steps.length < now.of) { await step('ArrowRight'); const next = parse(); if (!next) break; steps.push({ name: next.name, model: this.current() }); }
        const allowed = steps.map((s, i) => ({ ...s, at: i + 1 })).filter((s) => !own || s.model.startsWith(own));
        if (!allowed.length) { closeMenus(); return false; }
        const picked = allowed[levelFor(choice.effort, allowed.map((s) => s.name))];
        const target = picked.at;
        if (!(EFFORT_WORDS[choice.effort] || []).includes(picked.name.toLowerCase())) substitutions.push(`${SITE_NAME} has no ${choice.effortLabel} effort for this model, so it uses ${picked.name}`);
        // chatgpt.com keeps only steps it had time to save, so the way to the target goes slowly.
        const settle = async (key) => { await step(key); await sleep(SLIDER_SAVE_MS); };
        let at = parse()?.at || steps.length;
        while (at > target) { await settle('ArrowLeft'); at -= 1; }
        while (at < target) { await settle('ArrowRight'); at += 1; }
        await sleep(SLIDER_SAVE_MS);
        const landed = parse();
        closeMenus();
        return Boolean(landed) && landed.at === target;
      },
    },
    'gemini.google.com': {
      button: () => document.querySelector('button[aria-label^="Selected model"]'),
      async model(choice) {
        if ((this.button()?.getAttribute('aria-label') || '').includes(choice.modelLabel)) return true;
        await openMenu(this.button());
        const row = menuItems().find((i) => i.getAttribute('role') === 'menuitemradio' && new RegExp(`\\b${choice.modelLabel}\\b`, 'i').test(textOf(i)));
        if (!row) { closeMenus(); return false; }
        press(row);
        await sleep(500);
        return (this.button()?.getAttribute('aria-label') || '').toLowerCase().includes(choice.modelLabel.toLowerCase()) || row.getAttribute('aria-checked') === 'true';
      },
    },
  };

  // Picks what it can and says what it could not; the summary is sent either way.
  async function applyChoice(choice) {
    const picker = PICKERS[SITE_NAME];
    if (!choice || !picker || (!choice.modelLabel && !choice.effortLabel)) return [];
    const button = await waitFor(() => picker.button(), 10000);
    if (!button) return [`${SITE_NAME}'s model menu was not found, so it used its own choice`];
    const missed = [];
    for (const [kind, label] of [['model', choice.modelLabel], ['effort', choice.effortLabel]]) {
      if (!label || !picker[kind]) continue;
      const ok = await picker[kind](choice).catch(() => false);
      closeMenus();
      await sleep(200);
      if (!ok) missed.push(`could not pick ${kind === 'model' ? label : `${label} effort`} in ${SITE_NAME}'s menu`);
    }
    return [...missed, ...substitutions.splice(0)];
  }

  function pasteText(editor, text) {
    editor.focus();
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    editor.dispatchEvent(event);
    return event.defaultPrevented;
  }

  async function run() {
    const job = await claimJob();
    if (!job) {
      if (TOKEN) chrome.runtime.sendMessage({ type: 'claude-job-result', token: TOKEN, ok: false, message: `The summary request expired before ${SITE_NAME} loaded. Summarize again.` }).catch(() => {});
      return;
    }
    const report = (ok, message) => chrome.runtime.sendMessage({ type: 'claude-job-result', token: job.token, ok, message }).catch(() => {});
    if (SITE.login && SITE.login.test(location.pathname)) {
      report(false, `Log in to ${SITE_NAME} in that tab. The summary sends by itself once you are in (within 10 minutes).`);
      return;
    }
    if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
    const editor = await waitFor(() => document.querySelector(SITE.editor), EDITOR_WAIT_MS);
    if (!editor) {
      report(false, `${SITE_NAME} message box not found. If ${SITE_NAME} asks you to log in or verify, do that in the tab; the summary sends by itself afterwards (within 10 minutes).`);
      return;
    }
    await sleep(800);
    const missed = await applyChoice(job.choice);
    if (!(await replaceText(editor, job.instruction))) {
      report(false, `${SITE_NAME}'s message box kept an older draft. Clear the box in that tab and summarize again.`);
      return;
    }
    await sleep(300);
    const handled = pasteText(editor, job.attachment);
    if (!handled) typeText(editor, job.attachment);
    await sleep(1500);
    const button = await waitFor(() => (uploadsPending() ? null : sendButton()), SEND_WAIT_MS, 400);
    if (!button) {
      report(false, `Transcript is in the ${SITE_NAME} message box, but the send button never enabled. Press Enter to send.`);
      return;
    }
    button.click();
    sent = true;
    report(true, `Summary requested on ${SITE_NAME}.${missed.length ? ` Note: ${missed.join('; ')}.` : ''}`);
  }

  // Each site is a single-page app: logging in can land on the chat page without a page load,
  // so try again whenever the path changes, until this page has sent one summary.
  let sent = false;
  let busy = false;
  let lastPath = location.pathname;

  async function attempt() {
    if (busy || sent) return;
    busy = true;
    try {
      await run();
    } catch (err) {
      chrome.runtime.sendMessage({ type: 'claude-job-result', token: TOKEN, ok: false, message: String(err?.message || err) }).catch(() => {});
    } finally {
      busy = false;
    }
  }

  attempt();
  setInterval(() => {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    attempt();
  }, PATH_POLL_MS);
})();
