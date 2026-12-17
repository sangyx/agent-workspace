import { expect, it } from 'vitest';
import { z } from 'zod';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAdapter } from '../../src/main/providers/claude';
import type { ProviderEvent } from '../../src/main/providers/types';

it('allows active Claude messaging only on the app SDK server in Auto', async () => {
  const events: ProviderEvent[] = [];
  const session = new ClaudeAdapter().createSession({
    cwd: '.', title: 'Worker', permissionMode: 'auto', messagingOnly: true,
    peerTools: [{ name: 'ask_agent', description: 'Ask', schema: z.object({}), run: async () => 'OK' }],
  }, (e) => events.push(e));
  const { canUseTool } = session as unknown as { canUseTool: CanUseTool };
  const check = async (source: string, name = 'ask_agent', forceAsk = false) => {
    const controller = new AbortController();
    const result = canUseTool('mcp__agents__' + name, {}, {
      signal: controller.signal, requestId: 'sample',
      matchedAskRule: forceAsk ? { source: 'user', toolName: 'mcp__agents__ask_agent' } : undefined,
      mcpServer: { name: 'agents', source }, toolUseID: 'sample',
    });
    controller.abort();
    return (await result)?.behavior;
  };
  expect(await check('sdk')).toBe('allow');
  expect(await check('sdk', 'ask_agent', true)).toBe('deny');
  expect(await check('project')).toBe('deny');
  expect(await check('sdk', 'read_agent')).toBe('deny');
  await session.setPermissionMode!('ask');
  expect(await check('sdk')).toBe('deny');
  expect(events.filter((e) => e.type === 'approvalRequested')).toHaveLength(4);
});
