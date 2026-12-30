/**
 * Antigravity puts its own notes into the agent's reply, such as
 * "<SYSTEM_MESSAGE>Background task … completed with result: …</SYSTEM_MESSAGE>"
 * when a command it ran in the background ends. Shown as they are, they read
 * as garbled text: each becomes one short line instead.
 */
const NOTE = /<SYSTEM_MESSAGE>([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/g;
const OPEN = '<SYSTEM_MESSAGE>';

/** One line for a note's body. */
function noteLine(body: string): string {
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const task = /^Background task .*completed/i.test(lines[0]);
  if (!task) return `_${lines[0].replace(/[_*`]/g, '')}_`;
  const exit = lines.find((l) => /^Command exited with code -?\d+/i.test(l))?.match(/-?\d+/)?.[0];
  const logAt = lines.findIndex((l) => /^(Log )?output:$/i.test(l));
  const last = logAt >= 0 ? lines.slice(logAt + 1).pop() : undefined;
  const head = `Background task finished${exit !== undefined ? ` (exit code ${exit})` : ''}`;
  return last ? `${head}: \`${last.replace(/`/g, "'")}\`` : head;
}

/** The text with each note as one short line; the text unchanged when it has none. */
export function tidyAgentNotes(text: string): string {
  if (!text.includes(OPEN)) return text;
  return text
    .replace(NOTE, (_m, body: string) => `\n\n${noteLine(body)}\n\n`)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Whether streamed text so far is, or may be about to start, such a note (so it is shown only once complete). */
export function holdsAgentNote(text: string): boolean {
  if (text.includes(OPEN)) return true;
  const tail = text.slice(text.lastIndexOf('<'));
  return tail.startsWith('<') && OPEN.startsWith(tail);
}
