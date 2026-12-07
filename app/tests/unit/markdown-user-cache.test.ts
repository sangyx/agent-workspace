import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../../src/renderer/components/Markdown';
import { PreviewContext } from '../../src/renderer/components/filePaths';

// User text is cached like agent text; whether "@Ada" is an agent chip still follows the current names.
const render = (text: string, agents: string[]) =>
  renderToStaticMarkup(
    createElement(
      PreviewContext.Provider,
      { value: { agentNamed: (ref: string) => (agents.includes(ref) ? ref : undefined) } as never },
      createElement(Markdown, { text, mentions: true }),
    ),
  );

describe('user message rendering', () => {
  it('shows an agent chip only while the name is an agent, across repeated renders', () => {
    const text = 'Ask @Ada to check **this**.';
    const agent = render(text, ['Ada']);
    expect(agent).toContain('<strong>this</strong>');
    expect(agent).toMatch(/Ada/);
    const plain = render(text, []);
    expect(plain).not.toBe(agent);
    expect(render(text, ['Ada'])).toBe(agent);
    expect(render(text, [])).toBe(plain);
  });

  it('keeps file mentions whatever the agents are', () => {
    expect(render('see @src/a.ts', [])).toBe(render('see @src/a.ts', ['Ada']));
  });
});
