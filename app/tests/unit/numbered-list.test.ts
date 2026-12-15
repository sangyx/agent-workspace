import { expect, it } from 'vitest';
import { nextListItem } from '../../src/renderer/numbered-list';

it('continues an ordered item at the caret without losing indentation or punctuation', () => {
  for (const [line, next] of [
    ['1.', '2. '],
    ['1. First item', '2. '],
    ['1.第一项', '2. '],
    ['1、第一项', '2、 '],
    ['  09) item', '  10) '],
    ['10） 下一项', '11） '],
  ]) {
    const before = 'Intro\n' + line;
    expect(nextListItem(before + '\nTail', before.length)).toBe('\n' + next);
  }
});

it('leaves normal messages, decimals and mid-line edits alone', () => {
  for (const text of ['Send this', '3.14', 'in 1. place', '1.2.3', '999999999. final'])
    expect(nextListItem(text, text.length)).toBeNull();
  expect(nextListItem('1. item', 3)).toBeNull();
});
