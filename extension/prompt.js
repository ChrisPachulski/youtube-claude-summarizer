// Prompt text shared by every route: the Claude Code file, and the claude.ai message.

export const BULLET_OPTIONS = [5, 10];
export const DEFAULT_BULLETS = 5;

export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function taskText(bullets) {
  return [
    `Summarize this YouTube video in exactly ${bullets} bullet points.`,
    '',
    '- Start with one line: the video title and channel.',
    `- Then exactly ${bullets} bullets, in the order the video covers them. The first bullet states the video's main point or conclusion.`,
    '- Each bullet is one complete, specific idea (names, numbers, claims, recommendations), at most 30 words.',
    '- Use only what the transcript says. No outside facts, no intro or closing remarks.',
    '- Write in English, whatever language the transcript is in.',
  ].join('\n');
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
export function buildDocument(video, bullets) {
  const description = descriptionText(video);
  return [
    `# YouTube transcript: ${video.title || video.videoId}`,
    '',
    '## Task',
    '',
    taskText(bullets),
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
export function buildBrowserParts(video, bullets) {
  const description = descriptionText(video);
  return {
    instruction: `${taskText(bullets)}\n\nThe video details and the full transcript follow.\n\n`,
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
