// A phone lists only recent conversations, and any that needs the user, however old.
import { expect, it } from 'vitest';
import { recentForPhone, type RemoteTaskStatus } from '../../src/shared/remote-protocol';

const now = Date.parse('2027-01-10T12:00:00Z');
const day = 86_400_000;
const t = (id: string, daysAgo: number, status: RemoteTaskStatus = 'done', unread?: boolean) => ({ id, status, updatedAt: new Date(now - daysAgo * day).toISOString(), ...(unread ? { unread } : {}) });

it('keeps recent chats and old ones that need the user', () => {
  const tasks = [t('fresh', 1), t('old', 10), t('old-working', 10, 'working'), t('old-waiting', 10, 'waiting'), t('old-unread', 10, 'done', true), t('old-asked', 10)];
  const shown = recentForPhone(tasks, [{ taskId: 'old-asked' }], now).map((x) => x.id);
  expect(shown).toEqual(['fresh', 'old-working', 'old-waiting', 'old-unread', 'old-asked']);
});

it('keeps a chat whose time cannot be read', () => {
  expect(recentForPhone([{ id: 'x', status: 'done' as const, updatedAt: '' }], [], now)).toHaveLength(1);
});
