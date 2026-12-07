// Showing a conversation again (page switches, the window regaining focus) must not wake its
// session each time: it is warmed when another conversation opens, or once the refresh interval passed.
import { expect, it } from 'vitest';
import { shouldWarm } from '../../src/renderer/state';

it('warms a newly opened conversation at once, the same one only after the interval', () => {
  expect(shouldWarm(undefined, 't1', 1_000, 15_000)).toBe(true);
  const last = { taskId: 't1', at: 1_000 };
  expect(shouldWarm(last, 't1', 2_000, 15_000)).toBe(false);
  expect(shouldWarm(last, 't2', 2_000, 15_000)).toBe(true);
  expect(shouldWarm(last, 't1', 15_000, 15_000)).toBe(true); // returning after the interval, with a little drift
});
