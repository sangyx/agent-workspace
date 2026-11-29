import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectSection, sidebarProjects, type Team } from '../../src/shared/agent-order';
import { MockAdapter } from '../../src/main/providers/mock';
import { Workspace } from '../../src/main/workspace';

const opened: Workspace[] = [];
afterEach(async () => {
  for (const ws of opened.splice(0)) await ws.shutdown();
});

function open(dataDir: string): Workspace {
  const ws = new Workspace({ dataDir, adapters: { mock: new MockAdapter(join(dataDir, 'mock-sessions'), 5) } });
  opened.push(ws);
  return ws;
}

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'amw-test-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# test\n');
  return dir;
}

const team = (project: Team['project'], active = true): Team => ({ project, members: [], idle: [], archived: [], counts: { waiting: 0, running: 0, failed: 0 }, active });

describe('how Chat lists projects', () => {
  it('lists every project, quiet ones too, and moves only the archived ones to Archived', () => {
    const quiet = { projectId: 'q', name: 'quiet' };
    const shelved = { projectId: 's', name: 'shelved', chatArchived: true };
    const empty = { projectId: 'e', name: 'empty' };
    const { live, archived } = sidebarProjects([team(quiet, false), team(shelved)], [quiet, shelved, empty]);
    expect(live.map((t) => t.project.name)).toEqual(['quiet', 'empty']);
    expect(archived.map((t) => t.project.name)).toEqual(['shelved']);
  });

  it("puts a project under the user's section, else the host's category", () => {
    expect(projectSection({})).toBe('chat');
    expect(projectSection({ kind: 'research' })).toBe('research');
    expect(projectSection({ kind: 'research', section: 'chat' })).toBe('chat');
  });

  it('keeps archive and section choices across a restart, and clears a choice equal to the default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amw-test-data-'));
    const ws = open(dir);
    const p = await ws.addProject(folder(), 'shop');
    ws.setProjectDisplay(p.projectId, { archived: true, section: 'research' });
    await ws.shutdown();
    opened.splice(opened.indexOf(ws), 1);
    const again = open(dir);
    expect(again.snapshot().projects.find((x) => x.projectId === p.projectId)).toMatchObject({ chatArchived: true, section: 'research' });
    const back = again.setProjectDisplay(p.projectId, { archived: false, section: 'chat' });
    expect(back.chatArchived).toBeUndefined();
    expect(back.section).toBeUndefined();
    expect(again.setProjectDisplay(p.projectId, { section: 'research' }).section).toBe('research');
    expect(again.setProjectDisplay(p.projectId, { section: null }).section).toBeUndefined();
  });
});
