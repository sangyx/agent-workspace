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

it('ends a turn that only waits on background work once the agent is quiet, with no message needed', async () => {
  // Otherwise the turn (and the phone's finished notice) would end only when the user sends the next message.
  const adapter = new AcpAdapter(antigravity, { command: ['node', FAKE], handoverMs: 150, settleMs: 300 });
  const cwd = mkdtempSync(join(tmpdir(), 'amw-agy-acp-work-'));
  const events: ProviderEvent[] = [];
  const s = adapter.createSession({ cwd, title: 'settle', permissionMode: 'auto' }, (e) => events.push(e));
  open.push(s);
  await s.start();
  await s.send('agy-wait: start the cache job');
  await until(() => events.some((e) => e.type === 'turnCompleted'));
  expect(events.filter((e) => e.type === 'turnCompleted').map((e) => e.type === 'turnCompleted' && e.status)).toEqual(['completed']);
  expect(logged().filter((m) => m.method === 'session/prompt')).toHaveLength(1);
  // The next message starts a turn of its own.
  expect(await s.send('hello there')).toBe('turn');
});

it.runIf(process.platform !== 'win32')('takes up its CLI left running on a host without reloading the session, and a message reaches that same CLI', async () => {
  const { spawn } = await import('node:child_process');
  const { peekRun, stopRun } = await import('../../src/main/util/detached');
  const env = { ...process.env, HOME: mkdtempSync(join(tmpdir(), 'amw-agy-home-')) };
  const runner = {
    spawn: (command: string) => spawn('sh', ['-c', command], { env, stdio: 'pipe' }),
    run: (command: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        // Never the real CLI on this computer (its quota check would ask to sign in).
        if (/'agy'/.test(command)) return resolve({ code: 1, stdout: '', stderr: '' });
        const p = spawn('sh', ['-c', command], { env, stdio: 'pipe' });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (d) => (stdout += d));
        p.stderr.on('data', (d) => (stderr += d));
        p.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr }));
      }),
  };
  const adapter = new AcpAdapter(antigravity, { command: ['node', FAKE], handoverMs: 150, runner: () => runner });
  const cwd = mkdtempSync(join(tmpdir(), 'amw-agy-acp-work-'));
  const before: ProviderEvent[] = [];
  const s1 = adapter.createSession({ cwd, host: 'testhost', title: 'left', permissionMode: 'auto' }, (e) => before.push(e));
  await s1.start();
  const id = s1.nativeSessionId()!;
  // It started a job and waits on it (its prompt stays open); the app quits and leaves it running.
  await s1.send('agy-wait: start the cache job');
  await until(() => before.some((e) => e.type === 'usage'));
  expect(s1.holdsWork!()).toBe(true);
  const run = s1.leave!()!;
  expect(run.runId).toMatch(/^[0-9a-f-]{36}$/);

  // The app is back: the same CLI, as it runs.
  const events: ProviderEvent[] = [];
  const s2 = adapter.createSession({ cwd, host: 'testhost', title: 'left', permissionMode: 'auto', resumeNativeSessionId: id, adopt: { runId: run.runId, offset: run.offset, seen: run.offset, bridges: run.bridges } }, (e) => events.push(e));
  try {
    await s2.start();
    expect(s2.nativeSessionId()).toBe(id);
    // Its open prompt is work to keep: closing it now would stop what it started.
    expect(s2.holdsWork!()).toBe(true);
    await s2.send('hello again');
    await until(() => events.some((e) => e.type === 'turnCompleted'));
    const log = logged();
    // One CLI all along: the session was made once and never loaded or resumed; the new prompt ended the open one.
    expect(log.filter((m) => m.method === 'session/new')).toHaveLength(1);
    expect(log.some((m) => m.method === 'session/load' || m.method === 'session/resume')).toBe(false);
    expect(log.filter((m) => m.method === 'session/prompt')).toHaveLength(2);
    expect(log.filter((m) => m.method === 'initialize')).toHaveLength(2);
    expect(events.some((e) => e.type === 'transcriptItem' && e.role === 'assistant' && !!e.text)).toBe(true);
    expect((await peekRun(runner, run.runId, 0)).gone).toBe(false);
    // Taking it up failed (the run is gone): nothing is started in its place.
    const lost = adapter.createSession({ cwd, host: 'testhost', title: 'left', permissionMode: 'auto', resumeNativeSessionId: id, adopt: { runId: '00000000-0000-4000-8000-000000000000', offset: 0, seen: 0 } }, () => {});
    await expect(lost.start()).rejects.toThrow();
    expect(logged().filter((m) => m.method === 'session/new')).toHaveLength(1);
  } finally {
    await s2.close();
    await stopRun(runner, run.runId);
  }
}, 40_000);

it('offers reasoning effort for models listed once per effort level, and switches to the matching variant', async () => {
  process.env.FAKE_ACP_VARIANTS = '1';
  try {
    const adapter = new AcpAdapter(antigravity, { command: ['node', FAKE] });
    // Before any agent starts: one model with its efforts, and the model without levels as it is.
    const listed = await adapter.listModels();
    expect(listed.map((m) => m.id)).toEqual(['neon', 'orchestrator']);
    expect(listed[0]).toMatchObject({ label: 'Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' });
    expect(listed[1].efforts).toBeUndefined();

    const cwd = mkdtempSync(join(tmpdir(), 'amw-agy-acp-work-'));
    const events: ProviderEvent[] = [];
    // A model saved earlier as one of its variants, and an effort picked since.
    const s = adapter.createSession({ cwd, title: 'effort', permissionMode: 'auto', model: 'neon-medium', effort: 'xhigh' }, (e) => events.push(e));
    open.push(s);
    await s.start();
    const setModels = () => logged().filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId);
    expect(setModels().at(-1)).toBe('neon-xhigh');
    await s.setEffort!('low');
    expect(setModels().at(-1)).toBe('neon-low');
    expect(events.filter((e) => e.type === 'model').at(-1)).toMatchObject({ model: 'neon' });
    // To the model without levels and back: the effort is kept for the model that has them.
    await s.setModel!('orchestrator');
    expect(setModels().at(-1)).toBe('orchestrator');
    await s.setEffort!('high');
    await s.setModel!('neon');
    expect(setModels().at(-1)).toBe('neon-high');
    expect(setModels()).toEqual(['neon-xhigh', 'neon-low', 'orchestrator', 'neon-high']);
  } finally {
    delete process.env.FAKE_ACP_VARIANTS;
  }
});
