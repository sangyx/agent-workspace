export interface Passage {
  quote: string;
  start: number;
  end: number;
}

export interface WritingComment extends Passage {
  note: string;
}

// Store offsets in rendered text, so identical phrases in different paragraphs stay distinct.
export function selectedPassage(root: Element | null, selection: Selection | null): Passage | undefined {
  if (!root || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return;
  const quote = selection.toString().trim();
  if (!quote) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return { quote, start, end: start + range.toString().length };
}

export function passageRange(root: Element, passage: Passage): Range | undefined {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.textContent?.length ?? 0);
    if (passage.start >= offset && passage.start < next) range.setStart(node, passage.start - offset);
    if (passage.end <= next) {
      range.setEnd(node, passage.end - offset);
      return range;
    }
    offset = next;
  }
}

export function revisionRequest(comments: WritingComment[]): string {
  if (!comments.length || comments.some((c) => !c.note.trim())) return '';
  const blocks = [...comments].sort((a, b) => a.start - b.start).map(({ quote, note }, i) =>
    (i + 1) + '. Passage\n' + quote.split('\n').map((line) => '> ' + line).join('\n') + '\n\nComment\n' + note.trim(),
  );
  return ['Please revise the quoted passages according to my comments. Return the revised text in this chat. Leave files unchanged.', ...blocks].join('\n\n');
}
