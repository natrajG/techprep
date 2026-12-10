// Desktop shell: a frameless, transparent, optionally always-on-top window that hosts the web UI.
// It runs independently of any browser tab; capture protection is platform-dependent.
const { app, BrowserWindow, ipcMain, session, desktopCapturer, dialog, net, shell, globalShortcut, screen, systemPreferences } = require("electron");
const { spawn, execFileSync } = require("child_process");
const path = require("path");
const os = require("os");
const { createCaptureProtection } = require("./capture-protection");
const { createOverlayWindow } = require("./overlay-window");
const { resolveAppUrl } = require("./server-url");
const { createLogger } = require("./logger");
const { startAssessmentBridge } = require("./assessment-bridge");

const logger = createLogger(app.getPath("userData"));
process.on("uncaughtException", (error) => logger.error("uncaughtException:", error));
process.on("unhandledRejection", (reason) => logger.error("unhandledRejection:", reason));

if (process.platform === "linux") app.commandLine.appendSwitch("ozone-platform", "x11");

// The overlay is hidden from the taskbar/Alt+Tab for stealth, so once minimized there is no OS
// affordance to bring it back. Without this lock, a user who can't find the window relaunches the
// app, which opens a second login and replaces the first device's session (signing the original,
// still-running window out). Block second instances; just restore the existing window instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// Google blocks interactive sign-in inside embedded browsers (like this Electron window), so Google
// sign-in opens the user's system browser instead and hands control back here through this custom
// URL scheme once it completes (see server's /api/v1/auth/google/desktop/callback).
const DEEP_LINK_PROTOCOL = "techprep";
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
}

// macOS delivers the deep link via this event, possibly before the app finishes starting.
let pendingDeepLink = null;
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (app.isReady()) handleDeepLink(url); else pendingDeepLink = url;
});

function findDeepLink(argv) {
  return argv?.find((arg) => arg.startsWith(`${DEEP_LINK_PROTOCOL}://`));
}

// Windows/Linux deliver the deep link as a plain argv entry (cold start below, relaunch via
// "second-instance" below). Routes it into the login window so the renderer can redeem the code.
function handleDeepLink(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return; }
  if (parsed.protocol !== `${DEEP_LINK_PROTOCOL}:`) return;
  const code = parsed.searchParams.get("code");
  if (!code) return;
  if (win) { restoreExistingWindow(); return; } // already signed in; ignore a stray/replayed link
  if (!loginWin || loginWin.isDestroyed()) openLogin();
  const target = new URL(APP_URL);
  target.searchParams.set("login", "1");
  target.searchParams.set("google_handoff", code);
  loginWin.loadURL(target.toString()).catch((error) => logger.error("Cannot load Google sign-in handoff:", error));
  restoreExistingWindow();
}

function restoreExistingWindow() {
  const target = win && !win.isDestroyed() ? win : loginWin && !loginWin.isDestroyed() ? loginWin : null;
  if (!target) return;
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
}

// Linux: Chromium hides PulseAudio "monitor" sources, so route the app's default audio input to the
// monitor of the current output device (= what you hear).
function resolveSystemAudioSource() {
  if (process.platform !== "linux") return;
  if (process.env.PULSE_SOURCE?.endsWith(".monitor")) return;
  if (process.env.PULSE_SOURCE) {
    logger.warn("Ignoring a non-monitor PULSE_SOURCE; only system audio is supported.");
    delete process.env.PULSE_SOURCE;
  }
  try {
    const sink = execFileSync("pactl", ["get-default-sink"], { encoding: "utf8" }).trim();
    if (!sink) throw new Error("No default output device");
    process.env.PULSE_SOURCE = `${sink}.monitor`;
  } catch {
    logger.error("Cannot find a system audio monitor. Check the default output and install pactl.");
  }
}
resolveSystemAudioSource();

