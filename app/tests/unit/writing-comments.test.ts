import { describe, expect, it } from 'vitest';
import { revisionRequest } from '../../src/renderer/writing-comments';

describe('writing comments', () => {
  const first = { quote: 'One line\n另一行', note: 'Make this shorter.', start: 0, end: 12 };
  const last = { quote: 'Result', note: '  Define the metric.  ', start: 25, end: 31 };

  it('quotes only selected text in reading order and keeps each comment with it', () => {
    const comments = [last, first];
    const text = revisionRequest(comments);
    expect(text).toContain('1. Passage\n> One line\n> 另一行\n\nComment\nMake this shorter.\n\n2. Passage\n> Result\n\nComment\nDefine the metric.');
    expect(comments[0]).toBe(last);
  });

  it('keeps separate comments on repeated phrases', () => {
    const text = revisionRequest([{ ...first, quote: last.quote }, last]);
    expect(text.match(/> Result/g)).toHaveLength(2);
  });

  it('does not transfer empty or unfinished reviews', () => {
    expect(revisionRequest([])).toBe('');
    expect(revisionRequest([first, { ...last, note: '  ' }])).toBe('');
  });
});
