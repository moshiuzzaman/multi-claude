'use strict';
// Multi-Claude entry point.
//
// Two modes:
//   normal          -> opens the manager window
//   --launch <id>   -> starts that profile and exits without ever showing a window
//
// The renderer is served over a custom app:// protocol rather than file://,
// because ES modules are blocked by CORS on file:// and because a real origin
// lets the Content-Security-Policy stay at 'self'.

const { app, BrowserWindow, shell, protocol, Notification, nativeImage, Tray, Menu, dialog, powerMonitor } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');

const { createService } = require('./service.js');
const { platformParts } = require('./platform.js');
const { parseLaunchArg } = require('./argv.js');
const ipc = require('./ipc.js');
const { createUpdater } = require('./updater.js');
const updateHttp = require('./update-http.js');
const updateConfig = require('./update-config.js');
const { createCcInstaller } = require('./cc-install.js');
const { APP_USER_MODEL_ID } = require('./shortcuts.js');
const trayMod = require('./tray.js');

if (process.platform !== 'win32' && process.platform !== 'darwin') {
  console.error('Multi-Claude runs on Windows and macOS.');
  app.exit(1);
}

// Multi-Claude's own taskbar identity, the same id the installer stamps on its
// Start menu shortcut. Without it Windows groups the window by its .exe and can
// borrow the icon of any shortcut pointing at that .exe, such as an account's
// coloured desktop shortcut, instead of showing Multi-Claude's own logo.
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

// Finding, starting, watching and quitting Claude: Windows or Mac versions.
const os_ = platformParts({ shell });

const RENDERER_DIR = path.join(__dirname, '..', '..', 'dist-renderer');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }
]);

