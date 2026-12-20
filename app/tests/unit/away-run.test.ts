// A CLI left working on its host while the app was closed: its output read in its own protocol, its requests put
// to the user and answered in the run, and the turn's end noticed. The host is a local shell here.
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lastAcpUpdate, protocolOf, readLine, readOutput } from '../../src/main/away-run';
import { detachedSpawn, leaveRun, peekRun, type RemoteRunner } from '../../src/main/util/detached';
import { AcpAdapter } from '../../src/main/providers/acp';
import { MockAdapter } from '../../src/main/providers/mock';
import { acpAgent } from '../../src/shared/acp-agents';
import { Workspace } from '../../src/main/workspace';

describe('reading a left run', () => {
  it('Claude Code: a result ends the turn, can_use_tool asks, an MCP call to the app blocks', () => {
    expect(readLine('claude', JSON.stringify({ type: 'result', subtype: 'success', result: 'All done.' }))).toEqual({ kind: 'done', ok: true, text: 'All done.' });
    const ask = readLine('claude', JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf build' } } }));
    expect(ask).toMatchObject({ kind: 'request', request: { key: 'claude:r1', headline: 'Bash: rm -rf build' } });
    if (ask?.kind !== 'request') throw new Error();
    expect(JSON.parse(ask.request.answer('accept'))).toEqual({ type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { behavior: 'allow', updatedInput: { command: 'rm -rf build' } } } });
    expect(JSON.parse(ask.request.answer('decline')).response.response.behavior).toBe('deny');
    expect(readLine('claude', JSON.stringify({ type: 'control_request', request_id: 'r2', request: { subtype: 'mcp_message', server_name: 'research' } }))).toMatchObject({ kind: 'blocked' });
    expect(readLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'make test' } }] } }))).toEqual({ kind: 'activity', text: 'Bash: make test', tool: 'execute' });
  });

  it('Codex: turn/completed ends it, approvals ask and are answered by id', () => {
    expect(readLine('codex', JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }))).toEqual({ kind: 'done', ok: true });
    const ask = readLine('codex', JSON.stringify({ id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'npm publish' } }));
    if (ask?.kind !== 'request') throw new Error();
    expect(ask.request.headline).toBe('Run command: npm publish');
    expect(JSON.parse(ask.request.answer('acceptForSession'))).toEqual({ id: 7, result: { decision: 'acceptForSession' } });
  });

  it('ACP: a stopReason ends the prompt, request_permission offers the agent’s own options', () => {
    expect(readLine('acp', JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }))).toEqual({ kind: 'done', ok: true });
    const ask = readLine('acp', JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: { toolCall: { title: 'Run make deploy' }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } }));
    if (ask?.kind !== 'request') throw new Error();
    expect(ask.request.options.map((o) => o.id)).toEqual(['ok', 'no']);
    expect(JSON.parse(ask.request.answer('ok'))).toEqual({ jsonrpc: '2.0', id: 9, result: { outcome: { outcome: 'selected', optionId: 'ok' } } });
  });

  it('keeps an unfinished last line for the next read', () => {
    const a = readOutput('claude', '', '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n{"type":"res');
    expect(a.events).toEqual([{ kind: 'activity', text: 'hi' }]);
    expect(readOutput('claude', a.carry, 'ult","subtype":"success"}\n').events).toEqual([{ kind: 'done', ok: true }]);
    // A call to the app's own research tools needs the app: the left run is blocked, not put to the user.
    for (const title of ['Run mcp_research_research_record', 'research_overview'])
      expect(readLine('acp', JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/request_permission', params: { toolCall: { title }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }] } }))).toMatchObject({ kind: 'blocked' });
    // A command that only mentions such a name is asked as usual.
    expect(readLine('acp', JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/request_permission', params: { toolCall: { title: 'Run python research_tool.py' }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }] } }))).toMatchObject({ kind: 'request' });
    expect(protocolOf('antigravity')).toBe('acp');
  });

  it('ACP: tells a step that only waits from a prompt already answered', () => {
    const usage = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update' } } });
    const answered = JSON.stringify({ jsonrpc: '2.0', result: { stopReason: 'end_turn' }, id: 8 });
    expect(lastAcpUpdate([usage])).toBe('usage_update');
    expect(lastAcpUpdate([usage, answered, ''])).toBe('ended');
    expect(lastAcpUpdate([answered, usage])).toBe('usage_update');
  });
});

const home = mkdtempSync(join(tmpdir(), 'amw-away-'));
const env = { ...process.env, HOME: home };
const runner: RemoteRunner = {
  spawn: (command) => spawn('sh', ['-c', command], { env, stdio: 'pipe' }),
  run: (command) =>
    new Promise((resolve) => {
      const p = spawn('sh', ['-c', command], { env, stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      p.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr }));
    }),
};

// A Claude Code CLI in miniature: works a little, asks to run a command, and after the answer finishes its turn
// (then waits for more input, as the real one does).
const CLI = [
  `echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"make build"}}]}}'`,
  'sleep 0.5',
  `echo '{"type":"control_request","request_id":"q1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"make deploy"}}}'`,
  'read answer',
  'case "$answer" in *allow*) echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"result\\":\\"deployed\\"}";; *) echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"error_during_execution\\"}";; esac',
  'while read more; do :; done',
].join('\n');

const isPosix = process.platform !== 'win32';
describe.runIf(isPosix)('a run left while it waits on a request', () => {
  it('says which requests are still unanswered when it is left', async () => {
    const proc = detachedSpawn(runner, [`echo '{"type":"control_request","request_id":"a1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}}'`, 'read x', `echo '{"type":"control_request","request_id":"a2","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm x"}}}'`, 'while read y; do :; done'].join('\n'));
    let out = '';
    proc.stdout.on('data', (d: Buffer) => (out += d.toString()));
    const until = async (re: RegExp) => {
      const end = Date.now() + 10_000;
      while (!re.test(out)) {
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(/"a1"/);
    proc.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'a1', response: { behavior: 'allow', updatedInput: {} } } }) + '\n');
    await until(/"a2"/);
    const run = leaveRun(proc)!;
    const open = run.recent.map((l) => readLine('claude', l)).filter((e) => e?.kind === 'request' && !run.answered.includes(e.request.key.split(':')[1]));
    expect(open.map((e) => (e?.kind === 'request' ? e.request.key : ''))).toEqual(['claude:a2']);
    const { stopRun } = await import('../../src/main/util/detached');
    await stopRun(runner, run.runId);
  }, 20_000);
});