const API_PORT = process.env.PORT || "8000";
const APP_URL = resolveAppUrl({ isPackaged: app.isPackaged, env: process.env, metadata: require("./package.json") });
const APP_ORIGIN = new URL(APP_URL).origin;
const HEALTH_URL = new URL("/health", APP_URL).href;
let backend = null;
let win = null;
let overlay = null;
let assessmentWin = null;
let assessmentBridge = null;
let loginWin = null;
const protection = createCaptureProtection({
  platform: process.platform,
  release: os.release(),
  electronVersion: process.versions.electron,
});

async function checkBackend() {
  // Chromium's network stack uses the same certificate trust as the app window.
  const response = await net.fetch(HEALTH_URL, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (response.status !== 200) throw new Error(`Backend health returned HTTP ${response.status}.`);
  const health = await response.json();
  if (health.status !== "ok" || health.service !== "api-fastapi") {
    throw new Error("The server did not return a TechPrep health response.");
  }
}

async function ensureBackend() {
  try {
    await checkBackend();
    return;
  } catch (error) {
    if (process.env.APP_URL || app.isPackaged || process.platform !== "linux") {
      throw new Error(
        `Cannot reach TechPrep at ${HEALTH_URL}.\n` +
        "Keep the server running and check network/firewall access. For local HTTPS, import ca.crt " +
        "into Windows Trusted Root Certification Authorities (Current User), then relaunch.\n" +
        `Connection error: ${error.message}`
      );
    }
  }
  const script = path.join(__dirname, "..", "run.sh");
  backend = spawn(script, ["api"], { stdio: "inherit", env: { ...process.env, PORT: API_PORT } });
  let lastError;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      await checkBackend();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Backend did not start; run './run.sh api' manually. ${lastError.message}`);
}

function createWindow() {
  overlay = createOverlayWindow({
    BrowserWindow,
    protection,
    preload: path.join(__dirname, "preload.js"),
    url: APP_URL,
    onLoadError: (error) => {
      if (!overlay || overlay.window !== win || win.isDestroyed()) return; // closed on purpose mid-load
      logger.error("Cannot load overlay:", error);
      dialog.showErrorBox("Cannot load TechPrep", `Check ${APP_URL} and its certificate trust, then relaunch.\n${error.message}`);
      app.quit();
    },
  });
  const created = overlay.window;
  win = created;
  // Stealth: hide the macOS Dock icon and Cmd+Tab entry while the HUD overlay is active.
  if (process.platform === "darwin" && app.dock) app.dock.hide();
  created.on("closed", () => {
    assessmentWin?.close();
    if (win === created) { win = null; overlay = null; }
  });
  // Surface renderer-side errors/crashes into the persistent log file for support/debugging.
  created.webContents.on("console-message", (event, level, message, line, sourceId) => {
    if (level >= 2) logger.warn(`renderer console: ${message} (${sourceId}:${line})`);
  });
  created.webContents.on("render-process-gone", (event, details) => {
    logger.error("Overlay renderer crashed:", details.reason);
  });
  created.webContents.on("did-fail-load", (event, code, description, url) => {
    logger.error(`Overlay failed to load ${url}: [${code}] ${description}`);
  });
}

function openLogin() {
  // Restore the Dock icon/Cmd+Tab entry (hidden during the stealth overlay) so the sign-in window is reachable.
  if (process.platform === "darwin" && app.dock) app.dock.show();
  const url = new URL(APP_URL);
  url.searchParams.set("login", "1");
  loginWin = new BrowserWindow({
    width: 420,
    height: 520,
    resizable: false,
    autoHideMenuBar: true,
    title: "TechPrep - Sign in",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true },
  });
  const current = loginWin;
  current.on("closed", () => { if (loginWin === current) loginWin = null; });
  current.loadURL(url.toString()).catch((error) => {
    // Closing the window mid-load (e.g. a saved session switching straight to the overlay) rejects
    // loadURL with ERR_FAILED/ERR_ABORTED; that is expected, not a connection problem.
    if (current.isDestroyed() || loginWin !== current) return;
    logger.error("Cannot load login window:", error);
    dialog.showErrorBox("Cannot load TechPrep", `Check ${APP_URL} and its certificate trust, then relaunch.\n${error.message}`);
    app.quit();
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    const ses = session.defaultSession;
    logger.info(`App starting. version=${app.getVersion()} platform=${process.platform} appUrl=${APP_URL}`);
    // The web UI is fetched live from the server on every launch; force-bypass any HTTP cache so
    // fixes deployed to the server always show up immediately, without reinstalling the desktop app.
    try {
      await ses.clearCache();
    } catch (error) {
      logger.warn("Could not clear session cache:", error);
    }
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
      return !!win && !win.isDestroyed() && wc === win.webContents &&
        requestingOrigin === APP_ORIGIN &&
        ["media", "display-capture"].includes(permission);
    });
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      cb(!!win && !win.isDestroyed() && wc === win.webContents &&
        details.isMainFrame && details.requestingUrl.startsWith(`${APP_ORIGIN}/`) &&
        ["media", "display-capture"].includes(permission));
    });
    // Desktop system loopback for supported platforms.
    ses.setDisplayMediaRequestHandler(async (request, cb) => {
      // Electron reports securityOrigin as a URL spec ("https://host/"), so compare parsed origins.
      let requestOrigin = null;
      try { requestOrigin = new URL(request.securityOrigin).origin; } catch { /* denied below */ }
      const denied = !win || win.isDestroyed() ? "no overlay window"
        : request.frame !== win.webContents.mainFrame ? "request is not from the overlay main frame"
        : requestOrigin !== APP_ORIGIN ? `unexpected origin ${request.securityOrigin}`
        : !request.audioRequested ? "audio was not requested"
        : null;
      if (denied) {
        logger.warn(`Denied display-media request: ${denied}`);
        cb({});
        return;
      }
      try {
        const [screen] = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
        if (!screen) throw new Error("No display source is available for system-audio capture.");
        cb({
          video: screen,
          audio: ["win32", "darwin"].includes(process.platform) ? "loopback" : undefined,
        });
      } catch (error) {
        logger.error("Cannot start system-audio capture:", error);
        cb({});
      }
    });

    ipcMain.handle("set-always-on-top", (_e, on) => { win.setAlwaysOnTop(!!on, "floating"); return win.isAlwaysOnTop(); });
    function requireOverlay(event) {
      if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw new Error("Capture protection is only available for the overlay window.");
      }
    }
    ipcMain.handle("initialize-content-protection", (event, preference) => {
      requireOverlay(event);
      return overlay.restore(preference);
    });
    ipcMain.handle("request-mic-access", async (event) => {
      requireOverlay(event);
      if (process.platform !== "darwin" || !systemPreferences?.askForMediaAccess) return true;
      if (systemPreferences.getMediaAccessStatus?.("microphone") === "granted") return true;
      const granted = await systemPreferences.askForMediaAccess("microphone");
      if (!granted) {
        throw new Error("Microphone access denied. Enable TechPrep in System Settings > Privacy & Security > Microphone.");
      }
      return true;
    });
    ipcMain.handle("capture-screen", async (event) => {
      requireOverlay(event);
      if (new URL(event.senderFrame.url).origin !== APP_ORIGIN) throw new Error("Unexpected origin.");
      const targetDisplay = screen?.getDisplayMatching ? screen.getDisplayMatching(win.getBounds()) : null;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 1920, height: 1080 },
      });
      if (!sources.length) throw new Error("No screen source is available to capture.");
      const matched = (targetDisplay && sources.find((s) => String(s.display_id) === String(targetDisplay.id))) || sources[0];
      if (!matched.thumbnail || matched.thumbnail.isEmpty()) {
        throw new Error("Screen capture returned an empty image. Check Screen Recording permissions in system settings.");
      }
      return `data:image/jpeg;base64,${matched.thumbnail.toJPEG(85).toString("base64")}`;
    });
    ipcMain.handle("open-assessment", async event => {
      requireOverlay(event);
      if (new URL(event.senderFrame.url).origin !== APP_ORIGIN) throw new Error("Unexpected origin.");
      if (assessmentWin) { assessmentWin.show(); assessmentWin.focus(); return; }
      const target = new URL(APP_URL);
      target.searchParams.set("assessment", "1");
      const window = new BrowserWindow({
        width: 760, height: 640, title: "TechPrep - Screen Assessment",
        webPreferences: { preload: path.join(__dirname, "assessment-preload.js"), sandbox: true, contextIsolation: true },
      });
      assessmentWin = window;
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (e, url) => { if (url !== target.href) e.preventDefault(); });
      window.on("closed", () => {
        assessmentBridge?.close(); assessmentBridge = null; assessmentWin = null;
      });
      try { await window.loadURL(target.href); } catch (e) { if (!window.isDestroyed()) window.close(); throw e; }
    });
    function requireAssessment(event) {
      if (!assessmentWin || event.sender !== assessmentWin.webContents ||
          event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== APP_ORIGIN) {
        throw new Error("Only the assessment window can import questions.");
      }
    }
    ipcMain.handle("assessment-pair", async event => {
      requireAssessment(event);
      const bridge = await startAssessmentBridge();
      try { requireAssessment(event); } catch (e) { bridge.close(); throw e; }
      assessmentBridge?.close(); assessmentBridge = bridge;
      return bridge.code;
    });
    ipcMain.handle("assessment-take", event => { requireAssessment(event); return assessmentBridge?.take(); });
    ipcMain.handle("get-content-protection", (event) => {
      requireOverlay(event);
      return protection.getState();
    });
    ipcMain.handle("set-content-protection", (event, enabled) => {
      requireOverlay(event);
      return protection.setRequested(enabled);
    });
    ipcMain.handle("login-succeeded", (event) => {
      if (!loginWin || event.sender !== loginWin.webContents || event.senderFrame !== loginWin.webContents.mainFrame) {
        throw new Error("Only the login window can open the overlay.");
      }
      const closing = loginWin;
      loginWin = null;
      createWindow(); // open the overlay before closing, so the app does not quit in between
      closing.close();
    });
    ipcMain.handle("sign-out", (event) => {
      if (!win || event.sender !== win.webContents) throw new Error("Only the overlay can sign out.");
      const closing = win;
      openLogin();
      closing.close();
    });
    ipcMain.handle("minimize", () => win.minimize());
    ipcMain.handle("close", () => win.close());
    ipcMain.handle("open-external", (_event, url) => {
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        shell.openExternal(url);
        return true;
      }
      return false;
    });

    try {
      await ensureBackend();
    } catch (e) {
      dialog.showErrorBox("Cannot connect to TechPrep", e.message);
      app.quit();
      return;
    }
    openLogin();
    app.on("activate", () => { if (!win && !loginWin) openLogin(); });
    // Cold start on Windows/Linux via the techprep:// deep link, or one queued before app.isReady().
    const coldStartLink = findDeepLink(process.argv) || pendingDeepLink;
    pendingDeepLink = null;
    if (coldStartLink) handleDeepLink(coldStartLink);

    // Global escape hatch to recover a minimized overlay: it has no taskbar/Dock entry to click.
    const restoreAccelerator = process.platform === "darwin" ? "Command+Shift+T" : "Control+Shift+T";
    if (!globalShortcut.register(restoreAccelerator, restoreExistingWindow)) {
      logger.warn(`Could not register the ${restoreAccelerator} restore shortcut (already in use).`);
    }
  });

  app.on("second-instance", (_event, argv) => {
    restoreExistingWindow();
    const link = findDeepLink(argv);
    if (link) handleDeepLink(link);
  });
  app.on("will-quit", () => globalShortcut.unregisterAll());
}

app.on("window-all-closed", () => app.quit());
app.on("will-quit", () => backend?.kill());
