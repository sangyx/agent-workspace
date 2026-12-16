import type { Task, TranscriptItem } from '../shared/types';
import { estimatePinTokens } from './pins';

export interface ContextSection {
  key: string;
  group: 'rules' | 'project' | 'task';
  text: string;
  // Only stable, individually addressable records may be patched.
  records?: { id: string; [key: string]: unknown }[];
}

function render(section: ContextSection) {
  return section.text + (section.records ? '\n' + JSON.stringify(section.records) : '');
}

export function contextChange(next: ContextSection[], previous?: ContextSection[]) {
  const old = new Map(previous?.map((s) => [s.key, s]));
  const changes: string[] = [];
  for (const section of next) {
    const prior = old.get(section.key);
    old.delete(section.key);
    let body = render(section);
    if (prior && render(prior) === body) continue;
    if (section.group !== 'rules' && prior?.records && section.records && prior.text === section.text) {
      const before = new Map(prior.records.map((r) => [r.id, JSON.stringify(r)]));
      const replace = section.records.filter((r) => before.get(r.id) !== JSON.stringify(r));
      for (const r of section.records) before.delete(r.id);
      const patch = 'Update by id only ' + JSON.stringify({ replace, remove: [...before.keys()] });
      if (patch.length < body.length) body = patch;
    }
    changes.push('[' + section.key + '] ' + body);
  }
  for (const key of old.keys()) changes.push('[' + key + '] Removed. Disregard the previous section.');
  if (!changes.length) return '';
  const header = previous ? 'Workspace changes. Replace the named sections unless marked as updates by id.' :
    'Current workspace context. This replaces any previously supplied workspace context.';
  return [header, ...changes].join('\n\n');
}

// Only counts reach the renderer or durable store. Local text sizes do not measure the provider's window.
export function contextEstimate(sections: ContextSection[], added: string, items: TranscriptItem[]): NonNullable<Task['contextEstimate']> {
  const counts = { rules: 0, project: 0, task: 0, conversation: 0, tools: 0, added: estimatePinTokens(added) };
  for (const section of sections) counts[section.group] += estimatePinTokens(render(section));
  for (const item of items) {
    if (item.role === 'tool') {
      const output = item.tool?.content?.map((part) => part.type === 'text' ? part.text : part.type === 'terminal' ? part.output : JSON.stringify(part)).join('\n');
      counts.tools += estimatePinTokens(output || item.text);
    }
    if (item.role === 'user' || item.role === 'assistant') counts.conversation += estimatePinTokens(item.text);
  }
  return counts;
}