if (!app.requestSingleInstanceLock()) {
  // Another instance owns the lock; it will handle our argv via 'second-instance'.
  app.quit();
} else {
  let win = null;
  let service = null;
  let updater = null;

  // Limit alerts (alerts.js). Shown notifications are kept referenced so their
  // click still works after a while; Windows keeps them in its notification centre.
  const shownAlerts = new Set();
  const ALERT_EVERY_MS = 5 * 60 * 1000;
  const ALERT_FIRST_MS = 30 * 1000;
  // Scheduled messages (schedule.js) are checked this often, and on waking.
  const SCHEDULE_EVERY_MS = 30 * 1000;
  // Started at sign-in ("Start Multi-Claude when Windows starts"): stay in the
  // tray instead of opening the window. Windows passes --hidden; a Mac login
  // item can't carry arguments, so macOS says whether it opened us at login.
  const HIDDEN_ARG = '--hidden';
  function startedAtLogin() {
    if (process.argv.includes(HIDDEN_ARG)) return true;
    if (process.platform !== 'darwin') return false;
    try { return app.getLoginItemSettings().wasOpenedAtLogin === true; } catch { return false; }
  }

  /**
   * Starting with the computer (Windows: a Run entry; Mac: a login item).
   * Only for an installed build: run from source, it would register
   * electron.exe. The portable build registers the real .exe, not the copy it
   * unpacks to a temporary folder. The Run entry is named after the app's
   * AppUserModelId, which the uninstaller removes (build/installer.nsh).
   */
  function loginItem() {
    if (!app.isPackaged || (process.platform !== 'win32' && process.platform !== 'darwin')) return null;
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const opts = process.platform === 'win32'
      ? { path: exe, args: [HIDDEN_ARG], name: APP_USER_MODEL_ID }
      : {};
    return {
      get: () => {
        const s = app.getLoginItemSettings(opts);
        return {
          on: s.openAtLogin === true,
          // Windows: switched off in Settings > Apps > Startup (or Task Manager).
          blocked: process.platform === 'win32' && s.openAtLogin === true && s.executableWillLaunchAtLogin === false
        };
      },
      set: (on) => app.setLoginItemSettings({ ...opts, openAtLogin: on })
    };
  }

  function showWindow() {
    if (!win) return;
    // Reopened from the tray: like a fresh start, check for updates and offer
    // one again, since the app may have been running for days.
    const wasHidden = !win.isVisible();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (wasHidden) checkForUpdates({ prompt: true }).catch(() => {});
  }

  // ---- update checks ---------------------------------------------------------
  // Multi-Claude can stay running in the tray for days, so one check at start
  // isn't enough: it checks again every few hours, when the window is reopened,
  // and from the tray menu. 'mc:update-changed' tells the screen to re-read the
  // status (a newly found version opens the update dialog); 'mc:update-prompt'
  // opens the dialog even if it was closed before.
  const UPDATE_EVERY_MS = 4 * 60 * 60 * 1000;
  // Reopening the window more often than this reuses the last answer.
  const UPDATE_RECHECK_MS = 10 * 60 * 1000;
  let lastUpdateCheck = 0;
  let updateNotifiedFor = null;

  async function checkForUpdates({ prompt = false, force = false } = {}) {
    if (!updater) return null;
    let st = updater.status();
    const settled = st.state === 'current' || st.state === 'available';
    if (force || !settled || Date.now() - lastUpdateCheck > UPDATE_RECHECK_MS) {
      lastUpdateCheck = Date.now();
      st = await updater.check();
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send(prompt && st && st.state === 'available' ? 'mc:update-prompt' : 'mc:update-changed');
    }
    return st;
  }

  // The background check. With the window hidden, a new version is told once
  // by a notification; clicking it opens the window and the update dialog.
  async function backgroundUpdateCheck() {
    const st = await checkForUpdates({ force: true });
    if (!st || st.state !== 'available' || !win || win.isVisible() || updateNotifiedFor === st.latest) return;
    updateNotifiedFor = st.latest;
    notify({ id: null, title: `Multi-Claude ${st.latest} is available`, body: 'Click to update.' });
  }

  // ---- tray (tray.js) --------------------------------------------------------
  // Closing the window keeps Multi-Claude running here, so limit alerts and
  // usage history keep going. Windows: click opens the window, right-click
  // shows the menu. Mac: either click shows the menu.
  let tray = null;
  let quitting = false;
  let trayScanAt = 0;
  const TRAY_SCAN_MS = 15 * 1000;

  async function trayMenu() {
    const snap = await service.trayData();
    const model = trayMod.buildTrayModel({ ...snap, update: updater ? updater.status() : null });
    return Menu.buildFromTemplate(trayMod.toTemplate(model, (action, id) => {
      runTrayAction(action, id).catch((e) => console.error('tray action failed:', e.message));
    }));
  }

  async function refreshTrayTip() {
    if (!tray || !service) return;
    try { tray.setToolTip(trayMod.tooltip(await service.trayData())); } catch { /* keep the old text */ }
  }

  async function popTrayMenu() {
    if (!tray || !service) return;
    tray.popUpContextMenu(await trayMenu());
  }

  // Closing a Claude window from the tray ends its whole process, as the
  // window's own Close does, so it asks first in the same words.
  async function confirmClose(id) {
    const a = (await service.list()).find((x) => x.id === id);
    if (!a) return false;
    const r = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Quit Claude', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Multi-Claude',
      message: `Quit "${a.label}"?`,
      detail: 'Claude stays running in the system tray when its window is closed, so this ends the whole '
        + 'process to fully stop it. Anything running in that profile stops with it, including an active '
        + 'chat or a Claude Code session. You stay signed in, and nothing is deleted.'
    });
    return r.response === 0;
  }

  async function runTrayAction(action, id) {
    switch (action) {
      case 'open': showWindow(); break;
      case 'open-account':
        showWindow();
        if (win) win.webContents.send('mc:open-account', id);
        break;
      case 'launch': await service.launch({ id }); break;
      case 'show': await service.show({ id }); break;
      case 'close':
        if (await confirmClose(id)) await service.closeAccount({ id });
        break;
      case 'check-updates': {
        const st = await checkForUpdates({ force: true });
        if (st && st.state === 'available') {
          // Open the window with the update dialog up.
          showWindow();
          if (win) win.webContents.send('mc:update-prompt');
        } else if (st && st.state === 'current') {
          notify({ id: null, title: 'Multi-Claude is up to date', body: `Version ${app.getVersion()}.` });
        } else {
          showWindow();
        }
        break;
      }
      case 'quit': quitting = true; app.quit(); break;
      default: break;
    }
    if (action !== 'quit') {
      // What changed (launched, closed) shows next time the menu opens.
      service.scan().then(refreshTrayTip).catch(() => {});
    }
  }

  function createTray() {
    const file = process.platform === 'win32' ? 'tray.ico' : 'tray.png';
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', file)));
    tray.setToolTip('Multi-Claude');
    if (process.platform === 'win32') {
      tray.on('click', showWindow);
      tray.on('right-click', () => { popTrayMenu().catch(() => {}); });
    } else {
      tray.on('click', () => { popTrayMenu().catch(() => {}); });
      tray.on('right-click', () => { popTrayMenu().catch(() => {}); });
    }
    // Hovering refreshes which accounts run, so the menu that follows is current.
    tray.on('mouse-enter', () => {
      if (Date.now() - trayScanAt < TRAY_SCAN_MS) return;
      trayScanAt = Date.now();
      service.scan().then(refreshTrayTip).catch(() => {});
    });
    refreshTrayTip();
  }

  function notify({ id, title, body, icon }) {
    if (!Notification.isSupported()) return;
    const img = icon && process.platform === 'win32' ? nativeImage.createFromPath(icon) : null;
    const n = new Notification({ title, body, ...(img && !img.isEmpty() ? { icon: img } : {}) });
    const forget = () => shownAlerts.delete(n);
    n.on('click', () => {
      forget();
      showWindow();
      // Open that account's page, or (no account) bring up the update dialog
      // if there is an update.
      if (id && win) win.webContents.send('mc:open-account', id);
      else if (win && updater && updater.status().state === 'available') win.webContents.send('mc:update-prompt');
    });
    n.on('close', forget);
    shownAlerts.add(n);
    if (shownAlerts.size > 30) shownAlerts.delete(shownAlerts.values().next().value);
    n.show();
  }

  async function buildService() {
    const userProfile = os.homedir();
    const defaultProfileDir = await os_.resolveDefaultProfileDir();

    const appDir = path.join(app.getPath('appData'), 'multi-claude');

    return createService({
      configFile: path.join(appDir, 'accounts.json'),
      // Where a downloaded Claude Code lives: <appDir>/claude-code/<version>.
      appDir,
      ccInstaller: createCcInstaller({
        fetchText: (url) => updateHttp.fetchText(url),
        fetchJson: (url) => updateHttp.fetchJson(url, { accept: 'application/json' }),
        download: (url, dest, opts) => updateHttp.downloadVerified(url, dest, opts),
        rename: (from, to) => fsp.rename(from, to),
        remove: (p) => fsp.rm(p, { force: true }),
        chmod: os_.chmod || null,
        rootDir: path.join(appDir, 'claude-code'),
        os: os_.os,
        arch: os_.os === 'darwin'
          ? process.arch
          : process.env.PROCESSOR_ARCHITEW6432 === 'ARM64' || process.env.PROCESSOR_ARCHITECTURE === 'ARM64' ? 'arm64' : 'x64'
      }),
      usageCacheFile: path.join(appDir, 'usage-cache.json'),
      storageCacheFile: path.join(appDir, 'storage-cache.json'),
      // One Claude Code config dir per account, each with its own official sign-in.
      ccRoot: path.join(appDir, 'cc'),
      // Plain `claude` and Claude Desktop's Code tab keep their chats here.
      // Shown on the Default account's Chats panel (Copy a chat to another account).
      homeClaudeDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
      // One VS Code, one account at a time: the account is a setting in the
      // user's own settings.json, which the extension watches.
      vscodeSettingsFile: path.join(app.getPath('appData'), 'Code', 'User', 'settings.json'),
      runPowerShell: os_.runPowerShell,
      recordStatusLine: os_.recordStatusLine,
      recorderFile: path.join(appDir, 'limits-recorder.ps1'),
      activityFile: path.join(appDir, 'activity.jsonl'),
      // Which limit alerts were already shown, so a restart doesn't repeat them.
      alertStateFile: path.join(appDir, 'alert-state.json'),
      // Scheduled messages: the last time handled and the chat they go into.
      scheduleStateFile: path.join(appDir, 'schedule-state.json'),
      loginItem: loginItem(),
      notify,
      // The tray icon and close-to-tray (tray.js).
      traySupported: true,
      // Each account's Session / Weekly percentages over time (90 days), for its chart.
      historyFile: path.join(appDir, 'usage-history.jsonl'),
      // Claude Code's session logs. Home-based, so shared by every profile.
      claudeProjectsRoot: path.join(userProfile, '.claude', 'projects'),
      claudeConfigFile: path.join(userProfile, '.claude.json'),
      profilesRoot: path.join(userProfile, 'ClaudeProfiles'),
      userProfile,
      defaultProfileDir,
      locator: os_.locator,
      launcher: os_.launcher,
      scanner: os_.scanner,
      closer: os_.closer,
      ...(os_.vscode ? { vscode: os_.vscode } : {}),
      ...(os_.ccCandidates ? { ccCandidates: os_.ccCandidates, ccOpenTerminal: os_.ccOpenTerminal } : {}),
      ...(os_.makeShortcut ? { makeShortcut: os_.makeShortcut } : {}),
      ...(os_.shortcutFileName ? { shortcutFileName: os_.shortcutFileName } : {}),
      // Each account's shortcut icon, drawn in its colour.
      iconsDir: path.join(appDir, 'icons'),
      iconFormat: os_.iconFormat,
      ...(os_.taskbar ? { taskbar: os_.taskbar } : {}),
      shellImpl: shell,
      desktopDir: app.getPath('desktop'),
      appExePath: process.execPath,
      // In a dev run the target is electron.exe, which needs the project path first.
      shortcutArgsPrefix: app.isPackaged ? '' : `"${app.getAppPath()}" `
    });
  }

  function buildUpdater() {
    // A Mac copy can't run the Windows installer, so like the portable build
    // its Update opens the release page to download the new version.
    const mode = !app.isPackaged
      ? 'source'
      : process.platform === 'darwin' || process.env.PORTABLE_EXECUTABLE_FILE ? 'portable' : 'installed';
    const tmpDir = path.join(os.tmpdir(), 'multi-claude-update');
    // Filled into a new GitHub issue's form (Send feedback): the OS and its build only.
    const updaterOsLabel = `${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform} ${os.release()}`;
    // An installer from an earlier update is finished with by now. Best effort:
    // right after an update it may still be exiting, and goes next launch.
    fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

    // A pretend update for trying the update screens; dev runs only.
    const demo = !app.isPackaged && process.env.MULTI_CLAUDE_UPDATE_DEMO;
    if (demo) {
      const { createDemoDeps } = require('./update-demo.js');
      return createUpdater({
        ...createDemoDeps({
          flavor: demo,
          currentVersion: app.getVersion(),
          restart: () => { app.relaunch(); app.exit(0); }
        }),
        openExternal: (url) => { shell.openExternal(url).catch(() => {}); },
        currentVersion: app.getVersion(),
        repo: updateConfig,
        tmpDir,
        osLabel: updaterOsLabel
      });
    }

    return createUpdater({
      fetchText: (url) => updateHttp.fetchText(url),
      fetchJson: (url) => updateHttp.fetchJson(url),
      download: (url, dest, opts) => updateHttp.downloadVerified(url, dest, opts),
      spawn,
      quit: () => app.quit(),
      openExternal: (url) => { shell.openExternal(url).catch(() => {}); },
      currentVersion: app.getVersion(),
      mode,
      repo: updateConfig,
      tmpDir,
      osLabel: updaterOsLabel
    });
  }

  const MIME = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2'
  };

  function registerAppProtocol() {
    protocol.handle('app', async (request) => {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';

      const file = path.normalize(path.join(RENDERER_DIR, rel));
      if (file !== RENDERER_DIR && !file.startsWith(RENDERER_DIR + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }

      // Read through fs rather than net.fetch(file://): in a packaged build
      // these files live inside app.asar, and only fs is asar-aware.
      try {
        const data = await fsp.readFile(file);
        return new Response(data, {
          headers: {
            'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
          }
        });
      } catch {
        return new Response('Not found', { status: 404 });
      }
    });
  }

  function createWindow() {
    win = new BrowserWindow({
      width: 1140, height: 760, minWidth: 840, minHeight: 560,
      backgroundColor: '#1f1e1d',
      show: false,
      title: 'Multi-Claude',
      // A packaged build takes its window icon from the .exe, which electron-builder
      // stamps with build/icon.ico. Run from source, the window would otherwise
      // show Electron's own icon.
      icon: app.isPackaged || process.platform !== 'win32' ? undefined : path.join(app.getAppPath(), 'build', 'icon.ico'),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        // The dashboard keeps polling and animating while in the background;
        // throttling it makes the running indicators go stale.
        backgroundThrottling: false,
        preload: path.join(__dirname, '..', 'preload', 'preload.js')
      }
    });

    win.removeMenu();
    // Started with Windows: Multi-Claude waits in the tray.
    win.once('ready-to-show', () => { if (!(startedAtLogin() && tray)) win.show(); });

    // Close keeps Multi-Claude in the tray (a setting, on by default). The
    // first time, a notification says where it went.
    win.on('close', (e) => {
      if (quitting || !tray || !service || !service.settings().closeToTray) return;
      e.preventDefault();
      win.hide();
      service.trayNoticeOnce().then((first) => {
        if (!first) return;
        notify({
          id: null,
          title: 'Multi-Claude is still running',
          body: process.platform === 'darwin'
            ? 'It stays in the menu bar so limit alerts and usage history keep working. Quit it from there.'
            : 'It stays in the tray so limit alerts and usage history keep working. Right-click its icon to quit.'
        });
      }).catch(() => {});
    });

    // The window only ever shows our own bundled UI.
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // Diagnostics. A packaged Windows GUI app has no console to print to, so
    // MULTI_CLAUDE_DEBUG=1 sends the same lines to a file instead.
    if (!app.isPackaged || process.env.MULTI_CLAUDE_DEBUG) {
      const logFile = process.env.MULTI_CLAUDE_DEBUG
        ? path.join(os.tmpdir(), 'multi-claude-debug.log')
        : null;
      const log = (line) => {
        if (logFile) {
          try { fs.appendFileSync(logFile, line + '\n'); } catch { /* best effort */ }
        } else {
          console.log(line);
        }
      };

      win.webContents.on('console-message', (_e, _level, message, line, source) => {
        log(`[renderer] ${message} (${source}:${line})`);
      });
      win.webContents.on('did-fail-load', (_e, code, desc, url) => {
        log(`[renderer] FAILED to load ${url}: ${desc} (${code})`);
      });
      win.webContents.on('did-finish-load', async () => {
        log('[renderer] loaded');
        // The list arrives asynchronously over IPC, so poll briefly rather
        // than sampling once at load and reporting a meaningless zero.
        for (let i = 0; i < 48; i++) {
          try {
            const r = await win.webContents.executeJavaScript(
              'JSON.stringify({panels:document.querySelectorAll(".panel").length,' +
              'accts:document.querySelectorAll(".acct").length,' +
              'nav:document.querySelectorAll(".nav-item").length,' +
              'svg:document.querySelectorAll(".chart-svg").length,' +
              'bars:document.querySelectorAll(".bar-row").length,' +
              'skeleton:document.querySelectorAll(".skeleton").length})'
            );
            const got = JSON.parse(r);
            // Wait for real data, not merely a mounted shell: bars only render
            // once the usage scan has returned.
            const ready = got.panels > 0 && got.skeleton === 0 && got.bars > 0 && got.svg > 0;
            if (ready || i === 47) {
              log(`[renderer] rendered after ${(i + 1) * 250}ms: ${r}`);
              if (process.env.MULTI_CLAUDE_SHOT) {
                try {
                  // An occluded window is not recomposited, so capturePage
                  // would hand back a stale frame. Front it and let it paint.
                  win.show();
                  win.focus();
                  const base = process.env.MULTI_CLAUDE_SHOT.replace(/\.png$/i, '');

                  const views = await win.webContents.executeJavaScript(
                    "document.querySelectorAll('.nav-item').length"
                  );
                  for (let n = 0; n < views; n++) {
                    if (n > 0) {
                      await win.webContents.executeJavaScript(
                        `document.querySelectorAll('.nav-item')[${n}].click()`
                      );
                    }
                    await new Promise((r) => setTimeout(r, Number(process.env.MULTI_CLAUDE_SHOT_WAIT) || 1400));
                    const name = await win.webContents.executeJavaScript(
                      "document.querySelector('.page-head h1')?.textContent || 'view'"
                    );
                    const img = await win.webContents.capturePage();
                    const out = `${base}-${n}-${String(name).toLowerCase()}.png`;
                    await fsp.writeFile(out, img.toPNG());
                    log(`[renderer] screenshot -> ${out}`);
                  }

                  // Capture one account's own page (Dashboard -> first card).
                  await win.webContents.executeJavaScript("document.querySelectorAll('.nav-item')[0].click()");
                  await new Promise((r) => setTimeout(r, 800));
                  await win.webContents.executeJavaScript("document.querySelector('.acct-card')?.click()");
                  await new Promise((r) => setTimeout(r, Number(process.env.MULTI_CLAUDE_SHOT_WAIT) || 1400));
                  await fsp.writeFile(`${base}-detail.png`, (await win.webContents.capturePage()).toPNG());
                  log(`[renderer] screenshot -> ${base}-detail.png`);
                  // The Scheduled message panel, further down the same page.
                  await win.webContents.executeJavaScript("document.querySelector('.panel.schedule')?.scrollIntoView({ block: 'center' })");
                  await new Promise((r) => setTimeout(r, 500));
                  await fsp.writeFile(`${base}-schedule.png`, (await win.webContents.capturePage()).toPNG());
                  log(`[renderer] screenshot -> ${base}-schedule.png`);

                  // Opt-in: the Chats panel and the Copy dialog (Copy a
                  // chat to another account). Picks the account named by
                  // MULTI_CLAUDE_SHOT_CHATS and captures the dialog. Never
                  // presses Copy, so nothing is ever copied.
                  if (process.env.MULTI_CLAUDE_SHOT_CHATS) {
                    const js = (code) => win.webContents.executeJavaScript(code);
                    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                    const target = JSON.stringify(process.env.MULTI_CLAUDE_SHOT_CHATS);
                    await wait(1500);
                    const info = await js(`(() => {
                      const p = [...document.querySelectorAll('.panel')].find(x => x.textContent.includes('Claude Code chats'));
                      if (!p) return 'no panel';
                      p.scrollIntoView({ block: 'start' });
                      return [...p.querySelectorAll('.chat-row')].map(r => r.innerText.replace(/\\s+/g, ' ')).join(' | ') || p.innerText.replace(/\\s+/g, ' ');
                    })()`);
                    log(`[chats] panel: ${info}`);
                    await wait(600);
                    await fsp.writeFile(`${base}-chats-1-panel.png`, (await win.webContents.capturePage()).toPNG());
                    // An icon button's tooltip, as hovering shows it.
                    const over = (type) => js(`document.querySelector('.chat-row .icon-btn')?.parentElement.dispatchEvent(new MouseEvent('${type}', { bubbles: true }))`);
                    await over('mouseover');
                    await wait(600);
                    await fsp.writeFile(`${base}-chats-1b-tip.png`, (await win.webContents.capturePage()).toPNG());
                    await over('mouseout');
                    const opened = await js("(() => { const b = [...document.querySelectorAll('.chat-row button')].find(b => (b.getAttribute('aria-label') || '').startsWith('Copy') && !b.disabled); if (b) { b.click(); return true; } return false; })()");
                    log(`[chats] dialog opened: ${opened}`);
                    if (opened) {
                      await wait(600);
                      await js(`[...document.querySelectorAll('.copy-chat-account')].find(b => b.querySelector('.copy-chat-account-name')?.textContent.trim() === ${target})?.click()`);
                      await wait(400);
                      const picked = await js("document.querySelector('.copy-chat-account.selected .copy-chat-account-name')?.textContent.trim() || ''");
                      log(`[chats] selected: "${picked}"`);
                      await fsp.writeFile(`${base}-chats-2-dialog.png`, (await win.webContents.capturePage()).toPNG());
                      await js("[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Cancel')?.click()");
                    }
                  }

                  // Also capture the Add dialog, which no view shows on its own.
                  await win.webContents.executeJavaScript(
                    "document.querySelectorAll('.nav-item')[1].click()"
                  );
                  await new Promise((r) => setTimeout(r, 800));
                  await win.webContents.executeJavaScript(
                    "[...document.querySelectorAll('button')].find(b => b.textContent.includes('Add account'))?.click()"
                  );
                  await new Promise((r) => setTimeout(r, 800));
                  const dlg = await win.webContents.capturePage();
                  await fsp.writeFile(`${base}-dialog-add.png`, dlg.toPNG());
                  log(`[renderer] screenshot -> ${base}-dialog-add.png`);
                  // Close it without creating anything.
                  await win.webContents.executeJavaScript(
                    "[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Cancel')?.click()"
                  );

                  // Opt-in: exercise the real in-app sign-in with a deliberately
                  // invalid code. Never completes a sign-in.
                  if (process.env.MULTI_CLAUDE_SHOT_SIGNIN) {
                    const js = (code) => win.webContents.executeJavaScript(code);
                    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                    await js("[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('Account') && !b.textContent.includes('Accounts'))?.click()");
                    await wait(1500);
                    await js("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Connect')?.click()");
                    await wait(6000);
                    await fsp.writeFile(`${base}-signin-1-waiting.png`, (await win.webContents.capturePage()).toPNG());
                    await js("[...document.querySelectorAll('button')].find(b => b.textContent.includes(\"didn't open\"))?.click()");
                    await wait(500);
                    await js(`(() => {
                      const el = document.getElementById('signin-code');
                      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                      set.call(el, 'not-a-real-code#123');
                      el.dispatchEvent(new Event('input', { bubbles: true }));
                    })()`);
                    await wait(300);
                    await fsp.writeFile(`${base}-signin-2-paste.png`, (await win.webContents.capturePage()).toPNG());
                    await js("[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Submit')?.click()");
                    await wait(9000);
                    await fsp.writeFile(`${base}-signin-3-result.png`, (await win.webContents.capturePage()).toPNG());
                    log('[renderer] sign-in probe captured');
                    await js("[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Cancel')?.click()");
                  }
                } catch (err) {
                  log(`[renderer] screenshot failed: ${err.message}`);
                }
              }
              return;
            }
          } catch (e) {
            log(`[renderer] probe failed: ${e.message}`);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      });
    }

    win.loadURL('app://bundle/index.html');
  }

  async function launchById(id) {
    try {
      await service.launch({ id });
    } catch (e) {
      console.error('launch failed:', e.message);
    }
  }

  app.on('second-instance', async (_e, argv) => {
    // Windows starting it at sign-in while it already runs: stay in the tray.
    if (argv.includes(HIDDEN_ARG)) return;
    const id = parseLaunchArg(argv);
    if (id) {
      await launchById(id);
      return;
    }
    showWindow();
  });

  app.whenReady().then(async () => {
    service = await buildService();
    await service.init();

    const id = parseLaunchArg(process.argv);
    if (id) {
      // Shortcut mode: launch the profile and get out of the way.
      await launchById(id);
      app.quit();
      return;
    }

    registerAppProtocol();
    updater = buildUpdater();
    ipc.register(service, updater, { exeLabel: os_.exeLabel, exeFilter: os_.exeFilter });
    createWindow();
    createTray();
    // At start, then every few hours (also while in the tray). Never
    // downloads; the footer shows what it found.
    lastUpdateCheck = Date.now();
    updater.check();
    setInterval(() => { backgroundUpdateCheck().catch(() => {}); }, UPDATE_EVERY_MS);
    // Limit alerts and usage history: checked in the background while
    // Multi-Claude is open, even minimised. The screen's own refreshes count too.
    const tick = () => { service.backgroundTick().then(refreshTrayTip).catch(() => {}); };
    setTimeout(() => { tick(); setInterval(tick, ALERT_EVERY_MS); }, ALERT_FIRST_MS);
    // Scheduled messages: checked often, and as soon as the PC wakes or is
    // unlocked, so a missed time is sent then (only the latest one).
    const scheduleTick = () => { service.scheduleTick().catch(() => {}); };
    setTimeout(scheduleTick, 5000);
    setInterval(scheduleTick, SCHEDULE_EVERY_MS);
    try {
      powerMonitor.on('resume', () => setTimeout(scheduleTick, 15000));
      powerMonitor.on('unlock-screen', scheduleTick);
    } catch { /* the timer still runs */ }
  });

  // Close any open activity session and flush the usage cache before exiting.
  let shuttingDown = false;
  app.on('before-quit', async (e) => {
    // Any quit (the tray, an update, the OS) really quits: no hiding to the tray.
    quitting = true;
    if (shuttingDown || !service) return;
    shuttingDown = true;
    e.preventDefault();
    try { await service.shutdown(); } catch { /* best effort */ }
    if (tray) { tray.destroy(); tray = null; }
    app.quit();
  });

  // Only reached when close-to-tray is off: the window really closed.
  app.on('window-all-closed', () => app.quit());

  // Mac: clicking the Dock icon brings the hidden window back.
  app.on('activate', showWindow);
}
