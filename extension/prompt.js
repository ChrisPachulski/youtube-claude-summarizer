// Prompt text shared by every route: the Claude Code file, the claude.ai message and the
// Claude desktop app handoff.

export const BULLET_OPTIONS = [5, 10];
export const DEFAULT_BULLETS = 5;
// The third length choice: the user's own prompt replaces the summary instructions.
export const CUSTOM = 'custom';
export const LENGTH_OPTIONS = [...BULLET_OPTIONS, CUSTOM];
// chrome.storage.sync allows 8 KB per item; 2500 characters stay under it in any script.
export const CUSTOM_PROMPT_MAX = 2500;

export function isLength(value) {
  return LENGTH_OPTIONS.includes(value);
}

// The verdicts the default instructions ask for, one at the end of each bullet.
export const VERDICTS = ['Accurate', 'Inaccurate', 'Disputed', 'Unverified', 'No claim'];

export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function taskText(bullets) {
  return [
    `Summarize this YouTube video in exactly ${bullets} bullet points, then fact-check each bullet.`,
    '',
    '- Line 1: the video title and channel, nothing else.',
    '- The video tells a story from a point of view: the creator made it to argue, show, warn or persuade. The bullets carry that story, not only the facts in it.',
    '- Bullet 1: the point the creator is making, and why they made this video.',
    `- Then the other bullets, in the order the video covers them. Each gives what the video says and what it does for the creator's point: the reason, the evidence, the turn.`,
    `- The last bullet: what the creator wants the viewer to take away or do.`,
    '- Each bullet: at most 20 words, plain words. Keep names and numbers; drop filler.',
    '- Write the bullets from the transcript only. They report what the video says, even where it is wrong. Write in English.',
    '- Then check each bullet against sources outside the video. Search the web if you have a search tool; if not, use what you know.',
    '- End each bullet with one verdict in square brackets. It does not count toward the 20 words:',
    '  - [Accurate: source]: a reliable source confirms it.',
    '  - [Inaccurate: what is true, source]: a reliable source contradicts it.',
    '  - [Disputed: the disagreement, source]: reliable sources disagree.',
    '  - [Unverified]: you could not confirm it either way. Use this instead of guessing, and for anything newer than your knowledge that you did not search.',
    '  - [No claim]: an opinion, a prediction, a personal story or an instruction.',
    '- A bullet that pairs a fact with the creator\'s view gets the verdict on the fact.',
    '- A source is a name or a link. Link only a page a search returned; never make one up. Keep the other words in the brackets to 15.',
    '- Last line: "Checked with web search." or "Checked from memory, no web search."',
    '- Output only the title line, the bullets and that last line. No intro, no notes.',
  ].join('\n');
}

export function defaultCustomPrompt() {
  return taskText(DEFAULT_BULLETS);
}

// Instructions for a length choice: 5 or 10 bullets, or the custom prompt (default text when empty).
export function instructionsFor(length, customPrompt) {
  if (length !== CUSTOM) return taskText(length);
  const text = String(customPrompt || '').trim().slice(0, CUSTOM_PROMPT_MAX);
  return text || defaultCustomPrompt();
}

export function detailsText(video) {
  const lines = [
    `- Title: ${video.title || 'unknown'}`,
    `- Channel: ${video.channel || 'unknown'}`,
    `- URL: ${video.url}`,
  ];
  if (video.durationSec) lines.push(`- Length: ${formatClock(video.durationSec)}`);
  if (video.captionLabel) lines.push(`- Captions: ${video.captionLabel}`);
  return lines.join('\n');
}

export function descriptionText(video) {
  const text = (video.description || '').trim();
  return text ? text.slice(0, 2000) : '';
}

// Markdown file the Claude Code session reads.
export function buildDocument(video, length, customPrompt) {
  const description = descriptionText(video);
  return [
    `# YouTube transcript: ${video.title || video.videoId}`,
    '',
    '## Task',
    '',
    instructionsFor(length, customPrompt),
    '',
    '## Video',
    '',
    detailsText(video),
    '',
    ...(description ? ['## Description (from the uploader)', '', description, ''] : []),
    '## Transcript',
    '',
    video.transcript,
    '',
  ].join('\n');
}

// claude.ai message: the task typed into the box, the transcript pasted after it.
export function buildBrowserParts(video, length, customPrompt) {
  const description = descriptionText(video);
  return {
    instruction: `${instructionsFor(length, customPrompt)}\n\nThe video details and the full transcript follow.\n\n`,
    attachment: [
      'VIDEO',
      detailsText(video),
      '',
      ...(description ? ['DESCRIPTION', description, ''] : []),
      'TRANSCRIPT',
      video.transcript,
    ].join('\n'),
  };
}

// Claude desktop app. Its claude://claude.ai/new?q= link fills the message box (the app's own
// "Ask Claude" macOS service uses it) and keeps at most 14,336 characters of q. A message that
// fits goes whole into the link; a longer one puts the instructions in the link and the
// details and transcript on the clipboard. The URL cap keeps the link under Windows'
// 32,767-character command line.
export const APP_PREFILL_MAX_CHARS = 14000;
export const APP_URL_MAX_CHARS = 30000;

export function appHandoff(video, length, customPrompt) {
  const { instruction, attachment } = buildBrowserParts(video, length, customPrompt);
  const full = instruction + attachment;
  if (full.length <= APP_PREFILL_MAX_CHARS && encodeURIComponent(full).length <= APP_URL_MAX_CHARS) {
    return { prefill: full, clipboard: null };
  }
  return { prefill: instruction, clipboard: attachment };
}
