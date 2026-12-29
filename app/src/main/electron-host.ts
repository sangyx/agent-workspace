import { ACP_AGENTS } from '../shared/acp-agents';
import { AcpAdapter } from './providers/acp';
import { AcpLogins } from './providers/acp-login';
import { LiveVoiceService } from './live-voice';
import { RemoteAccess, type RemoteAccessOptions } from './remote-access';
import { ThemeService } from './themes';
import { buildVibeSkinPrompt } from './vibe-skin';
import type { BuiltinThemeId, ThemePayload, ThemeShellId } from '../shared/themes';
import {presentTranscriptItem} from '../shared/presentation';
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  statSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ResearchDoc } from "../shared/research";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  systemPreferences,
  type WebContents,
} from "electron";
import {
  EVENT_APP_ACTION,
  EVENT_TRANSCRIPT,
  EVENT_THEME,
  EVENT_WORKSPACE,
  ipcSchemas,
  type AppActionEvent,
  type IpcInput,
  type IpcChannel,
} from "../shared/ipc";
import { openableKind } from "../shared/preview";
import { shouldSendSystemNotification } from "../shared/floating";
import type {
  AgentProvider,
  CodingProvider,
  ImageRef,
  NativeProvider,
  PermissionMode,
  ReasoningEffort,
  Settings,
  TranscriptItem,
} from "../shared/types";
import { KeyStore } from "./keystore";
import {
  checkOpenAiKey,
  envOpenAiKey,
  loadOpenAiKey,
  OpenAiClient,
} from "./openai";
import { ClaudeAdapter } from "./providers/claude";
import { CodexAdapter } from "./providers/codex";
import { MockAdapter } from "./providers/mock";
import { LocalStt } from "./stt/local";
import { askGeminiWeb } from "./gemini-web";
import { Workspace } from "./workspace";
import { documentToHtml } from "./documents";
import {
  bundleIcon,
  installedApps,
  launch,
  launchCommand,
} from "./open-in-app";
import {
  cancelHostLogin,
  cancelLogin,
  desktopApps,
  installOnHost,
  loginWithApiKey,
  logoutCli,
  sendHostLoginCode,
  startHostLogin,
  startLogin,
  waitLogin,
  type LoginMethod,
} from "./login";

// HTML previews load from amw-preview:// rather than iframe srcdoc: a srcdoc frame inherits
// the app's CSP (script-src 'self'), so "Allow scripts" could never work. This scheme serves
// only documents the preview just read, under a CSP of their own: nothing loads from the
// network or disk, inline scripts run only when the iframe's sandbox allows them, and the
// sandbox never grants same-origin, so a page cannot reach the app.
const PREVIEW_SCHEME = "amw-preview";
const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; script-src 'unsafe-inline'";
// Documents (Word, via textutil) get no scripts at all; PDFs open in Chromium's own viewer.
const DOCUMENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

// Images in messages load from amw-image://img/<id>: only stored images, by their content name.
const IMAGE_SCHEME = "amw-image";
const SKIN_SCHEME = "amw-skin";
protocol.registerSchemesAsPrivileged([
  { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: IMAGE_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: SKIN_SCHEME, privileges: { standard: true, secure: true } },
]);

