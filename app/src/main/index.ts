import { app, BrowserWindow, net, safeStorage, session, shell } from "electron";
import { join } from "node:path";
import { hostname } from "node:os";
import { mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createElectronWorkspaceHost } from "./electron-host";
import { Updater } from "./updater";
import { parseThemeSwatch, type ThemePayload } from "../shared/themes";
const appRoot = app.getAppPath();
const demoMode = process.env.AMW_MODE === "demo";
const userBase = app.isPackaged
  ? join(app.getPath("appData"), "Agent Workspace")
  : appRoot;
// A test build can carry its own data folder (electron-builder `-c.extraMetadata.amwDataDir=…`).
const builtDataDir = (() => {
  try {
    return (JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { amwDataDir?: string }).amwDataDir;
  } catch {
    return undefined;
  }
})();
const dataDir =
  process.env.AMW_DATA_DIR ??
  builtDataDir ??
  join(
    userBase,
    app.isPackaged
      ? demoMode
        ? "Demo"
        : "Workspace"
      : demoMode
        ? ".data-demo"
        : ".data",
  );
mkdirSync(dataDir, { recursive: true });
app.setPath("userData", join(dataDir, "electron"));
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
const allowTestEnv = !app.isPackaged || !!builtDataDir;
const updateApi = allowTestEnv ? process.env.AMW_UPDATE_API : undefined;
// Updating from inside the app: packaged builds (and tests, against a local release feed and a stated version).
const updater =
  app.isPackaged || updateApi
    ? new Updater({
        version: (allowTestEnv ? process.env.AMW_UPDATE_VERSION : undefined) ?? app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        exe: (allowTestEnv ? process.env.AMW_UPDATE_EXE : undefined) ?? app.getPath("exe"),
        mounts: () => (process.platform === "darwin" ? execFileSync("/sbin/mount", { encoding: "utf8" }) : ""),
        pid: process.pid,
        dir: join(dataDir, "updates"),
        fetch: (url, init) => net.fetch(String(url), init),
        api: updateApi,
        onChange: (state) => host?.workspace.setUpdate(state),
        quit: () => app.quit(),
        log: (...args: unknown[]) => { if (process.env.AMW_DEBUG) console.log("[amw]", ...args); },
        env: {
          ...(allowTestEnv ? Object.fromEntries(["AMW_UPDATE_API", "AMW_NO_OPENAI", "AMW_NO_AUTOLISTEN", "AMW_MAIN_AGENT"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) : {}),
          ...(process.env.AMW_DATA_DIR || builtDataDir ? { AMW_DATA_DIR: dataDir } : {}),
        },
        dryRun: allowTestEnv && process.env.AMW_UPDATE_DRY_RUN === "1",
      })
    : undefined;
app.setName("Agent Workspace");
let rendererStyle: 'claude' | 'chatgpt' | undefined;
function renderInterface(style: 'claude' | 'chatgpt' = 'claude') {
  if (!win || win.isDestroyed() || rendererStyle === style) return;
  rendererStyle = style;
  void win.loadFile(join(appRoot, style === 'chatgpt' ? 'out/renderer-chatgpt/index.html' : 'out/renderer/index.html'));
}
const devUrl = !app.isPackaged && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(process.env.VITE_DEV_SERVER_URL ?? "")
  ? process.env.VITE_DEV_SERVER_URL
  : undefined;
let win: BrowserWindow | null = null;
app.on("second-instance", () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});
let host: ReturnType<typeof createElectronWorkspaceHost> | undefined;
function syncWindowTheme(payload: ThemePayload): void {
  if (!win || win.isDestroyed()) return;
  const swatch = payload.customCss?.enabled ? parseThemeSwatch(payload.css) : undefined;
  const bg = swatch?.sidebar?.startsWith('#') ? swatch.sidebar : payload.skin?.scheme === 'dark' ? '#111317' : '#f4f5f7';
  const vibrant = process.platform === 'darwin' && payload.skin?.vibrancy === 'sidebar';
  if (process.platform === 'darwin') win.setVibrancy(vibrant ? 'sidebar' : null);
  win.setBackgroundColor(vibrant ? '#00000000' : bg);
}
/**
 * Automated tests run the app in the background (AMW_BACKGROUND=1): no window on screen, no Dock icon,
 * never the frontmost app, so a test run does not take the keyboard from whoever is typing. The page
 * still renders and runs its timers as if shown.
 */
