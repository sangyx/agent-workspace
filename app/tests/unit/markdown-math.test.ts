import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../../src/renderer/components/Markdown';
import { formulaMarkdown, revisionRequest } from '../../src/renderer/writing-comments';
import { normalizeMathMarkdown } from '../../src/renderer/math';

const render = (text: string, streaming = false) => renderToStaticMarkup(createElement(Markdown, { text, streaming }));
describe('math rendering', () => {
  it('renders dollar and backslash inline math, with fractions and subscripts', () => {
    const html = render(String.raw`Inline $x_i^2$ and \(\frac{a+b}{c}\) with **bold**.`);
    expect((html.match(/class="katex"/g) ?? [])).toHaveLength(2);
    expect(render(String.raw`\(\text{Price: \$5}\)`)).not.toContain('katex-display');
    expect(html).toContain('<math'); expect(html).toContain('mfrac'); expect(html).toContain('<strong>bold</strong>');
  });
  it('renders display equations, aligned rows, matrices and single-line double-dollar math', () => {
    const html = render(String.raw`\[
\begin{aligned}y &= x^2 \\ z &= \sum_{i=1}^{n} i\end{aligned}
\]

$$
A = \begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}
$$

$$E = mc^2$$`);
    expect((html.match(/class="katex-display"/g) ?? [])).toHaveLength(3);
    expect(html).not.toContain('katex-error');
  });
  it('renders a bare display environment written without dollar fences', () => {
    const html = render(String.raw`node $v$ then updates its embedding from its hyperedges:
\begin{align}
\text{\textit{Hyperedge transfer weight:}}\quad
\gamma_{ve}&=\frac{\exp\!\bigl(r_{ve}-\delta'\ln|e|\bigr)}{1+\sum_{e'\in\mathcal E(v)}\exp\!\bigl(r_{ve'}-\delta'\ln|e'|\bigr)},\notag\\
\text{\textit{Node embedding update:}}\quad
\mathbf h_v&\leftarrow\mathbf h_v+g_v\sum_{e\in\mathcal E(v)}\gamma_{ve}\left(\mathbf m_e-\mathbf h_v\right).
\label{eq:receiver_attention}
\end{align}
The rate $g_v$ is learned.`);
    expect((html.match(/class="katex-display"/g) ?? [])).toHaveLength(1);
    expect(html).not.toContain('katex-error');
    // KaTeX keeps the TeX source in a MathML annotation; outside it, none may remain as prose.
    expect(html.replace(/<annotation[\s\S]*?<\/annotation>/g, '')).not.toContain(String.raw`\begin{align}`);
    expect(html).toContain('The rate');
    // \label is dropped (KaTeX would print it in red) and no automatic (1) is added.
    const shown = html.replace(/<annotation[\s\S]*?<\/annotation>/g, '');
    expect(shown).not.toContain('label'); expect(shown).not.toContain('receiver'); expect(shown).not.toContain('class="tag"');
    expect(render(String.raw`\begin{equation}a=b\tag{7}\label{eq:a}\end{equation}`)).toContain('class="tag"');
    // Already fenced or inside code: left alone.
    const fenced = '$$\n\\begin{align}a&=b\\end{align}\n$$';
    expect(normalizeMathMarkdown(fenced)).toBe(fenced);
    expect(render('`\\begin{align}a&=b\\end{align}`')).not.toContain('katex');
    expect(render(String.raw`Still writing \begin{align} a &= b`, true)).not.toContain('class="katex"');
  });
  it('keeps code, literal brackets, escaped delimiters and currency readable', () => {
    const html = render(String.raw`Use \`$x$ and \(x\)\` literally. Pay \$5 and \$10, or $5 and $10.

\`\`\`tex
\[x^2\]
\`\`\`

[reference](https://example.com)`.replaceAll('\\`', '`'));
    expect(html).not.toContain('class="katex"'); expect(html).toContain('$5 and $10');
    expect(html).toContain('<code>$x$'); expect(html).toContain('language-tex'); expect(html).toContain('https://example.com');
  });
  it('renders completed math during streaming and survives unfinished or unsupported TeX', () => {
    expect(render(String.raw`\(x^2\)`, true)).toContain('class="katex"');
    expect(() => render(String.raw`$$
\frac{1}{
$$`, true)).not.toThrow();
    expect(render(String.raw`\(\unsupportedCommand{x}\)`)).toContain('unsupportedCommand');
    expect(render(String.raw`Still writing \(\frac{1}{`, true)).not.toContain('class="katex"');
  });
  it('does not enable raw HTML, untrusted math links, styles or remote images', () => {
    const html = render(String.raw`<script>alert(1)</script>

\(\href{javascript:alert(1)}{click}\) \(\includegraphics{https://example.com/track.png}\)`);
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('<script>'); expect(html).not.toContain('href="javascript:'); expect(html).not.toContain('<img');
  });
  it('keeps shell variables and dollar amounts in prose as text, but renders real inline math', () => {
    for (const text of ['Set $HOME and $PATH first', 'echo $FOO; echo $BAR', 'It costs $5 and $10 today']) {
      const html = render(text);
      expect(html).not.toContain('katex'); expect(html).toContain(text);
    }
    const math = render(String.raw`Square $x^2$, add $\alpha + \beta$, or write \( x^2 \).`);
    expect((math.match(/class="katex"/g) ?? [])).toHaveLength(3);
    expect(math).not.toContain('$');
  });
});
it('normalizes only prose while retaining quote/list indentation and dollar math contents', () => {
  expect(normalizeMathMarkdown(String.raw`> \[x_i^2\]`)).toBe('> $$\n> x_i^2\n> $$');
  expect(normalizeMathMarkdown(String.raw`- \[x_i^2\]`)).toBe('- $$\n  x_i^2\n  $$');
  const code = '`\\(literal\\)`\n\n    \\[literal\\]\n\n$\\text{\\(literal\\)}$';
  expect(normalizeMathMarkdown(code)).toBe(code);
  expect(normalizeMathMarkdown(String.raw`\\(literal\\)`)).toBe(String.raw`\\(literal\\)`);
});

it('renders quoted canvas formulas once, with subscripts inline and display equations on their own lines', () => {
  const quote = 'For ' + formulaMarkdown('c', false) + ', use ' + formulaMarkdown('G_c', false) + '.' +
    formulaMarkdown(String.raw`y = \frac{a}{b}`, true);
  const message = revisionRequest([{ quote, start: 0, end: 20, note: 'Define each term.' }]);
  expect(message).toContain(String.raw`> For \(c\), use \(G_c\).`);
  const html = render(message);
  expect(html.match(/class="katex"/g)).toHaveLength(3);
  expect(html.match(/class="katex-display"/g)).toHaveLength(1);
  expect(html).toContain('<msub>');
  expect(html).toContain('<mfrac>');
  expect(html).not.toContain('katex-error');
});