export interface ElectronWorkspaceHostOptions {
  owner: BrowserWindow | (() => BrowserWindow);
  sender: () => WebContents | undefined;
  dataDir: string;
  appRoot: string;
  modelsDir: string;
  demo?: boolean;
  memorySync?: boolean;
  refresh?: boolean;
  /** Return false to skip a request that has become irrelevant before it runs. */
  beforeInvoke?: (
    channel: string,
    input: unknown,
    workspace: Workspace,
  ) => boolean | void | Promise<boolean | void>;
  afterInvoke?: (channel:string,input:unknown,result:unknown,workspace:Workspace)=>boolean|void|Promise<boolean|void>;
  workspaceOptions?: Partial<ConstructorParameters<typeof Workspace>[0]>;
  /** Updating the app from inside it: only the standalone app has one (an embedding host updates itself). */
  updater?: { check(): unknown; install(): unknown; readonly snapshot: import("../shared/types").UpdateState; start(delayMs: number): void };
  onTheme?: (payload: ThemePayload) => void;
  /** Remote access (beta, remote-access.ts): only hosts that opt in link this computer to the phone relay. */
  remoteAccess?: Omit<RemoteAccessOptions, "file" | "workspace" | "onStatus" | "log">;
}
export function createElectronWorkspaceHost(
  options: ElectronWorkspaceHostOptions,
) {
  const { dataDir, appRoot } = options;
  const demoMode = options.demo === true;
  mkdirSync(dataDir, { recursive: true });
  const previewDocs = new Map<
    string,
    { body: string | Uint8Array; type: string; csp?: string }
  >();
  const appIcons = new Map<string, string>();
  /** An app's icon as a data URL (Electron reads it from the bundle), cached. */
  async function appIcon(path: string): Promise<string | undefined> {
    if (appIcons.has(path)) return appIcons.get(path);
    try {
      // The bundle's own icon; Electron's file icon (often a blank document for an .app) only as a fallback.
      const own = await bundleIcon(
        path,
        join(app.getPath("userData"), "app-icons"),
      );
      const fallback = own
        ? undefined
        : await app.getFileIcon(path, { size: "normal" });
      const url =
        own ??
        (fallback && !fallback.isEmpty() ? fallback.toDataURL() : undefined);
      if (url) appIcons.set(path, url);
      return url;
    } catch {
      return undefined;
    }
  }

  const log = (...args: unknown[]) => {
    if (process.env.AMW_DEBUG) console.log("[amw]", ...args);
  };

  // OpenAI key: environment > saved in Settings (encrypted, read once the app is ready) > openai.key file.
  const keyStore = new KeyStore(dataDir);
  const key = loadOpenAiKey(appRoot);
  // On-device speech models are shared by the real and demo entries and kept inside the app folder.
  let notifyModels = () => {};
  const localStt = new LocalStt(options.modelsDir, () => notifyModels());
  const openai = key ? new OpenAiClient(key) : undefined;
  const acpAdapters: Record<string, AcpAdapter> = process.env.AMW_ACP_OFF === '1' ? {} : Object.fromEntries(ACP_AGENTS.map(spec => [spec.id, new AcpAdapter(spec)]));
  const acpOf = (provider: string): AcpAdapter => { const adapter = acpAdapters[provider]; if (!adapter) throw new Error(`${provider} is not a coding agent reached through ACP.`); return adapter; };
  const geminiScript = process.env.AMW_GEMINI_WEB_MCP;
  const workspace = new Workspace({
    geminiWeb: geminiScript ? (prompt, model) => askGeminiWeb(geminiScript, prompt, model) : undefined,
    dataDir,
    trashItem: (path) => shell.trashItem(path),
    adapters: {
      claude: new ClaudeAdapter(),
      codex: new CodexAdapter(),
      ...acpAdapters,
      mock: new MockAdapter(join(dataDir, "mock-sessions")),
    },
    openai,
    localStt,
    onMonitorAlert: (monitor, alert, reading) => {
      if (!Notification.isSupported()) return;
      const text: Record<typeof alert, [string, string]> = {
        done: ['finished', '已完成'],
        stalled: [`no change for ${monitor.stallMin} min`, `${monitor.stallMin} 分钟没有变化`],
        failing: ['keeps failing', '连续运行失败'],
        warn: ['warning', '警告'],
        error: ['error', '出错'],
      };
      const notification = new Notification({
        title: `${monitor.title} · ${text[alert][workspace.snapshot().settings.language === 'zh' ? 1 : 0]}`,
        body: reading.error ?? reading.view?.text?.split('\n').pop() ?? '',
        silent: alert === 'warn',
      });
      notification.on('click', () => win()?.show());
      notification.show();
    },
    // Desktop banners when a turn finishes or an agent needs the user (upstream v0.26.0).
    onFinishNotify: (info) => {
      const zh = workspace.snapshot().settings.language === 'zh';
      const suffix = info.failed ? (zh ? '出错停止' : 'stopped with an error') : info.kind === 'research' ? (zh ? '本轮已完成' : 'finished its turn') : zh ? '已完成' : 'finished';
      void showSystemNotification({
        title: `${info.title} · ${suffix}`,
        subtitle: info.subtitle,
        body: info.body.replace(/\s+/g, ' ').trim().slice(0, 200),
        onClick: () => bringMainToFront(info.kind === 'research' ? { action: 'focus-research', researchId: info.id } : { action: 'focus-task', taskId: info.id }),
      });
    },
    onAttentionNotify: (info) => {
      const zh = workspace.snapshot().settings.language === 'zh';
      const suffix =
        info.kind === 'approval'
          ? info.highRisk ? (zh ? '高风险待审批' : 'high-risk approval') : zh ? '等待审批' : 'needs approval'
          : info.kind === 'signin' ? (zh ? '需要登录' : 'sign-in needed')
          : info.kind === 'error' ? (zh ? '运行出错' : 'error')
          : zh ? '等待回复' : 'needs reply';
      void showSystemNotification({
        title: `${info.title} · ${suffix}`,
        subtitle: info.subtitle,
        body: (info.headline || info.body).replace(/\s+/g, ' ').trim().slice(0, 200),
        onClick: () => bringMainToFront({ action: 'focus-task', taskId: info.taskId }),
      });
    },
    ...options.workspaceOptions,
    log,
    demo: demoMode,
    hiddenSessionDirs: [join(appRoot, ".cache")],
    // Tests: the background model answers from a file (never a real CLI), e.g. a session map grouping.
    ...(process.env.AMW_BACKGROUND_ANSWER
      ? {
          backgroundModel: async () =>
            readFileSync(process.env.AMW_BACKGROUND_ANSWER!, "utf8"),
        }
      : {}),
  });
  notifyModels = () => workspace.notifyChanged();
  // Signing in to an ACP CLI; on success, recycle stale sessions and resume paused turns (upstream v0.25.9).
  const acpLogins = new AcpLogins((provider, host, ok) => {
    if (ok) void workspace.onAccountChanged(provider as CodingProvider, host).catch(() => {});
    else void (host ? workspace.checkHost(host, { quiet: true }) : workspace.refreshCapabilities({ localOnly: true })).catch(() => {});
  });
  const keySource = (): "env" | "file" | null =>
    envOpenAiKey() ? "env" : key ? "file" : null;
  if (key)
    workspace.setOpenAi(openai, { source: keySource(), last4: key.slice(-4) });

  /** Applies the best available key: environment, then the one saved in Settings, then the key file. */
  let keyRevision = 0;
  async function useBestKey(): Promise<void> {
    const revision = ++keyRevision;
    if (process.env.AMW_NO_OPENAI === "1") return;
    const env = envOpenAiKey();
    if (env) {
      workspace.setOpenAi(new OpenAiClient(env), { source: "env", last4: env.slice(-4) });
      return;
    }
    if (keyStore.hasSaved()) workspace.setOpenAi(undefined, { source: null, loading: true });
    try {
      const saved = await keyStore.load();
      if (revision !== keyRevision) return;
      const file = saved ? undefined : loadOpenAiKey(appRoot);
      const selected = saved || file;
      workspace.setOpenAi(selected ? new OpenAiClient(selected) : undefined,
        selected ? { source: saved ? "saved" : "file", last4: selected.slice(-4) } : { source: null });
    } catch (error) {
      if (revision === keyRevision) workspace.setOpenAi(undefined, { source: null, error: (error as Error).message });
    }
  }

  const win = () =>
    typeof options.owner === "function" ? options.owner() : options.owner;
  // Desktop notifications (upstream v0.26.0). Deimos has no floating window: its controls are no-ops.
  const activeNotifications = new Set<Notification>();
  let notificationBlocked = false;
  let notificationLastError: string | undefined;
  function bringMainToFront(action?: AppActionEvent): void {
    const w = win();
    if (!w || w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    w.show();
    if (process.platform === "darwin") app.focus({ steal: true });
    w.focus();
    if (action) options.sender()?.send(EVENT_APP_ACTION, action);
  }
  function showSystemNotification(opts: { title: string; subtitle?: string; body: string; silent?: boolean; force?: boolean; onClick?: () => void }): Promise<{ ok: boolean; blocked?: boolean; error?: string }> {
    if (!Notification.isSupported()) return Promise.resolve({ ok: false, error: "Notifications are not supported on this system." });
    if (!opts.force && !shouldSendSystemNotification(workspace.snapshot().settings, !!win()?.isFocused())) return Promise.resolve({ ok: false });
    return new Promise((resolve) => {
      let settled = false;
      const done = (res: { ok: boolean; blocked?: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const body = opts.body.replace(/\s+/g, " ").trim();
      const n = new Notification({ title: opts.title, body: opts.subtitle ? (body ? `${opts.subtitle} — ${body}` : opts.subtitle) : body, silent: !!opts.silent });
      // Kept referenced until dismissed or clicked, so its click handler is not collected.
      activeNotifications.add(n);
      const release = () => activeNotifications.delete(n);
      n.once("show", () => {
        notificationBlocked = false;
        notificationLastError = undefined;
        done({ ok: true });
      });
      n.once("close", release);
      n.once("failed", (_e, error) => {
        release();
        notificationBlocked = true;
        notificationLastError = error || "Notification blocked by system settings.";
        done({ ok: false, blocked: true, error: notificationLastError });
      });
      n.once("click", () => {
        release();
        opts.onClick?.();
      });
      const timer = setTimeout(() => done({ ok: !notificationBlocked, blocked: notificationBlocked, error: notificationLastError }), 1200);
      timer.unref?.();
      n.show();
    });
  }
  const themeService = new ThemeService(
    dataDir,
    () => workspace.snapshot().settings.appearance,
    (appearance) => workspace.updateSettings({ appearance }),
    (payload) => {
      options.onTheme?.(payload);
      options.sender()?.send(EVENT_THEME, payload);
    },
  );
  const stallLog = join(dataDir, 'logs', 'stalls.jsonl');
  const noteStall = (entry: Record<string, unknown>) => {
    try {
      mkdirSync(join(dataDir, 'logs'), { recursive: true });
      if (existsSync(stallLog) && statSync(stallLog).size > 1_000_000)
        writeFileSync(stallLog, readFileSync(stallLog, 'utf8').slice(-500_000).replace(/^[^\n]*\n/, ''));
      appendFileSync(stallLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
    } catch { /* The workspace can keep running without diagnostics. */ }
  };

  function ensureDemoRepo(): string {
    const dir = join(dataDir, "demo-repo");
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "README.md"),
        "# demo-shop\n\nA tiny demo repository for Agent Workspace.\n",
      );
      writeFileSync(
        join(dir, "src", "orders.ts"),
        "export function listOrders() {\n  return [];\n}\n",
      );
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync(
        "git",
        [
          "-c",
          "user.email=demo@local",
          "-c",
          "user.name=demo",
          "commit",
          "-qm",
          "init",
        ],
        { cwd: dir },
      );
    }
    return dir;
  }

  function servePreviews(): void {
    protocol.handle(SKIN_SCHEME, (request) => {
      const match = new URL(request.url).pathname.match(/^\/([^/]+)\/(\d+)\.js$/);
      const active = themeService.current();
      if (!match || !active.customCss?.enabled || !active.packId || !active.script ||
          decodeURIComponent(match[1]) !== active.packId) return new Response('Forbidden', { status: 403 });
      const body = `window.__amwRegisterSkin && window.__amwRegisterSkin(${JSON.stringify(active.packId)}, ${Number(match[2])}, function(React, require, exports, module) {\n'use strict';\n${active.script}\n});`;
      return new Response(body, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
    });
    protocol.handle(PREVIEW_SCHEME, (req) => {
      const doc = previewDocs.get(new URL(req.url).pathname.slice(1));
      if (doc === undefined)
        return new Response("Preview expired. Refresh it.", { status: 404 });
      return new Response(doc.body as BodyInit, {
        headers: {
          "content-type": doc.type,
          ...(doc.csp ? { "content-security-policy": doc.csp } : {}),
        },
      });
    });
    protocol.handle(IMAGE_SCHEME, (req) => {
      const id = new URL(req.url).pathname.slice(1);
      const ref = workspace.attachments.has(id)
        ? workspace.attachments.read(id)
        : undefined;
      if (!ref) return new Response("Image not found.", { status: 404 });
      const type = id.endsWith(".png")
        ? "image/png"
        : id.endsWith(".gif")
          ? "image/gif"
          : id.endsWith(".webp")
            ? "image/webp"
            : "image/jpeg";
      return new Response(new Uint8Array(ref), {
        headers: {
          "content-type": type,
          "cache-control": "max-age=31536000, immutable",
        },
      });
    });
  }

  /** Keeps the latest few documents (one per refresh); older frames show "expired". `key`: the same document keeps its address. */
  function addPreviewDoc(
    body: string | Uint8Array,
    type = "text/html; charset=utf-8",
    csp: string | undefined = PREVIEW_CSP,
    key: string = randomUUID(),
  ): string {
    previewDocs.delete(key);
    previewDocs.set(key, { body, type, csp });
    for (const k of previewDocs.keys())
      if (previewDocs.size > 40) previewDocs.delete(k);
    return `${PREVIEW_SCHEME}://doc/${key}`;
  }

  type Handler = (input: never) => unknown;
  const liveVoice = new LiveVoiceService(workspace);
  let remote: RemoteAccess | null = null;
  const remoteOn = () => {
    if (!remote) throw new Error("Remote access is not available here.");
    return remote;
  };
  const handlers: { [C in IpcChannel]: Handler } = {
    'diag:stall': (i: Record<string, unknown>) => noteStall({ where: 'window', ...i }),
    'project:archive': (i: { projectId: string; on: boolean }) => workspace.archiveProject(i.projectId, i.on),
    'task:cancelSteer': (i: { taskId: string; itemId: string }) => workspace.cancelSteer(i.taskId, i.itemId),
    'task:flushSteer': (i: { taskId: string; itemId: string }) => workspace.flushSteer(i.taskId, i.itemId),
    'task:setEffort': (i: { taskId: string; effort: string | null }) => workspace.setEffort(i.taskId, i.effort ?? undefined),
    'pin:add': (i: { taskId: string; body: string; title?: string; sourceItemId?: string }) => workspace.addPin(i.taskId, i.body, i.title, i.sourceItemId),
    'pin:update': (i: { taskId: string; pinId: string; title?: string; body?: string }) => workspace.updatePin(i.taskId, i.pinId, { title: i.title, body: i.body }),
    'pin:remove': (i: { taskId: string; pinId: string }) => workspace.removePin(i.taskId, i.pinId),
    'files:upload': (i: { taskId: string; name: string; path?: string; bytes?: Uint8Array }) => workspace.uploadFile(i.taskId, i),
    'files:removeUpload': (i: { taskId: string; path: string }) => workspace.removeUpload(i.taskId, i.path),
    'files:existing': (i: { taskId: string; dir: string; names: string[] }) => workspace.existingNames(i.taskId, i.dir, i.names),
    'files:uploadTo': (i: { taskId: string; dir: string; name: string; path?: string; bytes?: Uint8Array; replace: boolean }) => workspace.uploadToFolder(i.taskId, i.dir, i, i.replace),
    /** A file or folder of an agent on a host, saved where the user picks (a folder as .zip); false when they cancel. */
    'files:download': async (i: { taskId: string; path: string; dir: boolean }) => {
      const name = i.path.replace(/\/+$/, '').split('/').pop() || 'download';
      const r = await dialog.showSaveDialog(win(), { defaultPath: join(app.getPath('downloads'), i.dir ? `${name}.zip` : name) });
      if (r.canceled || !r.filePath) return false;
      await workspace.downloadFromHost(i.taskId, i.path, i.dir, r.filePath);
      shell.showItemInFolder(r.filePath);
      return true;
    },
    'files:move': (i: { taskId: string; from: string; toDir: string; name: string; onConflict: 'fail' | 'replace' | 'keep' }) => workspace.moveEntry(i.taskId, i.from, i.toDir, i.name, i.onConflict),
    'files:mkdir': (i: { taskId: string; dir: string; name: string }) => workspace.makeFolder(i.taskId, i.dir, i.name),
    'files:delete': (i: { taskId: string; path: string }) => workspace.deleteEntry(i.taskId, i.path),
    'files:restore': (i: { taskId: string; trashed: string; path: string }) => workspace.restoreEntry(i.taskId, i.trashed, i.path),
    /** A file or folder of an agent on this computer, shown in Finder. */
    'files:reveal': (i: { taskId: string; path: string }) => shell.showItemInFolder(workspace.previewLocalPath(i.taskId, i.path)),
    'git:changes': (i: { taskId: string }) => workspace.gitChanges(i.taskId),
    'monitor:create': (i: Parameters<Workspace['monitorCreate']>[0]) => workspace.monitorCreate({ ...i, by: 'user' }),
    'monitor:delete': (i: { id: string }) => workspace.monitorDelete(i.id),
    'monitor:ask': (i: { taskId: string; text: string }) => workspace.monitorAsk(i),
    'monitor:reorder': (i: { ids: string[] }) => workspace.monitorReorder(i.ids),
    'monitor:run': (i: { id: string }) => workspace.monitorRunNow(i.id),
    'monitor:try': (i: { command: string; host?: string; cwd?: string; taskId?: string }) => workspace.monitorTry(i),
    'files:list': (i: { taskId: string; dir?: string }) => workspace.listDir(i.taskId, i.dir),
    'git:diff': (i: { taskId: string; path: string }) => workspace.gitDiff(i.taskId, i.path),
    'monitor:update': (i: { id: string; patch: Record<string, unknown> }) => {
        // null clears a field (host, folder).
        const patch = Object.fromEntries(Object.entries(i.patch).map(([k, v]) => [k, v === null ? undefined : v]));
        return workspace.monitorUpdate(i.id, patch as Parameters<Workspace['monitorUpdate']>[1], 'user');
      },
    'theme:get': () => themeService.current(),
      'theme:set': (i: { theme: BuiltinThemeId }) => themeService.setTheme(i.theme),
      'theme:setShell': (i: { shell: ThemeShellId }) => themeService.setShell(i.shell),
      'theme:import': (i: { name: string; css: string }) => themeService.importCustom(i.name, i.css),
      'theme:selectCustom': (i: { file: string }) => themeService.selectCustom(i.file),
      'theme:trustPack': (i: { packId: string; trusted: boolean; activate?: boolean }) => themeService.trustPack(i.packId, i.trusted, i.activate),
      'theme:createStarter': () => themeService.createStarter(),
      'theme:createStarterPack': (i: { packId?: string }) => themeService.createStarterPack(i?.packId),
      'theme:vibeStart': async (i: {
        provider: AgentProvider;
        prompt: string;
        name?: string;
        kind: 'css' | 'pack';
        existingFile?: string;
        images?: ImageRef[];
      }) => {
        const lang = workspace.snapshot().settings.language ?? 'en';
        const scaffold = themeService.scaffoldVibeSkin({
          name: i.name,
          kind: i.kind,
          existingFile: i.existingFile,
        });
        const project = await workspace.addProject(scaffold.dir, lang === 'zh' ? '皮肤工坊' : 'Skin Studio');
        const instruction = buildVibeSkinPrompt({
          kind: scaffold.kind,
          label: scaffold.label,
          file: scaffold.file,
          targetPaths: scaffold.targetPaths,
          themesDir: scaffold.dir,
          userPrompt: i.prompt,
          editing: scaffold.editing,
          hasImages: !!i.images?.length,
          language: lang,
        });
        const task = await workspace.createTask({
          projectId: project.projectId,
          provider: i.provider,
          name: `✦ ${scaffold.label}`,
          title: lang === 'zh' ? `Vibe 皮肤：${scaffold.label}` : `Vibe Skin: ${scaffold.label}`,
          isolate: false,
          permissionMode: 'edits',
          instruction,
          images: i.images,
        });
        return { task, theme: scaffold.payload };
      },
      'theme:setCustomEnabled': (i: { enabled: boolean }) => themeService.setCustomEnabled(i.enabled),
      'theme:removeCustom': (i: { file?: string }) => themeService.removeCustom(i?.file),
      'theme:openFile': async (i: { file?: string; target?: 'auto' | 'css' | 'script' }) => {
        const file = themeService.customFilePath(i?.file, i?.target ?? 'auto');
        if (!existsSync(file)) throw new Error('No custom CSS file yet.');
        const problem = await shell.openPath(file);
        if (problem) throw new Error(problem);
      },
      'theme:openDir': async () => {
        const dir = themeService.ensureThemesDir();
        const problem = await shell.openPath(dir);
        if (problem) throw new Error(problem);
      },
      'theme:reset': () => themeService.reset(),
    // The floating status window is the standalone app's; Deimos shows the workspace in its own window.
    "floating:toggle": () => ({ open: false }),
    "floating:state": () => ({ open: false }),
    "floating:resize": () => undefined,
    "floating:widthDrag": () => null,
    "floating:moveDrag": () => undefined,
    "floating:hover": () => undefined,
    "floating:focusMain": (i: { taskId?: string; researchId?: string; approvals?: boolean }) =>
      bringMainToFront(i.taskId ? { action: "focus-task", taskId: i.taskId } : i.researchId ? { action: "focus-research", researchId: i.researchId, ...(i.approvals ? { approvals: true } : {}) } : undefined),
    "notifications:test": (i: { silent?: boolean }) => {
      const zh = workspace.snapshot().settings.language === "zh";
      if (!workspace.snapshot().settings.notifications?.permissionPrompted) workspace.updateSettings({ notifications: { permissionPrompted: true } });
      return showSystemNotification({
        title: zh ? "Deimos · 测试通知" : "Deimos · Test notification",
        body: zh ? "系统通知横幅工作正常，点击横幅可切回主窗口。" : "System notification banners are working. Click a banner to jump back to the workspace.",
        silent: !!i.silent,
        force: true,
        onClick: () => bringMainToFront(),
      });
    },
    "notifications:openSystemSettings": async () => {
      try {
        if (process.platform === "darwin") await shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
        else if (process.platform === "win32") await shell.openExternal("ms-settings:notifications");
        else return { ok: false };
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    "notifications:status": () => ({ supported: Notification.isSupported(), blocked: notificationBlocked, error: notificationLastError }),
    "workspace:snapshot": () => workspace.snapshot(),
    "briefing:dismiss": () => workspace.dismissBriefing(),
    "transcript:get": (i: { taskId: string }) => workspace.transcript(i.taskId),
    "project:pickDirectory": async () => {
      const r = await dialog.showOpenDialog(win(), {
        properties: ["openDirectory", "createDirectory"],
      });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    "project:rename": (i: { projectId: string; name: string }) =>
      workspace.renameProject(i.projectId, i.name),
    "project:display": (i: { projectId: string; archived?: boolean; section?: "research" | "chat" | null }) =>
      workspace.setProjectDisplay(i.projectId, i),
    "project:models": (i: Parameters<Workspace["listProjectModels"]>[0]) =>
      workspace.listProjectModels(i),
    "project:add": (i: { rootPath: string; name?: string; host?: string; create?: boolean }) =>
      workspace.addProject(i.rootPath, i.name, i.host, i.create ? { create: true } : undefined),
    "research:get": (i: { researchId: string }) => workspace.researchLoad(i.researchId),
    "research:refresh": (i: { projectId: string }) => workspace.researchRefresh(i.projectId),
    "research:save": (i: { researchId: string; doc: ResearchDoc }) => workspace.researchSave(i.researchId, i.doc),
    "research:notes": (i: { researchId: string }) => workspace.researchLoadNotes(i.researchId),
    "research:approvals": (i: { researchId: string }) => workspace.researchLoadApprovals(i.researchId),
    "research:cleanupCandidates": (i: { researchId: string }) => workspace.researchCleanupCandidates(i.researchId),
    "research:retire": (i: { researchId: string; nodeIds: string[]; forceWorktree?: boolean; archiveNodes?: boolean; deleteNodes?: boolean }) =>
      workspace.researchRetire(i.researchId, { nodeIds: i.nodeIds, forceWorktree: i.forceWorktree, archiveNodes: i.archiveNodes, deleteNodes: i.deleteNodes }),
    "research:message": (i: { researchId: string; nodeIds: string[]; text: string; images?: ImageRef[] }) =>
      workspace.researchMessage(i.researchId, i.nodeIds, i.text, i.images),
    "research:dissolve": (i: { researchId: string }) => workspace.researchDissolve(i.researchId),
    "research:moveAgents": (i: { researchId: string }) => workspace.researchMoveAgents(i.researchId),
    "research:folders": (i: { projectId: string }) => workspace.researchFolders(i.projectId),
    "research:import": (i: { projectId: string; dir?: string }) => workspace.researchImport(i.projectId, i.dir),
    "research:setProvider": (i: { researchId: string; nodeId?: string; provider: AgentProvider | null }) =>
      workspace.researchSetProvider(i.researchId, i.nodeId, i.provider),
    "research:switchAgent": (i: { researchId: string; taskId: string; provider: AgentProvider }) =>
      workspace.researchSwitchAgent(i.researchId, i.taskId, i.provider).then((t) => ({ taskId: t.taskId, alias: t.alias })),
    "research:fromTasks": (i: { projectId: string; taskIds: string[]; title?: string; dir?: string }) =>
      workspace.researchFromTasks(i.projectId, i.taskIds, i.title, i.dir),
    "research:addTasks": (i: { researchId: string; taskIds: string[] }) => workspace.researchAddTasks(i.researchId, i.taskIds),
    // A research view's HTML block: served like a preview (its own CSP; the iframe's sandbox has no same-origin), by its content.
    "research:html": (i: { html: string }) =>
      addPreviewDoc(i.html, undefined, undefined, `v-${createHash("sha256").update(i.html).digest("hex").slice(0, 32)}`),
    "research:view": (i: { researchId: string; key: string; text: string }) => workspace.researchSetView(i.researchId, i.key, i.text),
    "update:check": () => options.updater?.check(),
    "remote:status": () => remote?.status() ?? null,
    "remote:register": (i: { invite: string }) => remoteOn().register(i.invite),
    "remote:setEnabled": (i: { on: boolean }) => remoteOn().setEnabled(i.on),
    "remote:pair": () => remoteOn().pair(),
    "remote:revoke": (i: { phoneId: string }) => remoteOn().revoke(i.phoneId),
    "remote:forget": () => remoteOn().forget(),
    "update:install": () => options.updater?.install(),
    "attention:openLink": async (i: { attentionId: string }) => {
      const url = workspace.signInUrl(i.attentionId);
      // Tests record the link instead of opening a browser.
      if (process.env.AMW_OPEN_LINKS_LOG) appendFileSync(process.env.AMW_OPEN_LINKS_LOG, `${url}\n`);
      else await shell.openExternal(url);
    },
    "research:create": (i: { projectId: string; dir?: string; title: string; goal: string; sample: boolean }) =>
      workspace.researchCreate(i.projectId, i.title, i.goal, i.sample, i.dir),
    "ssh:hosts": () => workspace.sshHosts(),
    "ssh:setEnabled": (i: { host: string; enabled: boolean }) =>
      workspace.setHostEnabled(i.host, i.enabled),
    "ssh:check": (i: { host: string; quiet?: boolean }) =>
      workspace.checkHost(i.host, { quiet: i.quiet }),
    // Installing and signing in on a host, when the user asks (they see the command first).
    "ssh:install": async (i: {
      host: string;
      provider: "claude" | "codex";
    }) => {
      const r = await installOnHost(i.host, i.provider);
      await workspace.checkHost(i.host, { quiet: true });
      return r;
    },
    "ssh:login": (i: { host: string; provider: "claude" | "codex" }) =>
      startHostLogin(i.host, i.provider, (ok) => {
        if (ok) void workspace.onAccountChanged(i.provider, i.host).catch(() => {});
        else void workspace.checkHost(i.host, { quiet: true }).catch(() => {});
      }),
    "ssh:loginCode": (i: {
      host: string;
      provider: "claude" | "codex";
      code: string;
    }) => sendHostLoginCode(i.host, i.provider, i.code),
    "ssh:loginCancel": (i: { host: string; provider: "claude" | "codex" }) =>
      cancelHostLogin(i.host, i.provider),
    "ssh:connect": (i: { host: string }) => workspace.connectHost(i.host),
    'acp:login': (i: { provider: string; host?: string; mode?: 'code' }) => { if (i.host) workspace.requireHost(i.host); return acpLogins.start(acpOf(i.provider), i.host, i.mode); },
    'acp:loginCode': (i: { provider: string; host?: string; code: string }) => acpLogins.sendCode(acpOf(i.provider), i.host, i.code),
    'acp:loginWait': (i: { provider: string; host?: string }) => acpLogins.wait(acpOf(i.provider), i.host),
    'acp:loginCancel': (i: { provider: string; host?: string }) => acpLogins.cancel(acpOf(i.provider), i.host),
    'task:remoteControlRevoke': (i: { taskId: string; clientId: string }) => workspace.revokeRemoteDevice(i.taskId, i.clientId),
    "ssh:terminal": (i: { host: string }) => workspace.openHostTerminal(i.host),
    "task:create": (i: Parameters<Workspace["createTask"]>[0]) =>
      workspace.createTask(i),
    "task:send": (i: {
      taskId: string;
      text: string;
      via: "text" | "card";
      interrupt?: boolean;
      images?: ImageRef[];
      about?: string;
    }) =>
      workspace.send(i.taskId, i.text, i.via, {
        interrupt: i.interrupt,
        images: i.images,
        openRequest: i.about,
      }),
    "attachment:save": (i: { bytes: Uint8Array; name?: string }) =>
      workspace.attachments.save(i.bytes, i.name),
    "task:interrupt": (i: { taskId: string }) => workspace.interrupt(i.taskId),
    "task:models": (i: { taskId: string; fresh?: boolean }) => workspace.listModels(i.taskId, i.fresh),
    "task:setModel": (i: { taskId: string; model: string | null }) =>
      workspace.setModel(i.taskId, i.model ?? undefined),
    "task:setReasoningEffort": (i: {
      taskId: string;
      effort: ReasoningEffort | null;
    }) => workspace.setReasoningEffort(i.taskId, i.effort),
    "task:shell": (i: { taskId: string; command: string }) =>
      workspace.runShell(i.taskId, i.command),
    "memory:linkPreview": (i: { host: string }) =>
      workspace.linkPreview(i.host),
    "memory:link": (i: { host: string }) => workspace.linkMachine(i.host),
    "memory:unlink": (i: { host: string }) => workspace.unlinkMachine(i.host),
    "memory:resolveShare": (i: {
      host: string;
      kind: "claude-md" | "claude-user" | "codex-md" | "opencode-md" | "gemini-md";
      how: "resume" | "adopt";
    }) => workspace.resolveShare(i.host, i.kind, i.how),
    "memory:resolveConflict": (i: { id: string; take: "source" | "mine" }) =>
      workspace.resolveConflict(i.id, i.take),
    "memory:restoreNote": (i: { id: string }) => workspace.restoreNote(i.id),
    "memory:backups": (i: { host?: string }) => workspace.memoryBackups(i.host),
    "memory:backupContent": (i: { id: string }) =>
      workspace.memoryBackupContent(i.id),
    "memory:restoreBackup": (i: { id: string }) =>
      workspace.restoreMemoryBackup(i.id),
    "skills:list": () => workspace.skills.list(),
    "skills:scan": () => workspace.scanSkills(),
    "skills:import": (i: { key: string }) => workspace.importSkill(i.key),
    "skills:setEnabled": (i: { name: string; enabled: boolean }) =>
      workspace.setSkillEnabled(i.name, i.enabled),
    "skills:remove": (i: { name: string }) => workspace.removeSkill(i.name),
    "task:forkPoints": (i: { taskId: string }) =>
      workspace.forkPoints(i.taskId),
    "task:fork": (i: {
      taskId: string;
      upToMessageId?: string;
      isolate: boolean;
      instruction?: string;
      provider?: import('../shared/types').AgentProvider;
    }) => workspace.forkTask(i.taskId, i),
    "task:retry": (i: { taskId: string }) => workspace.retry(i.taskId),
    "task:resume": (i: { taskId: string }) => workspace.resume(i.taskId),
    "task:warm": (i: { taskId: string }) => workspace.warm(i.taskId),
    "task:sync": (i: { taskId: string }) => workspace.sync(i.taskId),
    "task:setAside": (i: { taskId: string; on: boolean }) =>
      workspace.setAside(i.taskId, i.on),
    "task:remoteControl": (i: { taskId: string; on: boolean }) =>
      workspace.setRemoteControl(i.taskId, i.on),
    "task:stop": (i: { taskId: string }) => workspace.stop(i.taskId),
    "task:rename": (i: { taskId: string; name: string }) =>
      workspace.rename(i.taskId, i.name),
    "task:renameAgent": (i: { taskId: string; alias: string }) =>
      workspace.renameAgent(i.taskId, i.alias),
    "task:viewed": (i: { taskId: string }) => workspace.markViewed(i.taskId),
    "task:setPermissionMode": (i: { taskId: string; mode: PermissionMode }) =>
      workspace.setPermissionMode(i.taskId, i.mode),
    "task:remove": (i: { taskId: string; purge?: boolean }) => workspace.remove(i.taskId, { purge: i.purge }),
    "task:removeInfo": (i: { taskId: string }) => workspace.removeInfo(i.taskId),
    "task:deleteConversation": (i: { taskId: string }) => workspace.deleteConversation(i.taskId),
    "task:archive": (i: { taskId: string; on: boolean }) => workspace.archiveConversation(i.taskId, i.on),
    "sessions:discover": (i: { projectId: string; provider: NativeProvider }) =>
      workspace.discoverSessions(i.projectId, i.provider),
    "sessions:discoverAll": () => workspace.discoverAllSessions(),
    // Side questions ("btw"): never part of the agent's conversation.
    // The session map: an agent's turns grouped into tasks by a model (null: group by structure).
    "session:map": (i: { taskId: string }) =>
      workspace.sessionMapGrouping(i.taskId),
    "btw:list": (i: { taskId: string }) => workspace.btwList(i.taskId),
    "btw:ask": (i: { taskId: string; question: string }) =>
      workspace.askBtw(i.taskId, i.question),
    "btw:clear": (i: { taskId: string }) => workspace.clearBtw(i.taskId),
    // Typing a folder path in the project chooser: its subfolders, here or on a machine.
    "files:search": (i: { taskId: string; query: string }) =>
      workspace.searchFiles(i.taskId, i.query),
    "files:agent": (i: { taskId: string; otherTaskId: string }) =>
      workspace.agentReference(i.taskId, i.otherTaskId),
    "files:dropped": (i: { taskId: string; paths: string[] }) =>
      workspace.droppedFiles(i.taskId, i.paths),
    "fs:listDirs": (i: { dir: string; host?: string }) =>
      workspace.listDirs(i.dir, i.host),
    "sessions:discoverHost": (i: { host: string }) =>
      workspace.discoverHostSessions(i.host),
    "task:importSession": (i: Parameters<Workspace["importSession"]>[0]) =>
      workspace.importSession(i),
    "attention:respond": (i: {
      attentionId: string;
      decision?: string;
      answers?: Record<string, string>;
    }) => workspace.respondAttention(i.attentionId, i.decision, i.answers),
    "attention:geminiWeb": (i: IpcInput<"attention:geminiWeb">) => workspace.reviewGeminiWeb(i),
    "attention:dismiss": (i: { attentionId: string }) =>
      workspace.dismissAttention(i.attentionId),
    "voice:liveStart": (i: { id: string; taskId: string; sdp: string }) => liveVoice.start(i.id, i.taskId, i.sdp),
    "voice:liveEnd": (i: { id: string }) => liveVoice.end(i.id),
    "voice:liveTurn": (i: { id: string; taskId: string; delegationId: string; utterance: string }) => liveVoice.turn(i.id, i.taskId, i.delegationId, i.utterance),
    "voice:ensureMic": async () => {
      if (process.platform !== "darwin") return true;
      if (systemPreferences.getMediaAccessStatus("microphone") === "granted")
        return true;
      return systemPreferences.askForMediaAccess("microphone");
    },
    "voice:transcribe": async (i: { audio: Uint8Array; mimeType: string; taskId?: string }) => ({
      text: await workspace.transcribe(i.audio, i.mimeType, i.taskId),
    }),
    "stt:download": (i: { id: string }) => void localStt.download(i.id),
    "stt:cancel": (i: { id: string }) => localStt.cancel(i.id),
    "stt:delete": (i: { id: string }) => localStt.remove(i.id),
    "route:decide": (i: {
      utterance: string;
      focusedTaskId: string | null;
      namedOnly?: boolean;
    }) => workspace.decideRoute(i.utterance, i.focusedTaskId, i.namedOnly),
    "route:dispatch": (i: {
      utterance: string;
      focusedTaskId: string | null;
      target: Parameters<Workspace["dispatch"]>[1];
      interrupt?: boolean;
      typed?: boolean;
    }) =>
      workspace.dispatch(i.utterance, i.target, i.focusedTaskId, {
        interrupt: i.interrupt,
        typed: i.typed,
      }),
    "file:preview": async (i: {
      taskId: string;
      path: string;
      allowOutside?: boolean;
      allowSensitive?: boolean;
      maxBytes?: number;
    }) => {
      const p = await workspace.previewFile(i.taskId, i.path, i);
      if (p.kind === "html")
        return { ...p, frameUrl: addPreviewDoc(p.text ?? "") };
      const { data, ...rest } = p;
      if (p.kind === "pdf")
        return {
          ...rest,
          frameUrl: addPreviewDoc(
            data ?? new Uint8Array(),
            "application/pdf",
            undefined,
          ),
        };
      if (p.kind === "document")
        return {
          ...rest,
          frameUrl: addPreviewDoc(
            await documentToHtml(data ?? new Uint8Array(), p.path),
            "text/html; charset=utf-8",
            DOCUMENT_CSP,
          ),
        };
      return rest;
    },
    "file:stat": (i: {
      taskId: string;
      path: string;
      allowOutside?: boolean;
      allowSensitive?: boolean;
    }) => workspace.statPreview(i.taskId, i.path, i.allowOutside, i.allowSensitive),
    // "Open with…": installed apps from a fixed catalog, with their icons (cached).
    "apps:installed": async () => {
      const apps = installedApps();
      return Promise.all(
        apps.map(async (a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind,
          lines: a.lines,
          icon: await appIcon(a.path),
        })),
      );
    },
    // An agent's folder (no path) or one of its files, in that app; the file goes through the preview's checks.
    "apps:open": (i: {
      appId: string;
      taskId: string;
      path?: string;
      line?: number;
      allowOutside?: boolean;
    }) => {
      const target = installedApps().find((a) => a.id === i.appId);
      if (!target) throw new Error("That app is not installed here.");
      const file = i.path
        ? workspace.previewLocalPath(i.taskId, i.path, i.allowOutside)
        : undefined;
      launch(
        launchCommand(target, file ?? workspace.agentFolder(i.taskId), {
          isFile: !!file,
          line: i.line,
        }),
      );
    },
    "file:open": async (i: {
      taskId: string;
      path: string;
      allowOutside?: boolean;
    }) => {
      const file = workspace.previewLocalPath(i.taskId, i.path, i.allowOutside);
      // Only document types: openPath on a script or an app would run it.
      if (!openableKind(file))
        throw new Error(
          "Only documents (Markdown, HTML, images, text) can be opened from here.",
        );
      const problem = await shell.openPath(file);
      if (problem) throw new Error(problem);
    },
    "memory:add": (i: {
      scope: "global" | "project" | "task";
      scopeId: string;
      body: string;
      title?: string;
      originTaskId?: string;
      approvedForReuse: boolean;
    }) => workspace.addMemory({ ...i, source: "user" }),
    "memory:distill": (i: { taskId: string; itemId: string }) =>
      workspace.distillMemory(i.taskId, i.itemId),
    "label:short": (i: { text: string }) => workspace.shortLabel(i.text),
    "main:newChapter": () => workspace.newMainChapter("manual"),
    "memory:update": (i: {
      id: string;
      body?: string;
      title?: string;
      approvedForReuse?: boolean;
    }) => workspace.updateMemory(i.id, i),
    "memory:reach": (i: { id: string }) => workspace.memoryReach(i.id),
    "memory:tellNow": (i: { id: string }) => workspace.tellMemoryNow(i.id),
    "memory:delete": (i: { id: string }) => workspace.deleteMemory(i.id),
    "memory:promote": (i: { id: string; scope: "project" | "global" }) =>
      workspace.promoteMemory(i.id, i.scope),
    "memory:scanImports": () => workspace.scanMemoryImports(),
    "memory:import": (i: { items: Parameters<Workspace["importMemory"]>[0] }) =>
      workspace.importMemory(i.items),
    "memory:syncNow": () => workspace.syncMemory(true),
    "settings:update": (i: Partial<Settings>) => workspace.updateSettings(i),
    "capabilities:refresh": (i: { localOnly?: boolean }) =>
      workspace.refreshCapabilities({ localOnly: i?.localOnly }),
    // Sign-in runs the CLI's own login (it opens the browser); on success, recycle stale sessions and resume paused turns.
    "provider:login": (i: {
      provider: "claude" | "codex";
      method?: LoginMethod;
    }) =>
      startLogin(i.provider, i.method, (ok) => {
        if (ok) void workspace.onAccountChanged(i.provider).catch(() => {});
        else void workspace.refreshCapabilities({ localOnly: true }).catch(() => {});
      }),
    "provider:loginWait": (i: { provider: "claude" | "codex"; host?: string }) => waitLogin(i.provider, i.host),
    "provider:loginCancel": (i: { provider: "claude" | "codex" }) =>
      cancelLogin(i.provider),
    "provider:loginApiKey": async (i: { key: string }) => {
      const r = await loginWithApiKey(i.key);
      if (r.ok) await workspace.onAccountChanged("codex").catch(() => {});
      else await workspace.refreshCapabilities({ localOnly: true }).catch(() => {});
      return r;
    },
    "provider:logout": async (i: { provider: "claude" | "codex"; host?: string }) => {
      if (i.host) workspace.requireHost(i.host);
      const r = await logoutCli(i.provider, i.host);
      if (r.ok) await workspace.onAccountChanged(i.provider, i.host, { resumeRecentFailed: false, signedOut: true }).catch(() => {});
      return r;
    },
    "provider:refreshAccount": (i: { provider: CodingProvider; host?: string }) => {
      if (i.host) workspace.requireHost(i.host);
      return workspace.onAccountChanged(i.provider, i.host);
    },
    "apps:detect": () => desktopApps(),
    "models:list": async () => workspace.openAi()?.listModels() ?? [],
    "openai:setKey": async (i: { key: string }) => {
      if (process.env.AMW_NO_OPENAI === "1")
        return {
          ok: false,
          error: "OpenAI is disabled for this run (AMW_NO_OPENAI=1).",
        };
      const k = i.key.trim();
      const problem = await checkOpenAiKey(k);
      if (problem) return { ok: false, error: problem };
      const revision = ++keyRevision;
      await keyStore.save(k);
      if (revision !== keyRevision) return { ok: false, error: "The credential request was superseded." };
      const env = envOpenAiKey();
      workspace.setOpenAi(new OpenAiClient(env || k), { source: env ? "env" : "saved", last4: (env || k).slice(-4) });
      return { ok: true, overriddenByEnv: !!envOpenAiKey() };
    },
    "openai:clearKey": async () => {
      keyStore.clear();
      await useBestKey();
    },
    "openai:retryKey": () => useBestKey(),
    "demo:seed": () => {
      if (!demoMode)
        throw new Error(
          "Demo agents are only available in the demo entry (npm run demo).",
        );
      return workspace.seedDemo(ensureDemoRepo());
    },
  };

  function registerIpc(): void {
    for (const channel of Object.keys(ipcSchemas) as IpcChannel[]) {
      ipcMain.handle(channel, async (event, raw: unknown) => {
        if (
          !options.sender() ||
          event.sender !== options.sender() ||
          event.senderFrame !== event.sender.mainFrame
        )
          throw new Error("Unknown sender.");
        const parsed = ipcSchemas[channel].safeParse(raw ?? {});
        if (!parsed.success)
          throw new Error(
            `Invalid input for ${channel}: ${parsed.error.issues[0]?.message ?? ""}`,
          );
        try {
          if ((await options.beforeInvoke?.(channel, parsed.data, workspace)) === false)
            return;
          const result=await (handlers[channel] as (i: unknown) => unknown)(parsed.data);
          if(await options.afterInvoke?.(channel,parsed.data,result,workspace)) {
            workspace.store.save(); options.sender()?.send(EVENT_WORKSPACE,workspace.snapshot());
          }
          return result;
        } catch (error) {
          log("ipc error", channel, error);
          throw error instanceof Error ? error : new Error(String(error));
        }
      });
    }
  }

  /**
   * While an agent works (here or on a host), the computer does not go to sleep on its own: asleep, a
   * local CLI stops and an SSH connection drops. The screen may still dim and lock; closing the lid
   * still sleeps (macOS decides that).
   */
  let awakeId: number | null = null;
  function keepAwake(on: boolean): void {
    if (on && awakeId === null)
      awakeId = powerSaveBlocker.start("prevent-app-suspension");
    else if (!on && awakeId !== null) {
      powerSaveBlocker.stop(awakeId);
      awakeId = null;
    }
  }

  function wireEvents(): void {
    // Awake again: agents whose host connection went try again now rather than at their next wait.
    powerMonitor.on("resume", () => workspace.reconnectNow());
    powerMonitor.on("unlock-screen", () => workspace.reconnectNow());
    let snapshotTimer: NodeJS.Timeout | undefined;
    workspace.onChange(() => {
      if (snapshotTimer) return;
      snapshotTimer = setTimeout(() => {
        snapshotTimer = undefined;
        const snap = workspace.snapshot();
        options.sender()?.send(EVENT_WORKSPACE, snap);
        keepAwake(
          snap.settings.keepAwake !== false &&
            snap.tasks.some(
              (t) => t.status === "running" || t.status === "starting",
            ),
        );
      }, 30);
    });
    // Batch transcript updates so a noisy stream cannot flood the renderer.
    const pending = new Map<string, TranscriptItem>();
    const resets = new Set<string>();
    let transcriptTimer: NodeJS.Timeout | undefined;
    workspace.onTranscript((taskId, item) => {
      if (item) pending.set(`${taskId}\u0000${item.id}`, { ...item });
      else {
        resets.add(taskId);
        for (const k of pending.keys())
          if (k.startsWith(`${taskId}\u0000`)) pending.delete(k);
      }
      if (transcriptTimer) return;
      transcriptTimer = setTimeout(() => {
        transcriptTimer = undefined;
        const items = [...pending.values()].map(presentTranscriptItem);
        pending.clear();
        const reset = [...resets];
        resets.clear();
        options.sender()?.send(EVENT_TRANSCRIPT, { items, resets: reset });
      }, 50);
    });
  }

  if (!workspace.snapshot().settings.language)
    workspace.updateSettings({
      language: app.getLocale().startsWith("zh") ? "zh" : "en",
    });
  registerIpc();
  servePreviews();
  wireEvents();
  // Keychain initialization may wait for the OS; keep navigation and text chat usable.
  void useBestKey();
  if (options.refresh !== false) void workspace.refreshCapabilities();
  if (options.memorySync) workspace.startMemorySync();
  if (demoMode && workspace.snapshot().tasks.length === 0)
    void workspace.seedDemo(ensureDemoRepo());
  if (options.remoteAccess)
    remote = new RemoteAccess({
      ...options.remoteAccess,
      file: join(dataDir, "remote-access.json"),
      workspace,
      onStatus: () => options.sender()?.send(EVENT_WORKSPACE, workspace.snapshot()),
      log: (...a: unknown[]) => console.warn(...a),
    });
  return {
    workspace,
    theme: () => themeService.current(),
    async invoke(channel: string, raw: unknown = {}) {
      if (!Object.hasOwn(ipcSchemas, channel))
        throw new Error("Unknown workspace channel.");
      const key = channel as IpcChannel;
      const parsed = ipcSchemas[key].safeParse(raw);
      if (!parsed.success)
        throw new Error(
          `Invalid input for ${channel}: ${parsed.error.issues[0]?.message ?? ""}`,
        );
      if ((await options.beforeInvoke?.(channel, parsed.data, workspace)) === false)
        return;
      const result=await (handlers[key] as (input: unknown) => unknown)(parsed.data);
      if(await options.afterInvoke?.(channel,parsed.data,result,workspace)) {
            workspace.store.save(); options.sender()?.send(EVENT_WORKSPACE,workspace.snapshot());
          }
      return result;
    },
    async shutdown() {
      ++keyRevision;
      liveVoice.shutdown();
      themeService.close();
      // Phones keep what they last saw while the app is away: left with the relay before going.
      const flushed = remote ? remote.flush().finally(() => remote?.stop()) : Promise.resolve();
      await Promise.all([flushed, workspace.shutdown()]);
      for (const channel of Object.keys(ipcSchemas))
        ipcMain.removeHandler(channel);
    },
  };
}
