// Offscreen document: copies text to the clipboard for the service worker, which has no DOM.
// execCommand('copy') on a selected textarea is the clipboard path Chrome documents for
// offscreen documents (navigator.clipboard needs a focused page, which this never is).

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'offscreen-copy') return false;
  const area = document.createElement('textarea');
  area.value = String(message.text ?? '');
  document.body.append(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  sendResponse(ok ? { ok: true } : { ok: false, error: 'The browser refused the copy.' });
  return false;
});
