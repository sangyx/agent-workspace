import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright-core';
import { expect, it } from 'vitest';

// The ChatGPT-style sidebar lists every project (no "Show more"); a right-click archives a project or
// moves it between "Research projects" and "Other projects", in Chat only.
it('lists every project, archives one and moves one between sections', async () => {
  const home = mkdtempSync(join(tmpdir(), 'amw-project-display-'));
  const old = new Date(Date.now() - 30 * 86400_000).toISOString();
  const projects = Array.from({ length: 9 }, (_, n) => ({ projectId: `p${n}`, rootPath: join(home, `p${n}`), name: `Project ${n}`, kind: n === 0 ? 'research' : 'chat', isGitRepo: false, createdAt: old }));
  projects.forEach((p) => mkdirSync(p.rootPath));
  // Quiet for a month: still listed, not folded away.
  const tasks = projects.map((p) => ({ taskId: `t-${p.projectId}`, alias: p.projectId, name: p.name, nameSource: 'user', projectId: p.projectId, title: p.name, provider: 'mock', status: 'done', summary: '', cwd: p.rootPath, createdAt: old, updatedAt: old }));
  writeFileSync(join(home, 'workspace.json'), JSON.stringify({ projects, tasks, sessions: [], settings: { mainAgent: 'off', language: 'en', onboarding: { dismissed: true }, chatAppearance: { interfaceStyle: 'chatgpt' } } }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: require('electron') as string, args: [resolve(__dirname, '../..')], env: { ...env, HOME: home, AMW_DATA_DIR: home, AMW_MAIN_AGENT: 'off', AMW_NO_OPENAI: '1', AMW_NO_AUTOLISTEN: '1' } });
  try {
    const page = await app.firstWindow(); await page.waitForSelector('.app');
    const listed = (kind: string) => page.locator(`[data-project-kind="${kind}"] [data-testid="team-head"] .team-name`).allInnerTexts();
    await expect.poll(async () => (await listed('chat')).length).toBe(8);
    expect(await listed('research')).toEqual(['Project 0']);
    expect(await page.getByRole('button', { name: 'Show more' }).count()).toBe(0);
    const head = (name: string) => page.locator(`.team[data-project="${name}"]`).getByTestId('team-head').first();
    const choose = async (name: string, item: string) => { await head(name).click({ button: 'right' }); await page.getByRole('menuitem', { name: item, exact: true }).click(); };
    // Section override, then back to the default.
    await choose('Project 3', 'Show under Research projects');
    await expect.poll(() => listed('research')).toContain('Project 3');
    await head('Project 3').click({ button: 'right' });
    expect(await page.getByRole('menuitem', { name: 'Show under Other projects', exact: true }).count()).toBe(1);
    await page.getByRole('menuitem', { name: 'Use default section', exact: true }).click();
    await expect.poll(() => listed('research')).toEqual(['Project 0']);
    await head('Project 0').click({ button: 'right' });
    expect(await page.getByRole('menuitem', { name: 'Use default section', exact: true }).count()).toBe(0);
    await page.keyboard.press('Escape');
    // Archive, find it under Archived, unarchive.
    await choose('Project 5', 'Archive project');
    await expect.poll(async () => (await listed('chat')).includes('Project 5')).toBe(false);
    await page.getByTestId('team-archive-head').click();
    await page.screenshot({ path: join(home, 'project-display.png') });
    await page.getByTestId('team-archive').locator('.team[data-project="Project 5"] [data-testid="team-head"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Unarchive project', exact: true }).click();
    await expect.poll(() => listed('chat')).toContain('Project 5');
    expect(await page.getByTestId('team-archive').count()).toBe(0);
    const snap = await page.evaluate(() => (window as any).amw.invoke('workspace:snapshot', {}));
    expect(snap.projects.find((p: any) => p.projectId === 'p5').chatArchived).toBeUndefined();
  } finally { await app.close(); }
}, 60_000);
