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
      editor: 'rich-textarea .ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"][role="textbox"]',
      send: 'button.send-button, button[aria-label="Send message"], button[aria-label*="Send" i]',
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
  function replaceText(editor, text) {
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) editor.select();
    else window.getSelection().selectAllChildren(editor);
    document.execCommand('insertText', false, text);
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
    replaceText(editor, job.instruction);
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
    report(true, `Summary requested on ${SITE_NAME}.`);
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
