// Runs on claude.ai. When the background worker opened this tab for a summary, it types
// the task into the message box, pastes the transcript after it (claude.ai turns a long
// paste into an attachment) and sends the message.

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
  const EDITOR_SELECTOR = 'div.ProseMirror[contenteditable="true"], [contenteditable="true"][data-testid="chat-input"], div[contenteditable="true"][role="textbox"]';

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
    const candidates = [...document.querySelectorAll('button[aria-label="Send message"], button[aria-label="Send Message"], button[aria-label*="Send" i], button[data-testid="send-button"]')];
    return candidates.find((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.offsetParent !== null) || null;
  }

  function uploadsPending() {
    return !!document.querySelector('[data-testid*="file-thumbnail"] [role="progressbar"], [aria-busy="true"][data-testid*="attachment"], [data-testid*="upload"] [role="progressbar"]');
  }

  function typeText(editor, text) {
    editor.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(editor);
    sel.collapseToEnd();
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
      if (TOKEN) chrome.runtime.sendMessage({ type: 'claude-job-result', token: TOKEN, ok: false, message: 'The summary request expired before claude.ai loaded. Summarize again.' }).catch(() => {});
      return;
    }
    const report = (ok, message) => chrome.runtime.sendMessage({ type: 'claude-job-result', token: job.token, ok, message }).catch(() => {});
    if (/^\/(login|logout|signup)/.test(location.pathname)) {
      report(false, 'Log in to claude.ai in that tab. The summary sends by itself once you are in (within 10 minutes).');
      return;
    }
    if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
    const editor = await waitFor(() => document.querySelector(EDITOR_SELECTOR), EDITOR_WAIT_MS);
    if (!editor) {
      report(false, 'claude.ai message box not found. If claude.ai asks you to log in or verify, do that in the tab; the summary sends by itself afterwards (within 10 minutes).');
      return;
    }
    await sleep(800);
    typeText(editor, job.instruction);
    await sleep(300);
    const handled = pasteText(editor, job.attachment);
    if (!handled) typeText(editor, job.attachment);
    await sleep(1500);
    const button = await waitFor(() => (uploadsPending() ? null : sendButton()), SEND_WAIT_MS, 400);
    if (!button) {
      report(false, 'Transcript is in the claude.ai message box, but the send button never enabled. Press Enter to send.');
      return;
    }
    button.click();
    sent = true;
    report(true, 'Summary requested on claude.ai.');
  }

  // claude.ai is a single-page app: logging in can land on /new without a page load,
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
