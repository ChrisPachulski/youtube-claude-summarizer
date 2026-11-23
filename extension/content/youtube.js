// Runs on youtube.com. Answers the background worker with the current video's transcript.
//
// Source order:
//   1. YouTube's player API as the IOS, then ANDROID_VR, app client. Their caption URLs
//      work without the proof-of-origin token the web player's URLs now require.
//   2. The page's own "Show transcript" panel, read from the DOM.

(() => {
  if (globalThis.__ytClaudeSummaryLoaded) return;
  globalThis.__ytClaudeSummaryLoaded = true;

  const PLAYER_CLIENTS = [
    { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
    { clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L' },
  ];
  // One timestamped paragraph per 30 seconds of video.
  const PARAGRAPH_MS = 30000;
  const PANEL_WAIT_MS = 15000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function videoIdFromUrl(href) {
    const url = new URL(href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const m = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  }

  function textOf(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (node.simpleText) return node.simpleText;
    if (Array.isArray(node.runs)) return node.runs.map((r) => r.text).join('');
    return '';
  }

  function clock(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  // [{startMs, text}] -> "[00:00] text ..." paragraphs.
  function paragraphs(lines) {
    const out = [];
    let start = null;
    let buf = [];
    for (const { startMs, text } of lines) {
      if (start === null) start = startMs;
      if (startMs - start >= PARAGRAPH_MS && buf.length) {
        out.push(`[${clock(start)}] ${buf.join(' ')}`);
        start = startMs;
        buf = [];
      }
      buf.push(text);
    }
    if (buf.length) out.push(`[${clock(start)}] ${buf.join(' ')}`);
    return out.join('\n');
  }

  function cleanText(t) {
    return t.replace(/\s+/g, ' ').trim();
  }

  function preferredLanguages() {
    const langs = (navigator.languages || [navigator.language || 'en']).map((l) => l.toLowerCase().split('-')[0]);
    return [...new Set([...langs, 'en'])];
  }

  // Manual captions in a preferred language, then auto captions in one, then anything.
  function pickTrack(tracks) {
    const langs = preferredLanguages();
    const base = (t) => (t.languageCode || '').toLowerCase().split('-')[0];
    const isAuto = (t) => t.kind === 'asr';
    for (const lang of langs) {
      const manual = tracks.find((t) => base(t) === lang && !isAuto(t));
      if (manual) return manual;
      const auto = tracks.find((t) => base(t) === lang && isAuto(t));
      if (auto) return auto;
    }
    return tracks.find((t) => !isAuto(t)) || tracks[0];
  }

  async function playerResponse(videoId, client) {
    const res = await fetch(`${location.origin}/youtubei/v1/player?prettyPrint=false`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client: { ...client, hl: 'en', gl: 'US' } }, videoId, contentCheckOk: true, racyCheckOk: true }),
    });
    if (!res.ok) throw new Error(`player API ${client.clientName}: HTTP ${res.status}`);
    return res.json();
  }

  async function captionLines(track) {
    const url = new URL(track.baseUrl);
    // Same origin as the page, so www and m. both work.
    url.host = location.host;
    url.searchParams.set('fmt', 'json3');
    const res = await fetch(url.toString(), { credentials: 'omit' });
    const raw = await res.text();
    if (!raw) throw new Error('caption file came back empty');
    const data = JSON.parse(raw);
    return (data.events || [])
      .filter((e) => Array.isArray(e.segs))
      .map((e) => ({ startMs: e.tStartMs || 0, text: cleanText(e.segs.map((s) => s.utf8 || '').join('')) }))
      .filter((l) => l.text);
  }

  function detailsFrom(player) {
    const d = player.videoDetails || {};
    return { title: d.title || '', channel: d.author || '', durationSec: Number(d.lengthSeconds) || 0, description: d.shortDescription || '' };
  }

  async function fromPlayerApi(videoId) {
    const errors = [];
    for (const client of PLAYER_CLIENTS) {
      try {
        const player = await playerResponse(videoId, client);
        const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
        if (!tracks.length) {
          errors.push(`${client.clientName}: ${player?.playabilityStatus?.status || 'no'} / no caption tracks`);
          continue;
        }
        const track = pickTrack(tracks);
        const lines = await captionLines(track);
        if (!lines.length) throw new Error('caption track has no text');
        const label = textOf(track.name) || track.languageCode;
        return { ...detailsFrom(player), captionLabel: track.kind === 'asr' && !/auto/i.test(label) ? `${label} (auto-generated)` : label, transcript: paragraphs(lines), source: `player-api:${client.clientName}` };
      } catch (err) {
        errors.push(`${client.clientName}: ${err.message}`);
      }
    }
    throw new Error(errors.join('; '));
  }

  // ---- Fallback: the page's transcript panel ----

  function panelSegments() {
    return [...document.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model')];
  }

  function parseClock(text) {
    const parts = (text.match(/\d+(?::\d+)+/) || [''])[0].split(':').map(Number);
    return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
  }

  function segmentLine(el) {
    const stamp = el.querySelector('.segment-timestamp, [class*="timestamp"]');
    const body = el.querySelector('.segment-text, yt-formatted-string.segment-text, [class*="segment-text"], span[role="text"]');
    const stampText = cleanText(stamp ? stamp.textContent : '');
    let text = cleanText(body ? body.textContent : '');
    if (!text) {
      // Newer view model: "0:18 18 seconds words..." in one block.
      text = cleanText(el.innerText || '').replace(/^\d+(?::\d+)+\s*/, '').replace(/^(\d+\s+(hours?|minutes?|seconds?),?\s*)+/i, '');
    }
    return { startMs: parseClock(stampText || el.innerText || ''), text };
  }

  async function openTranscriptPanel() {
    if (panelSegments().length) return;
    document.querySelector('#description-inline-expander #expand, ytd-text-inline-expander #expand')?.click();
    await sleep(500);
    const button = document.querySelector('ytd-video-description-transcript-section-renderer button')
      || [...document.querySelectorAll('button')].find((b) => /transcript/i.test(b.getAttribute('aria-label') || b.textContent || ''));
    if (!button) throw new Error('this video has no "Show transcript" button');
    button.click();
    const deadline = Date.now() + PANEL_WAIT_MS;
    while (Date.now() < deadline) {
      if (panelSegments().length) return;
      await sleep(300);
    }
    throw new Error('transcript panel did not load');
  }

  function pageDetails() {
    const title = cleanText(document.querySelector('h1.ytd-watch-metadata, h1 yt-formatted-string')?.textContent || document.title.replace(/ - YouTube$/, ''));
    const channel = cleanText(document.querySelector('ytd-watch-metadata ytd-channel-name a, #owner #channel-name a')?.textContent || '');
    return { title, channel, description: '' };
  }

  async function fromTranscriptPanel() {
    await openTranscriptPanel();
    await sleep(400);
    const lines = panelSegments().map(segmentLine).filter((l) => l.text);
    if (!lines.length) throw new Error('transcript panel is empty');
    // The <video> element may be playing an ad.
    const lastStartSec = Math.round(lines[lines.length - 1].startMs / 1000);
    return { ...pageDetails(), durationSec: lastStartSec, captionLabel: 'YouTube transcript panel', transcript: paragraphs(lines), source: 'transcript-panel' };
  }

  async function getTranscript(only) {
    const videoId = videoIdFromUrl(location.href);
    if (!videoId) return { ok: false, error: 'This tab is not a YouTube video.' };
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const errors = [];
    const sources = { api: () => fromPlayerApi(videoId), panel: () => fromTranscriptPanel() };
    for (const [name, source] of Object.entries(sources)) {
      if (only && only !== name) continue;
      try {
        const found = await source();
        return { ok: true, video: { videoId, url, ...found } };
      } catch (err) {
        errors.push(err.message);
      }
    }
    return { ok: false, error: `No transcript found for this video (${errors.join(' | ')})` };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'yt-ping') {
      sendResponse({ ok: true, videoId: videoIdFromUrl(location.href) });
      return false;
    }
    if (message?.type === 'yt-get-transcript') {
      getTranscript(message.only).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    return false;
  });
})();
