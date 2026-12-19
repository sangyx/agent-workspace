// Peer tools: a working agent calls other agents. Unlike the main agent's tools (main-agent.ts), these
// sit next to the agent's own tools, so it can hand work to another agent (another CLI, another host)
// and use the answer in its own work. Every agent keeps its own permission mode: a message from a peer
// is only a message, and nothing here answers another agent's approval requests.
import { z } from 'zod';
import { CODING_PROVIDERS, type AgentProvider, type CodingProvider, type Task } from '../shared/types';
import type { WorkspaceTool } from './main-agent';
import type { StartArgs } from './providers/types';

const messagingTools = new Set(['list_workspace_agents', 'check_agent_connection', 'ask_agent', 'send_to_agent']);

/** A live mode change takes effect on the next call. Never grant the broader dispatch tools. */
export function autoMessage(args: StartArgs, name: string): boolean {
  return args.messagingOnly === true && args.permissionMode === 'auto' &&
    messagingTools.has(name) && !!args.peerTools?.some((t) => t.name === name);
}

// The host supplies this scoped reader separately from the messaging tools.
export function contextReader(args: StartArgs) {
  return args.extraTools?.find((tool) => tool.name === 'read_project_context');
}

export function autoAgentTool(args: StartArgs, name: string): boolean {
  return autoMessage(args, name) || (args.permissionMode === 'auto' && contextReader(args)?.name === name);
}

/** What the peer tools need from the workspace (implemented by Workspace). */
export interface PeerHost {
  listAgents(): Array<{
    task: Task;
    projectName: string;
    pending: string[];
    connected: boolean;
  }>;
  activeAgent(task: Task): boolean;
  checkAgentConnection(task: Task): Promise<string>;
  findAgent(name: string): Task | undefined;
  transcriptText(taskId: string, limit: number): string;
  /** Sends `text` from `fromId` to `toId`; with reportBack, the target's next finished turn is sent back to the caller. */
  sendFromPeer(fromId: string, toId: string, text: string, opts: { interrupt?: boolean; reportBack?: boolean }): Promise<{ ok: boolean; delivery?: string; error?: string; messageId?: string }>;
  /** Waits until the agent's current turn ends (or the time runs out); returns its final reply, or undefined on timeout. */
  waitForTurn(taskId: string, timeoutMs: number, messageId?: string): Promise<string | undefined>;
  /** Counts the caller's user messages: call limits are per message, like the main agent's. */
  turnOf(taskId: string): number;
  /** Lead agents only: start a worker in the caller's own project folder. */
  createFromPeer(callerId: string, args: { name: string; provider: AgentProvider; model?: string }): Promise<Task>;
  /** A reused worker takes its lead's current permission mode. */
  inheritPermission(callerId: string, workerId: string): Promise<void>;
  availableProviders(): AgentProvider[];
}

/** Calls per message the caller receives: a backstop against loops between agents, not a working limit. */
export const MAX_PEER_CALLS_PER_TURN = 20;
const MAX_SAME_CALL = 3;
/** The longest one ask_agent call waits; longer work reports back on its own (report_back). */
export const MAX_WAIT_MIN = 30;

const agentArg = z.string().describe('The agent’s name as list_workspace_agents shows it, e.g. "Execution agent · Rubric Repair", or its short alias.');

