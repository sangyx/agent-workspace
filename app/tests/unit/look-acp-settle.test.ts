// On a host, an Antigravity prompt can stay open while it only waits on background work: once its model
// finished a step and the run has been quiet, the turn counts as over (so a phone hears it finished).
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ACP_SETTLE_MS, lookAtRun } from '../../src/runtime/look';

const update = (kind: string, extra: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: kind, ...extra } } });

function run(lines: string[], ageMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'amw-look-'));
  writeFileSync(join(dir, 'out'), lines.join('\n') + '\n');
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(join(dir, 'out'), at, at);
  return dir;
}

it('takes a quiet run whose model finished a step as idle', () => {
  const dir = run([update('agent_message_chunk', { content: { type: 'text', text: 'Started the job.' } }), update('usage_update', { used: 10, size: 100 })], ACP_SETTLE_MS + 5000);
  expect(lookAtRun(dir, 'acp').phase).toBe('idle');
});

it('keeps a run working right after a step, or mid-step', () => {
  const fresh = run([update('agent_message_chunk', { content: { type: 'text', text: 'x' } }), update('usage_update', { used: 10, size: 100 })], 1000);
  expect(lookAtRun(fresh, 'acp').phase).toBe('working');
  const midStep = run([update('usage_update', { used: 10, size: 100 }), update('tool_call', { toolCallId: 't', title: 'Run', kind: 'execute', status: 'in_progress' })], ACP_SETTLE_MS + 5000);
  expect(lookAtRun(midStep, 'acp').phase).toBe('working');
});
