import { describe, expect, it } from 'vitest';
import type { TranscriptItem } from '../../src/shared/types';
import { keepRewindHistory, rewindInstructions } from '../../src/shared/rewind';

// New branches use upstream's fork-from-message; conversations rewound before that keep working:
// their copied (inherited) history survives refreshes and reaches a fresh session as quoted context.
const item = (id: string, role: TranscriptItem['role'], text: string, inherited = false): TranscriptItem =>
  ({ id, taskId: 't', role, text, createdAt: '2026-11-29T00:00:00Z', ...(inherited ? { inherited: true } : {}) }) as TranscriptItem;

describe('conversations rewound before fork-from-message', () => {
  it('keeps the copied history ahead of the fresh native history', () => {
    const saved = [item('a', 'user', 'old question', true), item('b', 'assistant', 'old answer', true), item('n1', 'user', 'stale')];
    const native = [item('n1', 'user', 'new question')];
    expect(keepRewindHistory(saved, native).map((i) => i.id)).toEqual(['a', 'b', 'n1']);
  });
  it('gives a fresh session the copied history as quoted data only', () => {
    const text = rewindInstructions([item('a', 'user', 'old question', true), item('x', 'user', 'not copied')]);
    expect(text).toContain('old question');
    expect(text).not.toContain('not copied');
    expect(rewindInstructions([item('x', 'user', 'plain')])).toBe('');
  });
});
