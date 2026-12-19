export interface Passage {
  quote: string;
  hasMath?: boolean;
  start: number;
  end: number;
}

export interface WritingComment extends Passage {
  note: string;
}

// KaTeX renders the same formula as accessible MathML and as positioned glyphs.
// Keep the original DOM for highlights. Read the TeX annotation once in a copy.
function formulaAt(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest('.katex-display') ?? element?.closest('.katex');
}

export function formulaMarkdown(tex: string, display: boolean): string {
  const body = tex.trim();
  if (display) return '\n\n$$\n' + body + '\n$$\n\n';
  return '\\(' + body.replace(/\s*\n\s*/g, ' ') + '\\)';
}

export function mathSelection(range: Range): { range: Range; text: string } | undefined {
  const start = formulaAt(range.startContainer);
  const end = formulaAt(range.endContainer);
  if (!start && !end) {
    const ancestor = range.commonAncestorContainer;
    if (!(ancestor instanceof Element) || !ancestor.querySelector('.katex')) return;
  }
  const expanded = range.cloneRange();
  if (start) expanded.setStartBefore(start);
  if (end) expanded.setEndAfter(end);
  const copy = expanded.cloneContents();
  const formulas = copy.querySelectorAll('.katex');
  if (!formulas.length) return;
  for (const formula of formulas) {
    const tex = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (tex) formula.replaceWith(formulaMarkdown(tex, !!formula.closest('.katex-display')));
  }
  for (const el of copy.querySelectorAll('br, p, li, tr, h1, h2, h3, h4, h5, h6')) el.after('\n');
  return { range: expanded, text: (copy.textContent ?? '').replace(/\n{3,}/g, '\n\n') };
}

// Store offsets in rendered text, so identical phrases in different paragraphs stay distinct.
export function selectedPassage(root: Element | null, selection: Selection | null): Passage | undefined {
  if (!root || !selection?.rangeCount || selection.isCollapsed) return;
  const original = selection.getRangeAt(0);
  if (!root.contains(original.commonAncestorContainer)) return;
  const math = mathSelection(original);
  const range = math?.range ?? original;
  const quote = (math?.text ?? selection.toString()).trim();
  if (!quote) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return { quote, hasMath: !!math, start, end: start + range.toString().length };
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