const background = process.env.AMW_BACKGROUND === "1";
if (background && process.platform === "darwin")
  app.setActivationPolicy("accessory");

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    ...(background ? { show: false, paintWhenInitiallyHidden: true } : {}),
    minWidth: 900,
    minHeight: 600,
    title: demoMode ? "Agent Workspace — Demo" : "Agent Workspace",
    backgroundColor: "#f4f5f7",
    // Native-looking frame: traffic lights sit inside the sidebar on macOS.
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 18 },
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      // The mic opens at launch (meeting-style), before any click; without this
      // Chromium keeps the AudioContext suspended and the level stays at zero.
      autoplayPolicy: "no-user-gesture-required",
      // Chromium's built-in PDF viewer, for PDF previews (no PDF library bundled).
      plugins: true,
      // Hidden in the background mode, it must keep rendering and running timers as if on screen.
      ...(background ? { backgroundThrottling: false } : {}),
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());
  if (devUrl) void win.loadURL(devUrl);

  win.on("closed", () => (win = null));
}

app.whenReady().then(() => {
  if (!app.isPackaged && process.platform === "darwin")
    app.dock?.setIcon(join(appRoot, "build", "icon.png"));
  session.defaultSession.setPermissionRequestHandler(
    (wc, permission, callback, details) => {
      const media = details as { mediaTypes?: string[]; requestingUrl?: string };
      const types = media.mediaTypes ?? [];
      const audioOnly = permission === "media" && types.length > 0 && types.every((type) => type === "audio");
      callback(
        wc === win?.webContents &&
          !(media.requestingUrl ?? wc.getURL()).startsWith("amw-preview:") &&
          (audioOnly || permission === "clipboard-sanitized-write"),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (wc, permission, origin, details) => {
      if (wc !== win?.webContents || origin?.startsWith("amw-preview:")) return false;
      if (permission === "clipboard-sanitized-write") return true;
      return permission === "media" && (!details?.mediaType || details.mediaType === "audio");
    },
  );
  createWindow();
  host = createElectronWorkspaceHost({
    owner: win!,
    sender: () => win?.webContents,
    dataDir,
    appRoot,
    modelsDir:
      process.env.AMW_MODELS_DIR ??
      join(userBase, app.isPackaged ? "Models" : ".models"),
    demo: demoMode,
    updater,
    workspaceOptions: allowTestEnv && process.env.AMW_TEST_TRASH
      ? {
          trashItem: async (path) => {
            const trash = process.env.AMW_TEST_TRASH!;
            const { mkdirSync, renameSync } = await import('node:fs');
            mkdirSync(trash, { recursive: true });
            renameSync(path, join(trash, `${Date.now()}-${path.split(/[\\/]/).pop()}`));
          },
        }
      : undefined,
    onTheme: syncWindowTheme,
    // A test app on a copy of real records (AMW_MEMORY_SYNC=0) leaves the machines' memory to the app in daily use.
    memorySync: (!demoMode && !(allowTestEnv && process.env.AMW_MEMORY_SYNC === "0")) || process.env.AMW_MEMORY_SYNC === "1",
    remoteAccess: demoMode ? undefined : remoteAccessOptions(),
    afterInvoke: (channel, input, _result, workspace) => {
      if (channel === 'settings:update' && (input as {chatAppearance?: unknown}).chatAppearance && !devUrl)
        setTimeout(() => renderInterface(workspace.snapshot().settings.chatAppearance?.interfaceStyle), 0);
    },
  });
  syncWindowTheme(host.theme());
  if (updater) {
    host.workspace.setUpdate(updater.snapshot);
    if (!demoMode) updater.start(updateApi ? 500 : 15_000);
  }
  if (!devUrl) renderInterface(host.workspace.snapshot().settings.chatAppearance?.interfaceStyle);
});
/** Remote access (beta): this computer's link to the relay for its paired phones (remote-access.ts). */
function remoteAccessOptions() {
  const testRelay = allowTestEnv ? process.env.AMW_RELAY_URL : undefined;
  // The keychain is touched only once there is something to keep (an invite code entered), never at startup.
  return {
    host: hostname().replace(/\.local$/, ""),
    version: app.getVersion(),
    ...(testRelay ? { relay: testRelay, phoneUrl: process.env.AMW_PHONE_URL ?? testRelay } : {}),
    ...(testRelay
      ? {}
      : {
          protect: {
            encrypt: (t: string) => (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t) : Buffer.from(t, "utf8")),
            decrypt: (b: Buffer) => safeStorage.decryptString(b),
          },
        }),
  };
}
let quitting = false;
app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  void Promise.race([host?.shutdown(), new Promise<void>((resolve) => setTimeout(resolve, 5000))]).finally(() => app.quit());
});
app.on("window-all-closed", () => app.quit());