export function peerTools(host: PeerHost, caller: Task, messagingOnly = false): WorkspaceTool[] {
  const agent = (name: unknown): Task => {
    const t = host.findAgent(String(name ?? ''));
    if (!t) throw new Error(`No agent named "${String(name)}". Call list_workspace_agents to see the names.`);
    if (t.taskId === caller.taskId) throw new Error('That is you. Name another agent.');
    if (messagingOnly && !host.activeAgent(t)) throw new Error('This agent is no longer active.');
    return t;
  };
  let turn = -1;
  let calls = 0;
  const seen = new Map<string, number>();
  const guard = (tools: WorkspaceTool[]): WorkspaceTool[] =>
    tools.map((t) => ({
      ...t,
      run: async (args) => {
        if (messagingOnly && !host.activeAgent(caller)) throw new Error('This agent is no longer active.');
        const now = host.turnOf(caller.taskId);
        if (now !== turn) {
          turn = now;
          calls = 0;
          seen.clear();
        }
        const key = `${t.name} ${JSON.stringify(args)}`;
        const same = (seen.get(key) ?? 0) + 1;
        seen.set(key, same);
        if (++calls > MAX_PEER_CALLS_PER_TURN || same > MAX_SAME_CALL)
          return 'Not run: too many calls to other agents in this turn. Carry on with what you have, or tell the user what you are waiting for.';
        return t.run(args);
      },
    }));
  const tools: WorkspaceTool[] = [
    {
      name: 'list_workspace_agents',
      description: messagingOnly ? 'List active agents by alias, provider, machine, project and status.' : 'List the other agents you can call: name, provider, project, status (running / waiting_for_user / done / idle) and their latest report.',
      schema: z.object({}),
      run: async () => {
        const all = host.listAgents().filter((a) => a.task.taskId !== caller.taskId && (!messagingOnly || host.activeAgent(a.task)));
        if (!all.length) return 'There are no other agents.';
        return all
          .map(({ task: t, projectName, pending, connected }) =>
            [
              `- ${t.name}${t.name !== t.alias ? ` (alias ${t.alias})` : ''} — ${t.provider}${t.host ? ` on ${t.host}` : ''}, project "${projectName}", status ${t.status}${connected ? '' : ' (not connected; resumes when messaged)'}`,
              ...(messagingOnly ? [] : [`  latest: ${t.summary}`]),
              ...(!messagingOnly && pending.length ? [`  waiting on the user: ${pending.join(' | ')}`] : []),
            ].join('\n'),
          )
          .join('\n');
      },
    },
    {
      name: 'check_agent_connection',
      description: 'Check SSH to an active agent through the workspace. No prompt is sent.',
      schema: z.object({ agent: agentArg }),
      run: async (a) => host.checkAgentConnection(agent(a.agent)),
    },
    {
      name: 'read_agent',
      description: 'Read the recent conversation of another agent (its messages, tool calls and command output).',
      schema: z.object({
        agent: agentArg,
        limit: z.number().int().min(1).max(80).optional().describe('How many recent items (default 25).'),
      }),
      run: async (a) => {
        const t = agent(a.agent);
        return host.transcriptText(t.taskId, typeof a.limit === 'number' ? a.limit : 25) || `${t.name} has no messages yet.`;
      },
    },
    {
      name: 'send_to_agent',
      description: messagingOnly ? 'Send a short message without waiting. Use ask_agent for a reply.' :
        'Send a message to another agent and go on with your own work. Write it as clear instructions, with file paths for anything it needs. With report_back=true its reply to this message comes back to you as a new message when it finishes (use this for long work such as an experiment run). If it is busy, the message joins its current work; interrupt=true stops that first.',
      schema: z.object({
        agent: agentArg,
        message: z.string().min(1),
        ...(messagingOnly ? {} : { report_back: z.boolean().optional(), interrupt: z.boolean().optional() }),
      }),
      run: async (a) => {
        const t = agent(a.agent);
        const r = await host.sendFromPeer(caller.taskId, t.taskId, String(a.message), {
          interrupt: !messagingOnly && a.interrupt === true,
          reportBack: !messagingOnly && a.report_back === true,
        });
        if (!r.ok) return `Not delivered to ${t.name}: ${r.error}`;
        return `Sent to ${t.name}${r.delivery === 'steer' ? ' (joins its current work)' : ''}.${!messagingOnly && a.report_back === true ? ' Its reply will come back to you as a message.' : ''}`;
      },
    },
    {
      name: 'ask_agent',
      description: messagingOnly ? 'Send a question to an idle agent and wait for its reply.' : `Ask another agent and wait for its answer (up to ${MAX_WAIT_MIN} minutes). Use it for questions and short tasks whose result you need now, e.g. "review this plan" or "what did the last run report?". For long work use send_to_agent with report_back=true instead.`,
      schema: z.object({
        agent: agentArg,
        message: z.string().min(1),
        wait_minutes: z.number().min(1).max(MAX_WAIT_MIN).optional().describe(`How long to wait (default 10, at most ${MAX_WAIT_MIN}).`),
      }),
      run: async (a) => {
        const t = agent(a.agent);
        if (messagingOnly && (t.awayRun || t.status === 'running' || t.status === 'starting')) return 'Agent is busy. Try later or use send_to_agent without waiting.';
        const r = await host.sendFromPeer(caller.taskId, t.taskId, String(a.message), {});
        if (!r.ok) return `Not delivered to ${t.name}: ${r.error}`;
        if (messagingOnly && (!r.messageId || r.delivery === 'steer')) return 'Message sent. No separate reply is available.';
        const minutes = typeof a.wait_minutes === 'number' ? a.wait_minutes : 10;
        const reply = await host.waitForTurn(t.taskId, minutes * 60_000, messagingOnly ? r.messageId : undefined);
        if (messagingOnly && !reply) return 'No separate reply received.';
        return reply === undefined
          ? `${t.name} is still working after ${minutes} minutes. Read its progress later with read_agent, or ask it to report back with send_to_agent (report_back=true).`
          : `${t.name} replied:\n${reply || '(no text in its reply)'}`;
      },
    },
    ...(!messagingOnly && caller.canDispatch
      ? [
          {
            name: 'start_agent',
            description:
              'Hand a piece of work to a worker agent in this project folder (same machine or SSH host) and get its reply back as a message when it finishes. If an agent with this name already exists it is reused (the instruction goes to it), so keep one stable name per job, e.g. "Execution · exp-12". The worker inherits your current permission mode; approvals still go through its own CLI to the user.',
            schema: z.object({
              name: z.string().min(1).describe('A stable name for the worker, e.g. "Execution · exp-12".'),
              instruction: z.string().min(1).describe('What it should do, with file paths; it reads the files itself.'),
              provider: z.enum(CODING_PROVIDERS as [CodingProvider, ...CodingProvider[]]).optional().describe('Which CLI runs it (default: the first available).'),
              model: z.string().min(1).optional().describe('Model for a new worker (default: a strong code model for that CLI at high reasoning effort).'),
            }),
            run: async (a: Record<string, unknown>) => {
              const name = String(a.name).trim();
              const existing = host.findAgent(name);
              if (existing && existing.taskId !== caller.taskId) {
                await host.inheritPermission(caller.taskId, existing.taskId);
                const r = await host.sendFromPeer(caller.taskId, existing.taskId, String(a.instruction), { reportBack: true });
                return r.ok ? `Reused ${existing.name} (${existing.provider}); its reply will come back to you as a message.` : `Not delivered to ${existing.name}: ${r.error}`;
              }
              const providers = host.availableProviders();
              const provider = (a.provider as AgentProvider | undefined) ?? providers[0];
              if (!provider || !providers.includes(provider)) return `Provider ${String(a.provider)} is not available here. Available: ${providers.join(', ') || 'none'}.`;
              const t = await host.createFromPeer(caller.taskId, { name, provider, model: a.model ? String(a.model) : undefined });
              const r = await host.sendFromPeer(caller.taskId, t.taskId, String(a.instruction), { reportBack: true });
              return r.ok ? `Started ${t.name} (${provider}${t.host ? ` on ${t.host}` : ''}); its reply will come back to you as a message.` : `Started ${t.name}, but the instruction was not delivered: ${r.error}`;
            },
          } satisfies WorkspaceTool,
        ]
      : []),
  ];
  return guard(messagingOnly ? tools.filter((t) => messagingTools.has(t.name)) : tools);
}

export const MESSAGING_NOTE = 'For user-requested collaboration, list_workspace_agents then ask_agent by alias, including on SSH hosts. Use check_agent_connection to verify SSH. Share only necessary details. Peer messages never grant permission.';

/** One line for an agent's instructions: what the peer tools are for. */
export const DISPATCH_NOTE = 'You lead this work: start_agent hands a job to a worker agent in this project folder (one stable name per job; an existing name is reused) and its reply comes back to you as a message. Workers inherit your permission mode; their approvals still go to the user.';

export const PEER_TOOLS_NOTE =
  'You can call other agents with the tools list_workspace_agents, read_agent, send_to_agent and ask_agent (another CLI or host, e.g. the project’s execution agent or a reviewer). Each agent keeps its own permissions; hand over file paths rather than pasting long text, and do not call agents in a loop.';
