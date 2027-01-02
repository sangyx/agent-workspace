// A host's research server lists its tools live, so notify_phone may appear after the agent started:
// it is still the app's own tool, allowed without a permission card.
import { expect, it } from 'vitest';
import { hostToolServer } from '../../src/main/providers/acp-mcp';

it('owns notify_phone on a host even when it was not listed at the start', () => {
  const bridge = hostToolServer([], { command: 'python3', args: ['bridge.py'], env: {} });
  expect(bridge.owns('MCP Tool notify_phone')).toBe(true);
  expect(bridge.owns('notify_phone')).toBe(true);
  expect(bridge.owns('MCP Tool run_shell')).toBe(false);
});