describe('an agent left working on its host while the app was closed', () => {
  it('is read when the app is back: its request goes on its card, the answer reaches the run, and its turn’s end reconnects it', async () => {
    // The run as the app left it when it quit.
    const proc = detachedSpawn(runner, CLI);
    let seen = 0;
    proc.stdout.on('data', (d: Buffer) => (seen += d.length));
    await new Promise((r) => setTimeout(r, 300));
    const run = leaveRun(proc)!;
    expect(run.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(proc.kill()).toBe(false); // left: nothing done here reaches it

    const dataDir = mkdtempSync(join(tmpdir(), 'amw-away-data-'));
    const first = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5) }, backgroundModel: async () => '' });
    const repo = mkdtempSync(join(tmpdir(), 'amw-away-repo-'));
    writeFileSync(join(repo, 'README.md'), 'x');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const p = await first.addProject(repo);
    const t = await first.createTask({ projectId: p.projectId, provider: 'mock', isolate: false });
    const stored = (first as unknown as { store: { data: { tasks: Array<Record<string, unknown>> } } }).store.data.tasks.find((x) => x.taskId === t.taskId)!;
    Object.assign(stored, { host: 'testhost', status: 'running', awayRun: { host: 'testhost', runId: run.runId, offset: 0, protocol: 'claude', since: new Date().toISOString() } });
    await first.shutdown();

    // The app is back.
    const ws = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5) }, backgroundModel: async () => '', remoteRunner: () => runner, awayPollMs: 200 });
    try {
      const open = () => ws.snapshot().attention.find((a) => a.taskId === t.taskId && a.state === 'open' && a.kind === 'approval');
      const until = async (pred: () => unknown, ms = 10_000) => {
        const end = Date.now() + ms;
        while (!pred()) {
          if (Date.now() > end) throw new Error('timed out');
          await new Promise((r) => setTimeout(r, 50));
        }
      };
      expect(ws.snapshot().tasks.find((x) => x.taskId === t.taskId)!.status).toBe('running');
      await until(open);
      expect(open()).toMatchObject({ headline: 'Bash: make deploy' });
      expect(ws.snapshot().tasks.find((x) => x.taskId === t.taskId)!.status).toBe('waiting_for_user');
      // A message meanwhile waits for the turn to end.
      await ws.send(t.taskId, 'And then tidy up.', 'text');
      await ws.respondAttention(open()!.id, 'accept');
      await until(() => ws.transcript(t.taskId).some((i) => /testhost while the app was closed|ended with an error/.test(i.text)));
      const said = ws.transcript(t.taskId).map((i) => i.text);
      expect(ws.snapshot().tasks.find((x) => x.taskId === t.taskId)!.awayRun).toBeUndefined();
      expect(said.some((x) => /finished on testhost/.test(x))).toBe(true);
      expect(said.some((x) => /Approval decision sent .* on testhost: Allow once/.test(x))).toBe(true);
      // The run was stopped and removed on the host.
      expect((await peekRun(runner, run.runId, 0)).gone).toBe(true);
      // The queued message went once it was connected again.
      await until(() => ws.transcript(t.taskId).some((i) => i.role === 'user' && i.text === 'And then tidy up.'));
    } finally {
      await ws.shutdown();
    }
  }, 30_000);

  it('one that stopped at a tool only the app provides goes on by itself once connected again', async () => {
    const proc = detachedSpawn(runner, [`echo '{"type":"control_request","request_id":"m1","request":{"subtype":"mcp_message","server_name":"research"}}'`, 'while read y; do :; done'].join('\n'));
    await new Promise((r) => setTimeout(r, 300));
    const run = leaveRun(proc)!;
    const dataDir = mkdtempSync(join(tmpdir(), 'amw-away-data-'));
    const first = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5) }, backgroundModel: async () => '' });
    const repo = mkdtempSync(join(tmpdir(), 'amw-away-repo-'));
    writeFileSync(join(repo, 'README.md'), 'x');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const p = await first.addProject(repo);
    const t = await first.createTask({ projectId: p.projectId, provider: 'mock', isolate: false });
    await first.send(t.taskId, 'Start the study.', 'text');
    await new Promise((r) => setTimeout(r, 200));
    const stored = (first as unknown as { store: { data: { tasks: Array<Record<string, unknown>> } } }).store.data.tasks.find((x) => x.taskId === t.taskId)!;
    await first.shutdown();
    Object.assign(stored, { host: 'testhost', status: 'running', awayRun: { host: 'testhost', runId: run.runId, offset: 0, protocol: 'claude', since: new Date().toISOString() } });
    (first as unknown as { store: { save(): void; flush(): void } }).store.save();
    (first as unknown as { store: { flush(): void } }).store.flush();
    const ws = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5) }, backgroundModel: async () => '', remoteRunner: () => runner, awayPollMs: 200 });
    try {
      // What the agent was told once connected again (not shown in the conversation, as after a lost connection).
      const live = (ws as unknown as { live: Map<string, { session: { history?: { messages: Array<{ role: string; text: string }> } } }> }).live;
      const told = () => (live.get(t.taskId)?.session.history?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.text).join('\n');
      const end = Date.now() + 15_000;
      while (!/tools the app provides; they are available again/.test(told())) {
        if (Date.now() > end) throw new Error(`timed out: ${told()}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ws.transcript(t.taskId).some((i) => i.role === 'system' && /stopped on testhost at a call to the tools the app provides \(research\) while the app was closed; it goes on now/.test(i.text))).toBe(true);
    } finally {
      await ws.shutdown();
    }
  }, 30_000);
});

describe.runIf(isPosix)('an Antigravity agent left waiting on work it started in the background', () => {
  it('is taken up as it runs when the app is back: a message kept meanwhile reaches the same CLI, and nothing is stopped or reloaded', async () => {
    const FAKE = join(__dirname, '../fixtures/fake-acp-agent.mjs');
    const dataDir = mkdtempSync(join(tmpdir(), 'amw-away-data-'));
    const logFile = join(dataDir, 'acp-log.jsonl');
    process.env.FAKE_ACP_DIR = join(dataDir, 'acp-store');
    process.env.FAKE_ACP_LOG = logFile;
    const agentEnv = { ...env, FAKE_ACP_DIR: process.env.FAKE_ACP_DIR, FAKE_ACP_LOG: logFile };
    const agentRunner: RemoteRunner = {
      spawn: (command) => spawn('sh', ['-c', command], { env: agentEnv, stdio: 'pipe' }),
      run: (command) =>
        new Promise((resolve) => {
          // Never the real CLI on this computer (its quota check would ask to sign in).
          if (/'agy'/.test(command)) return resolve({ code: 1, stdout: '', stderr: '' });
          const c = spawn('sh', ['-c', command], { env: agentEnv, stdio: 'pipe' });
          let stdout = '';
          let stderr = '';
          c.stdout.on('data', (d) => (stdout += d));
          c.stderr.on('data', (d) => (stderr += d));
          c.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr }));
        }),
    };
    const adapter = () => new AcpAdapter(acpAgent('antigravity')!, { command: ['node', FAKE], handoverMs: 150, runner: () => agentRunner });
    const repo = mkdtempSync(join(tmpdir(), 'amw-away-repo-'));
    writeFileSync(join(repo, 'README.md'), 'x');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    // Its CLI on the host: it started a job, said so, and waits on it with its prompt open; then the app quit.
    const before: Array<{ type: string }> = [];
    const s1 = adapter().createSession({ cwd: repo, host: 'testhost', title: 'left', permissionMode: 'auto' }, (e) => before.push(e));
    await s1.start();
    await s1.send('agy-wait: start the cache job');
    const waitFor = async (pred: () => unknown, ms = 15_000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await waitFor(() => before.some((e) => e.type === 'usage'));
    const native = s1.nativeSessionId()!;
    const run = s1.leave!()!;

    const first = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5), antigravity: adapter() }, backgroundModel: async () => '' });
    const p = await first.addProject(repo);
    const t = await first.createTask({ projectId: p.projectId, provider: 'mock', isolate: false });
    const data = (first as unknown as { store: { data: { tasks: Array<Record<string, unknown>>; sessions: Array<Record<string, unknown>> } } }).store.data;
    const stored = data.tasks.find((x) => x.taskId === t.taskId)!;
    await first.shutdown();
    data.sessions.push({ localId: 's-left', taskId: t.taskId, provider: 'antigravity', nativeSessionId: native, cwd: repo, integrationMode: 'managed', createdAt: new Date().toISOString() });
    // (As a version before this one left it: no word of its last update, nor of how far the app had read.)
    Object.assign(stored, { provider: 'antigravity', host: 'testhost', status: 'running', sessionLocalId: 's-left', awayRun: { host: 'testhost', runId: run.runId, offset: run.offset, protocol: 'acp', since: new Date().toISOString() } });
    (first as unknown as { store: { save(): void; flush(): void } }).store.save();
    (first as unknown as { store: { flush(): void } }).store.flush();

    const ws = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5), antigravity: adapter() }, backgroundModel: async () => '', remoteRunner: () => agentRunner, awayPollMs: 200 });
    try {
      // Said while it is still away: kept.
      await ws.send(t.taskId, 'Can the next job start now?', 'text');
      expect(ws.transcript(t.taskId).some((i) => /Will be sent when/.test(i.text))).toBe(true);
      await waitFor(() => ws.transcript(t.taskId).some((i) => i.role === 'system' && /Connected again to .* on testhost; what it started there keeps running/.test(i.text)));
      expect(ws.snapshot().tasks.find((x) => x.taskId === t.taskId)!.awayRun).toBeUndefined();
      // The kept message went to it, and it answered.
      await waitFor(() => ws.transcript(t.taskId).some((i) => i.role === 'user' && i.text === 'Can the next job start now?'));
      await waitFor(() => ws.transcript(t.taskId).some((i) => i.role === 'assistant' && !!i.text));
      const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string });
      expect(log.filter((m) => m.method === 'session/new')).toHaveLength(1);
      expect(log.some((m) => m.method === 'session/load' || m.method === 'session/resume')).toBe(false);
      expect(log.filter((m) => m.method === 'session/prompt')).toHaveLength(2);
      // The run on the host was neither stopped nor removed.
      expect((await peekRun(agentRunner, run.runId, 0)).gone).toBe(false);
      expect((await peekRun(agentRunner, run.runId, 0)).exit).toBeNull();

      // It starts another job and waits on it; the app is closed and opened again, and then closed once more
      // before anything is said: each time its CLI is left running, since its open prompt holds that work.
      const systemLines = (w: Workspace) => w.transcript(t.taskId).filter((i) => i.role === 'system' && /Connected again to/.test(i.text)).length;
      await ws.send(t.taskId, 'agy-wait: start the second job', 'text');
      await waitFor(() => ws.transcript(t.taskId).filter((i) => i.role === 'assistant' && /Started in the background/.test(i.text)).length >= 1);
      await new Promise((r) => setTimeout(r, 300));
      await ws.shutdown();
      const left = (w: Workspace) => (w as unknown as { store: { data: { tasks: Array<{ taskId: string; awayRun?: { runId: string; from?: number; last?: string; bridges?: unknown } }> } } }).store.data.tasks.find((x) => x.taskId === t.taskId)!.awayRun;
      expect(left(ws)).toMatchObject({ runId: run.runId, last: 'usage_update' });
      expect(left(ws)!.from).toBeGreaterThan(0);
      expect(left(ws)!.bridges).toBeDefined();
      const again = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock'), 5), antigravity: adapter() }, backgroundModel: async () => '', remoteRunner: () => agentRunner, awayPollMs: 200 });
      await waitFor(() => systemLines(again) === 2);
      // (Its tools were served again as its CLI knows them: no word of tools being offline this time.)
      expect(again.transcript(t.taskId).filter((i) => /are offline until it is reconnected/.test(i.text))).toHaveLength(1);
      await again.shutdown();
      expect(left(again)).toMatchObject({ runId: run.runId });
      expect((await peekRun(agentRunner, run.runId, 0)).exit).toBeNull();
      const all = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string });
      expect(all.filter((m) => m.method === 'session/new')).toHaveLength(1);
      expect(all.some((m) => m.method === 'session/load' || m.method === 'session/resume')).toBe(false);
    } finally {
      await ws.shutdown().catch(() => {});
      const { stopRun } = await import('../../src/main/util/detached');
      await stopRun(agentRunner, run.runId);
      delete process.env.FAKE_ACP_LOG;
      delete process.env.FAKE_ACP_DIR;
    }
  }, 60_000);
});
