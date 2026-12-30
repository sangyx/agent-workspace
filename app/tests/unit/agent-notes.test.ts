import { describe, expect, it } from 'vitest';
import { holdsAgentNote, tidyAgentNotes } from '../../src/shared/agent-notes';

const note = '\n\n\n<SYSTEM_MESSAGE>\nBackground task e34b/task-19472 completed with result:\nCommand exited with code 0.\nLog output:\ncross-review: quota left codex ?%\ncross-review: verdict=PASS\n</SYSTEM_MESSAGE>';

describe('Antigravity notes in replies', () => {
  it('shows a background task note as one short line', () => {
    expect(tidyAgentNotes(note)).toBe('Background task finished (exit code 0): `cross-review: verdict=PASS`');
  });

  it('keeps the reply around a note', () => {
    expect(tidyAgentNotes(`Review sent.${note}\nIt passed.`)).toBe('Review sent.\n\nBackground task finished (exit code 0): `cross-review: verdict=PASS`\n\nIt passed.');
  });

  it('leaves other text alone', () => {
    expect(tidyAgentNotes('a < b and <b>bold</b>')).toBe('a < b and <b>bold</b>');
  });

  it('holds streamed text that is or may start a note', () => {
    expect(holdsAgentNote('\n\n<SYSTEM_')).toBe(true);
    expect(holdsAgentNote('x <SYSTEM_MESSAGE>\nBackground')).toBe(true);
    expect(holdsAgentNote('a < b')).toBe(false);
    expect(holdsAgentNote('plain reply')).toBe(false);
  });
});
