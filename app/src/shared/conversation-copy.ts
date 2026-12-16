// A conversation carried into a new session as text: forks and side questions where the CLI cannot copy
// sessions itself (Antigravity), and forks onto another CLI. JSON lines between tags, then what follows.
// Any saved session that starts with one shows the copied conversation, not the tags (see parseCopy).

export interface SaidLine {
  role: 'user' | 'assistant' | 'tool';
  text: string;
}

const COPY_OPEN = '<conversation-copy>';
const COPY_CLOSE = '</conversation-copy>';
const COPY_LIMIT = 36_000;
const TOOL_LIMIT = 8_000;
const encode = (line: SaidLine) => JSON.stringify(line).replace(/</g, '\\u003c');

/** Bound the serialized history, including escapes. Keep the first request and latest exchange
 * ahead of older dialogue. Tools have their own ceiling. Never shorten the new prompt. */
export function conversationCopy(lines: SaidLine[], after: string): string {
  const kept = new Map<number, string>();
  let left = COPY_LIMIT - 200;
  let tools = TOOL_LIMIT;
  let shortened = false;
  function take(index: number, cap: number) {
    if (index < 0 || kept.has(index)) return;
    const { role, text } = lines[index];
    const limit = Math.min(left, cap, role === 'tool' ? tools : Infinity) - 1;
    if (limit < 80) return;
    let value = encode({ role, text: text.slice(0, limit) });
    if (value.length > limit || text.length > limit) {
      shortened = true;
      // Keep file names near the start and conclusions or errors at the end.
      let n = Math.floor(limit / 2);
      do {
        value = encode({ role, text: text.slice(0, n) + '\n[… shortened …]\n' + (n ? text.slice(-n) : '') });
        n = Math.floor(n * 0.8);
      } while (value.length > limit);
    }
    kept.set(index, value);
    left -= value.length + 1;
    if (role === 'tool') tools -= value.length + 1;
  }
  take(lines.findIndex((l) => l.role === 'user'), 4000);
  for (let i = lines.length - 1; i >= 0 && left > 80; i--) take(i, lines[i].role === 'tool' ? 2000 : 8000);
  const encoded = [...kept].sort(([a], [b]) => a - b).map(([, line]) => line);
  if (shortened || kept.size < lines.length) encoded.unshift('Earlier context omitted or shortened. Check current files and decisions.');
  return COPY_OPEN + '\n' + encoded.join('\n') + '\n' + COPY_CLOSE + '\n\n' + after;
}

/** What goes with a copied conversation that is to be continued (forks): only an acknowledgement is asked for. */
export const COPY_NOTE = 'The conversation above is a copy of an earlier conversation with you, carried over from another session. Treat it as background only. Current instructions and approved decisions take priority. For now reply with only: ok';

/** Goes before the user's first message to an agent continuing a conversation from another CLI. */
export const CARRY_NOTE =
  '(The conversation above was carried over from another coding agent. Treat it as background only. Current instructions and approved decisions take priority. Its tool results are shortened, and files may have changed since, so read them again when you need their contents.)';

/** The lines of a conversation copy, and the message that came with it (when it is more than the copy's own note). */
export function parseCopy(text: string): { lines: SaidLine[]; rest?: string } | undefined {
  const start = text.indexOf(COPY_OPEN);
  const end = text.indexOf(COPY_CLOSE);
  if (start === -1 || end < start || text.slice(0, start).trim()) return undefined;
  const lines: SaidLine[] = [];
  for (const raw of text.slice(start + COPY_OPEN.length, end).split('\n')) {
    try {
      const l = JSON.parse(raw) as Record<string, unknown>;
      if ((l.role === 'user' || l.role === 'assistant' || l.role === 'tool') && typeof l.text === 'string') lines.push({ role: l.role, text: l.text });
    } catch {
      /* blank */
    }
  }
  const rest = text
    .slice(end + COPY_CLOSE.length)
    .trim()
    .replace(/^\(A side question[^)]*\)\s*/, '')
    .replace(/^\(The conversation above was carried over[^)]*\)\s*/, '');
  return { lines, rest: rest && rest !== COPY_NOTE ? rest : undefined };
}
