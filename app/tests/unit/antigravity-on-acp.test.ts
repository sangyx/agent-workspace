// Antigravity runs through the generic ACP provider only. A conversation saved by the earlier
// Antigravity-specific provider (same provider id, same native session id from `agy acp`) still
// reopens, and the model list is available before any agent has started.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acpAgent } from '../../src/shared/acp-agents';
import { AcpAdapter } from '../../src/main/providers/acp';
import type { ProviderEvent, ProviderSession } from '../../src/main/providers/types';

const FAKE = join(__dirname, '../fixtures/fake-acp-agent.mjs');
const antigravity = acpAgent('antigravity')!;
const open: ProviderSession[] = [];
let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'amw-agy-acp-'));
  process.env.FAKE_ACP_DIR = join(dir, 'store');
  process.env.FAKE_ACP_LOG = join(dir, 'log.jsonl');
});
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  delete process.env.FAKE_ACP_LOG;
});
const until = async (pred: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const logged = () => readFileSync(process.env.FAKE_ACP_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

it('reopens a conversation saved before the switch, by its native session id', async () => {
  const adapter = new AcpAdapter(antigravity, { command: ['node', FAKE] });
  const cwd = mkdtempSync(join(tmpdir(), 'amw-agy-acp-work-'));
  const first: ProviderEvent[] = [];
  const s1 = adapter.createSession({ cwd, title: 'saved', permissionMode: 'auto' }, (e) => first.push(e));
  open.push(s1);
  await s1.start();
  await s1.send('hello');
  await until(() => first.some((e) => e.type === 'turnCompleted'));
  const id = s1.nativeSessionId()!;
  await s1.close();
  open.length = 0;
  // What the store keeps for such a task: provider 'antigravity' and the native session id.
  const again: ProviderEvent[] = [];
  const s2 = new AcpAdapter(antigravity, { command: ['node', FAKE] }).createSession({ cwd, title: 'saved', permissionMode: 'auto', resumeNativeSessionId: id }, (e) => again.push(e));
  open.push(s2);
  await s2.start();
  expect(s2.nativeSessionId()).toBe(id);
  expect(logged().some((m) => m.method === 'session/load' && m.params?.sessionId === id)).toBe(true);
});

it('lists models before any agent has started, without sending a prompt', async () => {
  const models = await new AcpAdapter(antigravity, { command: ['node', FAKE] }).listModels();
  expect(models.map((m) => m.id)).toEqual(expect.arrayContaining(['fake-small', 'fake-large']));
  expect(logged().some((m) => m.method === 'session/prompt')).toBe(false);
});

it('sends a message at once when the agent only waits on background work, and keeps it for a turn that is busy', async () => {
  const adapter = new AcpAdapter(antigravity, { command: ['node', FAKE], handoverMs: 150 });
  const cwd = mkdtempSync(join(tmpdir(), 'amw-agy-acp-work-'));
  const events: ProviderEvent[] = [];
  const s = adapter.createSession({ cwd, title: 'waiting', permissionMode: 'auto' }, (e) => events.push(e));
  open.push(s);
  await s.start();
  const prompts = () => logged().filter((m) => m.method === 'session/prompt').length;
  const completed = () => events.filter((e) => e.type === 'turnCompleted');

  // The agent started a job, said so, and now waits on it: its prompt stays open.
  await s.send('agy-wait: start the cache job');
  await until(() => events.some((e) => e.type === 'usage'));
  expect(completed()).toHaveLength(0);
  // A message now is kept at first (ACP has no steering)...
  expect(await s.send('hello there', { steerId: 'kept' })).toBe('steer');
  // ...and goes as the next prompt once the agent has been quiet: the waiting turn ends normally.
  await until(() => completed().length === 2);
  expect(completed().map((e) => e.type === 'turnCompleted' && e.status)).toEqual(['completed', 'completed']);
  expect(events.some((e) => e.type === 'steerConsumed' && e.steerId === 'kept')).toBe(true);
  expect(prompts()).toBe(2);

  // While the model is still working (no finished step, no quiet), a message waits for the turn's end as before.
  const before = completed().length;
  await s.send('silent');
  expect(await s.send('again')).toBe('steer');
  await new Promise((r) => setTimeout(r, 600));
  expect(completed().length).toBe(before);
  await until(() => completed().length === before + 2);
});
