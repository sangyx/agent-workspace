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
