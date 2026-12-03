'use strict';
// The application service: everything the UI can ask for, with all privileged
// work kept on this side.
//
// Every operation takes an account id and looks the path up itself. No caller
// — least of all the renderer — ever supplies a filesystem path.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');

const store = require('./store.js');
const profiles = require('./profiles.js');
const deleter = require('./deleter.js');
const { createShortcut, shortcutName } = require('./shortcuts.js');
const colors = require('./colors.js');
const icons = require('./icons.js');
const taskbarMod = require('./taskbar.js');
const P = require('./paths.js');
const { scanUsage, SUMMARY_VERSION } = require('./usage-reader.js');
const { buildDashboard } = require('./usage-aggregate.js');
const { createActivityLog, buildSessions, summariseActivity } = require('./activity-log.js');
const { breakdown, purgeCaches } = require('./storage.js');
const { readAccountInfo } = require('./account-info.js');
const { readDesktopSignIn, readDesktopAccountKey } = require('./desktop-signin.js');
const accountCheck = require('./account-check.js');
const { readDesktopUsage, readDesktopSamples } = require('./desktop-usage.js');
const usageHistory = require('./usage-history.js');
const limitsMod = require('./limits.js');
const ccCliMod = require('./cc-cli.js');
const { createLoginManager } = require('./cc-login.js');
const ccUsageMod = require('./cc-usage.js');
const vscodeMod = require('./vscode.js');
const vscodeSettings = require('./vscode-settings.js');
const alertsMod = require('./alerts.js');
const chatsMod = require('./chats.js');
const scheduleMod = require('./schedule.js');
const scheduledSendMod = require('./scheduled-send.js');

const LIMITS_FILE = 'multi-claude-limits.json';
// History: the one id every removed account's sessions are counted under,
// and how many recent sessions are sent to the page at most.
const REMOVED_ID = 'removed';
const RECENT_MAX = 1000;
const GMAIL_URL = 'https://mail.google.com/';
const AUTH_TTL_MS = 2 * 60 * 1000;
// How long a fetched /usage report is reused before Claude Code is asked again.
const PLAN_TTL_MS = 90 * 1000;
// The background check (limit alerts and usage history) skips a run when the
// screen fetched limits this recently.
const ALERT_FRESH_MS = 4 * 60 * 1000;

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// How long a measured profile size stays fresh. Long enough that moving
// between views never re-walks, short enough that it is not stale by the time
// anyone acts on it.
const STORAGE_TTL_MS = 10 * 60 * 1000;

function createService(deps) {
  let data = store.emptyStore();
  let scanner = deps.scanner;
  let locator = deps.locator;

  // Usage scanning state. The cache turns a ~3.4s cold scan of 80k records
  // into a ~20ms warm scan, so it is worth persisting across restarts.
  let usageCache = {};
  let usageCacheDirty = false;
  let storageCache = {};
  const activity = deps.activityFile ? createActivityLog({ file: deps.activityFile }) : null;

  const persist = () => store.save(deps.configFile, data);

  // ---- per-account Claude Code (for plan limits) ---------------------------
  const ccCli = deps.ccCli || {
    // Claude Desktop keeps its own Claude Code inside each profile folder, so
    // the accounts' folders are searched as well as the usual install places.
    find: () => ccCliMod.findClaudeCli({
      // deps.appDir holds the copy Multi-Claude downloads itself (cc-install.js),
      // laid out the same way: <dir>/claude-code/<version>/claude.exe.
      profileDirs: [deps.appDir, deps.defaultProfileDir, ...((data && data.accounts) || []).map((a) => a.dir)],
      // A Mac has its own install places (see mac.js).
      ...(deps.ccCandidates ? { candidates: deps.ccCandidates } : {})
    }),
    authStatus: (cli, dir) => ccCliMod.authStatus(cli, dir),
    openTerminal: (cli, dir, args, opts) => (deps.ccOpenTerminal || ccCliMod.openTerminal)(cli, dir, args, opts)
  };
  let cliPromise = null;
  const authCache = new Map(); // account id -> { at, auth }
  const iconFiles = new Map(); // account id -> its current .ico / .icns

  // Taskbar buttons per account (taskbar.js). taskbarDone: running accounts
  // whose windows already have their properties; runs are queued one at a time.
  const taskbarDone = new Set();
  const taskbarPending = new Set();
  let taskbarQueue = Promise.resolve();
  let lastRunning = new Set();
  let runningKnown = false; // true once a scan has succeeded
  let lastTaskbarRun = null;
  const planCache = new Map(); // account id -> { at, value } from /usage
  // Accounts whose /usage fetch ever reached a model. Auto-refresh stops for
  // them so a changed CLI can never quietly spend usage on a timer.
  const planHalted = new Set();
  // A fetch already running for an account is shared, so overlapping
  // refreshes (the 20 s timer, a page opening, the Refresh button) start
  // Claude Code once and all get the same, newest answer.
  const authInFlight = new Map();
  const planInFlight = new Map();
  function once(map, id, fn) {
    if (!map.has(id)) map.set(id, fn().finally(() => map.delete(id)));
    return map.get(id);
  }
  const ccUsage = deps.ccUsage || { fetch: (cliPath, dir) => ccUsageMod.fetchUsage(cliPath, dir) };
  // Hidden `claude auth login` runs, one per account being signed in.
  const logins = deps.loginManager || createLoginManager({
    openExternal: (url) => deps.shellImpl && deps.shellImpl.openExternal && deps.shellImpl.openExternal(url)
  });

  const ccDirFor = (a) => (deps.ccRoot ? path.join(deps.ccRoot, a.id) : null);

  // When "Use here" last brought a shared chat up to date in an account:
  // `${accountId}:${chatId}` -> time. Kept only while Multi-Claude runs.
  const usedHereAt = new Map();
  // Claude Desktop stamps an entry a moment after the message itself.
  const BEHIND_SLACK_MS = 2000;

  // Where an account's Claude Code chats live (Copy a chat to another account). The
  // Default account also shows ~/.claude: plain `claude` and Claude Desktop's
  // Code tab keep their chats there. Every other account shows only the
  // ~/.claude chats its own Claude profile's Code tab lists ('desktop'):
  // that list is the only record of whose they are.
  function chatSources(a) {
    const out = [];
    const cc = ccDirFor(a);
    if (cc) out.push({ source: 'account', dir: cc });
    const home = deps.homeClaudeDir;
    if (home && !(cc && P.samePath(home, cc))) {
      if (a.kind === 'default') out.push({ source: 'home', dir: home });
      else if (a.dir) out.push({ source: 'desktop', dir: home, own: true });
    }
    return out;
  }
  // Naming and ending one chat's Claude Code process (closeChat).
  const chatProcess = deps.chatProcess || (process.platform === 'win32' ? {
    nameOf: async (pid) => deps.runPowerShell(
      `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).ProcessName`),
    // /T: its shell and MCP servers go with it.
    kill: (pid) => new Promise((resolve) => {
      require('node:child_process').execFile('taskkill', ['/PID', String(Number(pid)), '/T', '/F'],
        { windowsHide: true }, () => resolve());
    })
  } : {
    nameOf: (pid) => new Promise((resolve) => {
      require('node:child_process').execFile('ps', ['-p', String(Number(pid)), '-o', 'comm='],
        (e, out) => resolve(e ? '' : path.basename(String(out).trim())));
    }),
    kill: async (pid) => { try { process.kill(Number(pid), 'SIGTERM'); } catch { /* already gone */ } }
  });

  // The folder holding one of this account's chats. A 'desktop' source is the
  // shared ~/.claude, so the chat must be one this account's Code tab lists.
  function chatSourceDir(a, source, chatId) {
    const s = chatSources(a).find((x) => x.source === source);
    if (!s) throw err('unsupported', 'Chats are not available here.');
    if (s.own && !chatsMod.desktopChats(a.dir).has(String(chatId).toLowerCase())) {
      throw err('missing', 'That chat is no longer there.');
    }
    return s.dir;
  }

  // Said before the account's window is closed, never after.
  function needCodeTab(b) {
    if (!chatsMod.newestDesktopEntry(b.dir)) {
      throw err('no_desktop_list', `${b.label} has no Code-tab chats yet. Start one chat in its Claude window's Code tab, then try again.`);
    }
  }

  const vscode = deps.vscode || {
    find: () => vscodeMod.findVsCode(),
    isRunning: () => vscodeMod.createVsCodeProbe({ runPowerShell: deps.runPowerShell }).isRunning(),
    launch: (exe) => vscodeMod.launch(exe)
  };

  // VS Code settings changes run one at a time. Each is read-modify-write on
  // one file through one temp name, so two overlapping clicks could otherwise
  // rename the same temp file twice or have the earlier click land last.
  let vscodeQueue = Promise.resolve();
  function vscodeSerially(fn) {
    const run = vscodeQueue.then(fn, fn);
    vscodeQueue = run.catch(() => {});
    return run;
  }

  const VSCODE_BACKUPS_KEPT = 3;

  /**
   * Replace the user's VS Code settings with `next`, given the `current` text.
   *
   * Writes to the file a symlinked settings.json points at, so a dotfiles link
   * survives — renaming onto the link would replace it with a plain file.
   * Backs up first and keeps only the newest few backups, so repeated
   * switching never litters the user's folder.
   */
  async function writeVsCodeSettings(file, current, next) {
    let target = file;
    try { target = await fsp.realpath(file); } catch { /* not there yet: write it where it belongs */ }
    const dir = path.dirname(target);
    const base = path.basename(target);
    await fsp.mkdir(dir, { recursive: true });

    if (current !== '') {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      try { await fsp.writeFile(path.join(dir, `${base}.multi-claude-${stamp}.bak`), current); } catch { /* best effort */ }
      try {
        // ISO timestamps sort lexically in time order, oldest first.
        const old = (await fsp.readdir(dir))
          .filter((n) => n.startsWith(`${base}.multi-claude-`) && n.endsWith('.bak'))
          .sort()
          .slice(0, -VSCODE_BACKUPS_KEPT);
        for (const n of old) await fsp.rm(path.join(dir, n), { force: true });
      } catch { /* best effort */ }
    }

    // Temp file and rename, so VS Code's own watcher never sees a half-file.
    const tmp = path.join(dir, `${base}.tmp`);
    await fsp.writeFile(tmp, next);
    try {
      await fsp.rename(tmp, target);
    } catch (e) {
      try { await fsp.rm(tmp, { force: true }); } catch { /* best effort */ }
      throw e;
    }
  }

  async function cli() {
    if (!cliPromise) cliPromise = Promise.resolve(ccCli.find()).catch(() => null);
    const found = await cliPromise;
    if (!found) cliPromise = null; // let a later call find a fresh install
    return found;
  }

  /** Make sure this account's config dir records limits via the status line. */
  async function prepareCcDir(a) {
    const dir = ccDirFor(a);
    if (!dir) throw err('unsupported', 'Plan limits are not available here.');
    // The status-line recorder is a PowerShell script, so a Mac goes without
    // it: it is only a fallback for when /usage can't be fetched.
    if (deps.recordStatusLine !== false) {
      const recorder = await limitsMod.ensureRecorder(deps.recorderFile);
      await limitsMod.ensureStatusLine(dir, limitsMod.statusLineCommand(recorder, path.join(dir, LIMITS_FILE)));
    } else {
      await fsp.mkdir(dir, { recursive: true });
    }
    return dir;
  }

  async function requireCli() {
    const found = await cli();
    if (!found) {
      throw err('no_claude_code',
        'Claude Code was not found. Open the Code tab in Claude Desktop once, or install it from code.claude.com, then try again.');
    }
    return found;
  }

  async function loadUsageCache() {
    if (!deps.usageCacheFile) return;
    try {
      const parsed = JSON.parse(await fsp.readFile(deps.usageCacheFile, 'utf8'));
      // Summaries written by an older reader lack newer fields, and the cache
      // key would never invalidate them. Discard rather than serve stale shape.
      usageCache = parsed && parsed.__v === SUMMARY_VERSION && parsed.files ? parsed.files : {};
    } catch {
      usageCache = {}; // a missing or unreadable cache just means a cold scan
    }
  }

  // Limit alerts (alerts.js): what each account's windows last showed and which
  // thresholds already alerted, saved so a restart doesn't repeat them.
  let alertState = {};
  let alertSave = Promise.resolve();
  let lastLimitsAt = 0;

  // Usage history (usage-history.js): every live figure fetched, kept 90 days.
  const historyLog = deps.historyFile ? usageHistory.createHistoryLog({ file: deps.historyFile }) : null;

  async function loadAlertState() {
    if (!deps.alertStateFile) return;
    try {
      const raw = JSON.parse(await fsp.readFile(deps.alertStateFile, 'utf8'));
      alertState = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      alertState = {};
    }
  }

  function saveAlertState() {
    if (!deps.alertStateFile) return alertSave;
    const text = JSON.stringify(alertState);
    alertSave = alertSave.then(async () => {
      await fsp.mkdir(path.dirname(deps.alertStateFile), { recursive: true });
      const tmp = deps.alertStateFile + '.tmp';
      await fsp.writeFile(tmp, text, 'utf8');
      await fsp.rename(tmp, deps.alertStateFile);
    }).catch(() => {});
    return alertSave;
  }

  /** Check a limits() result for crossed thresholds and show what it finds. */
  function runAlerts(rows) {
    const r = alertsMod.evaluate(alertState, rows, data.accounts, data.alerts, Date.now());
    alertState = r.state;
    if (r.changed) saveAlertState();
    if (!deps.notify) return r.alerts;
    for (const a of r.alerts) {
      const account = data.accounts.find((x) => x.id === a.id);
      try {
        deps.notify({ id: a.id, ...alertsMod.alertText(a, Date.now()), icon: account ? iconFileFor(account) : null });
      } catch { /* a notification that can't be shown is not an error */ }
    }
    return r.alerts;
  }

  // Scheduled message (schedule.js): per account, the last scheduled time
  // already handled, the chat the messages go into, and the last result.
  // Saved apart from accounts.json so a send never rewrites the account list.
  let scheduleState = {};
  let scheduleSave = Promise.resolve();
  const scheduleInFlight = new Map();
  const scheduledSend = deps.scheduledSend || {
    send: (cliPath, dir, opts) => scheduledSendMod.sendMessage(cliPath, dir, opts)
  };

  async function loadScheduleState() {
    if (!deps.scheduleStateFile) return;
    try {
      const raw = JSON.parse(await fsp.readFile(deps.scheduleStateFile, 'utf8'));
      scheduleState = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      scheduleState = {};
    }
  }

  function saveScheduleState() {
    if (!deps.scheduleStateFile) return scheduleSave;
    const text = JSON.stringify(scheduleState);
    scheduleSave = scheduleSave.then(async () => {
      await fsp.mkdir(path.dirname(deps.scheduleStateFile), { recursive: true });
      const tmp = deps.scheduleStateFile + '.tmp';
      await fsp.writeFile(tmp, text, 'utf8');
      await fsp.rename(tmp, deps.scheduleStateFile);
    }).catch(() => {});
    return scheduleSave;
  }

  const scheduleStateFor = (id) => {
    if (!scheduleState[id] || typeof scheduleState[id] !== 'object') scheduleState[id] = {};
    return scheduleState[id];
  };

  /**
   * Send the account's message once, into its scheduled chat (a new one when
   * that chat is gone). Never throws: the result is kept and, when it failed,
   * shown as a notification.
   */
  async function sendScheduled(a, { slot = null, manual = false } = {}) {
    const st = scheduleStateFor(a.id);
    const schedule = scheduleMod.normaliseSchedule(a.schedule);
    const dir = ccDirFor(a);
    let r;
    const found = await cli();
    if (!found) {
      r = { ok: false, reason: 'Claude Code was not found on this PC.' };
    } else if (!dir || !fs.existsSync(dir)) {
      r = { ok: false, needsSignIn: true, reason: 'Sign in to Claude Code for this account first.' };
    } else {
      const cwd = path.join(dir, 'scheduled');
      try { await fsp.mkdir(cwd, { recursive: true }); } catch { /* Claude Code says so if it matters */ }
      const existing = st.sessionId && chatsMod.findChat(dir, st.sessionId) ? st.sessionId : null;
      r = await scheduledSend.send(found.path, dir, { message: schedule.message, sessionId: existing, cwd });
      if (!r.ok && r.noChat && existing) {
        r = await scheduledSend.send(found.path, dir, { message: schedule.message, sessionId: null, cwd });
      }
    }
    if (r.sessionId) st.sessionId = r.sessionId;
    st.last = { at: Date.now(), ok: r.ok === true, reason: r.ok ? null : String(r.reason || 'Not sent.'), slot, manual };
    await saveScheduleState();
    if (!r.ok && !manual && deps.notify) {
      try {
        deps.notify({
          id: a.id,
          title: `${a.label}: scheduled message not sent`,
          body: String(r.reason || 'Not sent.'),
          icon: iconFileFor(a)
        });
      } catch { /* a notification that can't be shown is not an error */ }
    }
    return r;
  }

  // Start with the computer. The choice is kept in accounts.json; at every
  // start it is applied again, so a portable .exe that was moved registers its
  // new place instead of leaving a Run entry that points nowhere.
  function loginItemState() {
    try { return deps.loginItem.get() || {}; } catch { return {}; }
  }

  async function syncLoginItem() {
    if (!deps.loginItem) return;
    // 2.8.3 kept no record of the choice: adopt what the system has.
    if (typeof data.openAtLogin !== 'boolean') {
      if (loginItemState().on !== true) return;
      data.openAtLogin = true;
      await persist();
    }
    if (data.openAtLogin === true) {
      try { deps.loginItem.set(true); } catch { /* shown as off next time it's read */ }
    }
  }

  function scheduleView(a) {
    const schedule = scheduleMod.normaliseSchedule(a.schedule);
    const st = scheduleState[a.id] || {};
    return {
      schedule,
      last: st.last || null,
      next: scheduleMod.nextSlot(schedule, Date.now()),
      sending: scheduleInFlight.has(a.id)
    };
  }

  async function loadStorageCache() {
    if (!deps.storageCacheFile) return;
    try {
      storageCache = JSON.parse(await fsp.readFile(deps.storageCacheFile, 'utf8'));
    } catch {
      storageCache = {};
    }
  }

  async function saveStorageCache() {
    if (!deps.storageCacheFile) return;
    try {
      await fsp.mkdir(path.dirname(deps.storageCacheFile), { recursive: true });
      const tmp = deps.storageCacheFile + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(storageCache), 'utf8');
      await fsp.rename(tmp, deps.storageCacheFile);
    } catch {
      // a cache write failure must never break the feature
    }
  }

  async function saveUsageCache() {
    if (!deps.usageCacheFile || !usageCacheDirty) return;
    try {
      await fsp.mkdir(path.dirname(deps.usageCacheFile), { recursive: true });
      const tmp = deps.usageCacheFile + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify({ __v: SUMMARY_VERSION, files: usageCache }), 'utf8');
      await fsp.rename(tmp, deps.usageCacheFile);
      usageCacheDirty = false;
    } catch {
      // the cache is an optimisation; failing to write it must never break usage
    }
  }

  const find = (id) => {
    const a = data.accounts.find((x) => x.id === id);
    if (!a) throw err('unknown_account', 'That account is no longer in the list.');
    return a;
  };

  // Where the account's desktop shortcut is (or would be).
  function shortcutPathFor(a) {
    return path.join(deps.desktopDir, (deps.shortcutFileName || shortcutName)(a.label));
  }

  async function makeShortcutFor(a, iconFile) {
    await fsp.mkdir(deps.desktopDir, { recursive: true });
    // A .lnk on Windows; a tiny .app on a Mac (see mac.js).
    return (deps.makeShortcut || createShortcut)({
      shell: deps.shellImpl,
      desktopDir: deps.desktopDir,
      exePath: deps.appExePath,
      account: a,
      argsPrefix: deps.shortcutArgsPrefix || '',
      iconFile
    });
  }

  /**
   * Save the account's icon as .ico (Windows) or .icns (Mac) in Multi-Claude's
   * own data folder and return its path. Each write gets a new file name, so
   * Windows' icon cache can't keep showing the old colour; older ones go.
   */
  async function writeIcon(a, iconPng, iconSmall) {
    const png = icons.pngFromDataUrl(iconPng);
    const small = icons.smallPngsFromDataUrls(iconSmall);
    const format = deps.iconFormat === 'icns' ? 'icns' : 'ico';
    const bytes = format === 'icns' ? icons.pngToIcns(png) : icons.pngToIco([png, ...small]);
    const dir = deps.iconsDir;
    if (!dir) throw err('no_icons_dir', 'Icons cannot be saved here.');
    await fsp.mkdir(dir, { recursive: true });
    // Named by content: the same icon keeps its path (nothing pointing at it
    // changes), and a new colour or letter gets a new name, so Windows' icon
    // cache can't keep showing the old one.
    const hash = crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 12);
    const name = `${a.id}-${hash}.${format}`;
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) await fsp.writeFile(file, bytes);
    let old = [];
    try { old = (await fsp.readdir(dir)).filter((n) => n.startsWith(`${a.id}-`) && n !== name); } catch { /* none */ }
    for (const n of old) await fsp.rm(path.join(dir, n), { force: true });
    iconFiles.set(a.id, file);
    return file;
  }

  /** The account's current icon file, or null if none has been drawn yet. */
  function iconFileFor(a) {
    const known = iconFiles.get(a.id);
    if (known && fs.existsSync(known)) return known;
    const ext = deps.iconFormat === 'icns' ? '.icns' : '.ico';
    try {
      const n = fs.readdirSync(deps.iconsDir || '').find((x) => x.startsWith(`${a.id}-`) && x.endsWith(ext));
      if (n) {
        iconFiles.set(a.id, path.join(deps.iconsDir, n));
        return iconFiles.get(a.id);
      }
    } catch { /* no icons folder yet */ }
    return null;
  }

  const sleep = (ms) => (deps.sleep || ((m) => new Promise((res) => setTimeout(res, m))))(ms);

  function taskbarOn() {
    return !!deps.taskbar && data.taskbarGroups !== false;
  }

  /**
   * What to set on the account's windows and tray icon, or null (no icon
   * yet). The default account gets its tray icon only.
   */
  function taskbarItem(a) {
    if (!a) return null;
    const iconFile = iconFileFor(a);
    if (!iconFile) return null;
    if (a.kind === 'default') return taskbarMod.trayItemFor(a, { iconFile });
    return taskbarMod.itemFor(a, {
      exePath: deps.appExePath, argsPrefix: deps.shortcutArgsPrefix || '', iconFile
    });
  }

  /**
   * Apply the taskbar properties to these accounts' windows (one PowerShell
   * run, queued after any other). Resolves to the ids whose windows were found.
   */
  function applyTaskbar(accounts) {
    const list = accounts.filter((a) => taskbarItem(a));
    if (!taskbarOn() || list.length === 0) return Promise.resolve([]);
    for (const a of list) taskbarPending.add(a.id);
    const run = taskbarQueue.then(async () => {
      const items = list.map(taskbarItem).filter(Boolean);
      const r = await deps.taskbar.apply(items);
      const found = [];
      for (const a of list) {
        taskbarPending.delete(a.id);
        const res = r.results.find((x) => P.samePath(x.dir, a.dir));
        const done = res && (a.kind === 'default' ? res.tray > 0 : res.windows > 0);
        if (done) { taskbarDone.add(a.id); found.push(a.id); } else taskbarDone.delete(a.id);
      }
      return found;
    }).catch(() => {
      for (const a of list) taskbarPending.delete(a.id);
      return [];
    });
    taskbarQueue = run;
    return run;
  }

  /** After a launch the window takes a few seconds to appear: try a few times. */
  async function applyTaskbarSoon(a, delays) {
    for (const ms of delays) {
      await sleep(ms);
      if (!taskbarOn()) return;
      const found = await applyTaskbar([a]);
      if (found.includes(a.id)) return;
    }
  }

  // Re-resolves claude.exe whenever the remembered path has gone stale, which
  // is what happens every time the Store build updates itself.
  async function exe() {
    const resolved = await locator.resolve(data.exePath);
    if (!resolved) {
      throw err('no_exe', 'Could not find claude.exe. Use "Locate claude.exe…" to point at it.');
    }
    if (resolved !== data.exePath) {
      data.exePath = resolved;
      await persist();
    }
    return resolved;
  }

  return {
    async init() {
      const { data: loaded, recoveredFrom } = await store.load(deps.configFile);
      data = loaded;

      if (data.accounts.length === 0) {
        const now = () => new Date().toISOString();
        data.accounts.push({
          id: profiles.newId(), label: 'Default', kind: 'default',
          dir: deps.defaultProfileDir, createdAt: now()
        });

        // Adopt an existing Claude_Work profile folder, in place.
        const work = path.join(deps.userProfile, 'Claude_Work');
        if (fs.existsSync(work)) {
          data.accounts.push({
            id: profiles.newId(), label: 'Work', kind: 'imported',
            dir: work, createdAt: now()
          });
        }
        await persist();
      }

      // Every account has a colour; ones made before colours existed get one now.
      if (colors.assignMissingColors(data.accounts)) await persist();

      await fsp.mkdir(deps.profilesRoot, { recursive: true });
      await loadUsageCache();
      await loadStorageCache();
      await loadAlertState();
      await loadScheduleState();
      await syncLoginItem();
      return { recoveredFrom };
    },

    async list() {
      // Which Claude account each profile is signed in to, as a fingerprint
      // only (account-check.js). The first one seen is remembered as its own.
      const current = new Map();
      for (const a of data.accounts) {
        const key = fs.existsSync(a.dir) ? (deps.desktopAccountKey || readDesktopAccountKey)(a.dir) : null;
        if (key) current.set(a.id, key);
      }
      if (accountCheck.bindNewAccounts(data.accounts, current)) await persist();
      const states = accountCheck.accountStates(data.accounts, current);
      const labelOf = new Map(data.accounts.map((a) => [a.id, a.label]));

      return data.accounts.map((a) => {
        const exists = fs.existsSync(a.dir);
        // Whether the account's own Claude window is signed in: true, false,
        // or null when it can't be told. See desktop-signin.js.
        const signedIn = exists ? (deps.desktopSignIn || readDesktopSignIn)(a.dir) : null;
        const st = states.get(a.id);
        // The fingerprint stays in the main process.
        const { accountKey, ...rest } = a;
        void accountKey;
        return {
          ...rest,
          exists,
          signedIn,
          accountCheck: {
            kind: st.kind,
            sharedWith: st.sharedWith.map((id) => ({ id, label: labelOf.get(id) }))
          }
        };
      });
    },

    /**
     * The profile is now signed in to a different account than before, and
     * the user wants to keep it: that account becomes its own from now on.
     */
    async acceptAccount({ id }) {
      const a = find(id);
      const key = fs.existsSync(a.dir) ? (deps.desktopAccountKey || readDesktopAccountKey)(a.dir) : null;
      if (!key) throw err('not_signed_in', "This account's Claude window isn't signed in.");
      a.accountKey = key;
      await persist();
      return { ok: true };
    },

    async add({ label }) {
      const clean = String(label || '').trim();
      if (clean === '') throw err('bad_label', 'Give the account a name.');

      const taken = new Set(data.accounts.map((a) => path.basename(a.dir).toLowerCase()));
      const slug = profiles.uniqueSlug(profiles.slugify(clean), taken);
      const dir = path.join(deps.profilesRoot, slug);
      await fsp.mkdir(dir, { recursive: true });

      const account = {
        id: profiles.newId(), label: clean, kind: 'managed',
        dir, createdAt: new Date().toISOString(),
        color: colors.pickColor(data.accounts)
      };
      data.accounts.push(account);
      await persist();

      // Not launched: Claude opens only when the user clicks Launch, signed
      // out the first time, and they log in inside its own window.
      return account;
    },

    /**
     * Mark an account as on Claude's free plan, or not. Claude Code only signs
     * in Pro, Max and Ultra (and Team/Enterprise) accounts, so a free one can
     * never show usage limits; marked free, it stops asking to connect.
     */
    async setFreePlan({ id, free }) {
      const a = find(id);
      if (free) a.freePlan = true;
      else delete a.freePlan;
      authCache.delete(id);
      planCache.delete(id);
      planHalted.delete(id);
      await persist();
      return { ok: true, freePlan: a.freePlan === true };
    },

    async rename({ id, label }) {
      const clean = String(label || '').trim();
      if (clean === '') throw err('bad_label', 'Give the account a name.');
      const a = find(id);
      a.label = clean; // the folder on disk is deliberately never renamed
      await persist();
      return a;
    },

    async launch({ id }) {
      const account = find(id);
      deps.launcher.launch(await exe(), account);
      // Its own taskbar button and tray icon once its window is up (not awaited).
      if (taskbarOn()) {
        taskbarDone.delete(account.id);
        lastTaskbarRun = applyTaskbarSoon(account, deps.taskbarDelays || [1500, 4000, 9000, 20000]);
      }
      return { ok: true };
    },

    /**
     * Bring a running account's window to the front, from the tray or
     * minimised. Not a new session, so nothing is added to the history.
     */
    async show({ id }) {
      const account = find(id);
      const launcher = deps.launcher;
      (launcher.show || launcher.launch)(await exe(), account);
      if (taskbarOn() && !taskbarDone.has(account.id)) {
        lastTaskbarRun = applyTaskbarSoon(account, deps.taskbarDelays || [0, 1500, 5000]);
      }
      return { ok: true };
    },

    /** Settings that aren't about one account. */
    settings() {
      return {
        taskbarGroups: data.taskbarGroups !== false,
        taskbarSupported: !!deps.taskbar,
        alerts: alertsMod.normaliseSettings(data.alerts),
        alertsSupported: !!deps.notify,
        closeToTray: data.closeToTray !== false,
        traySupported: deps.traySupported === true,
        openAtLoginSupported: !!deps.loginItem,
        openAtLogin: !!deps.loginItem && data.openAtLogin === true,
        // On, but switched off in Windows' own Startup apps list.
        openAtLoginBlocked: !!deps.loginItem && data.openAtLogin === true && loginItemState().blocked === true
      };
    },

    /** Start Multi-Claude, hidden in the tray, when the user signs in to Windows. */
    async setOpenAtLogin({ on }) {
      if (!deps.loginItem) throw err('unsupported', 'Starting with the computer is not available here.');
      deps.loginItem.set(!!on);
      data.openAtLogin = !!on;
      await persist();
      return this.settings();
    },

    /** Keep Multi-Claude running in the tray when its window is closed. */
    async setCloseToTray({ on }) {
      data.closeToTray = !!on;
      await persist();
      return this.settings();
    },

    /**
     * True the first time only: the window was closed to the tray, so the user
     * is told once where Multi-Claude went.
     */
    async trayNoticeOnce() {
      if (data.trayNoticeShown === true) return false;
      data.trayNoticeShown = true;
      await persist();
      return true;
    },

    /**
     * What the tray menu shows: the accounts, which are running (null until a
     * scan has worked), and the figures already known. Starts no process.
     */
    async trayData() {
      const res = await this.limits({ cachedOnly: true });
      return {
        accounts: data.accounts.map((a) => ({ id: a.id, label: a.label, kind: a.kind, exists: fs.existsSync(a.dir) })),
        running: runningKnown ? new Set(lastRunning) : null,
        rows: new Map(res.accounts.map((r) => [r.id, r]))
      };
    },

    /** Limit alerts on or off, which thresholds, and the reset alert. */
    async setAlerts(p = {}) {
      const cur = alertsMod.normaliseSettings(data.alerts);
      data.alerts = alertsMod.normaliseSettings({
        on: 'on' in p ? !!p.on : cur.on,
        thresholds: Array.isArray(p.thresholds) ? p.thresholds : cur.thresholds,
        reset: 'reset' in p ? !!p.reset : cur.reset
      });
      await persist();
      return this.settings();
    },

    /** Keep one account quiet. Its figures are still followed. */
    async setMuteAlerts({ id, mute }) {
      const a = find(id);
      if (mute) a.muteAlerts = true;
      else delete a.muteAlerts;
      await persist();
      return { ok: true, muteAlerts: a.muteAlerts === true };
    },

    /** Show a sample notification, so the user can see alerts reach them. */
    testAlert() {
      if (!deps.notify) throw err('unsupported', 'Notifications are not available here.');
      deps.notify({ id: null, title: 'Multi-Claude: test alert', body: 'Limit alerts will look like this.', icon: null });
      return { ok: true };
    },

    /**
     * The background check, run on a timer while Multi-Claude is open (also
     * in the tray): which accounts are running, then limit alerts and usage
     * history readings. The limits part is skipped when the screen just
     * fetched them anyway.
     */
    async backgroundTick() {
      // Which accounts are running, for the tray and the activity history:
      // the screen's own scans stop while the window is hidden.
      try { await this.scan(); } catch { /* the next tick tries again */ }
      // Claude can set its tray icon again (and Explorer restarts reset it):
      // put the account icons back on every running account.
      if (taskbarOn()) {
        const running = data.accounts.filter((a) => lastRunning.has(a.id) && !taskbarPending.has(a.id));
        if (running.length > 0) lastTaskbarRun = applyTaskbar(running);
      }
      if (Date.now() - lastLimitsAt < ALERT_FRESH_MS) return { ran: false };
      await this.limits({});
      return { ran: true };
    },

    /**
     * One account's usage over the last `days` days, for the chart on its
     * page: Claude's own samples plus Multi-Claude's readings.
     * See usage-history.js.
     */
    async usageHistory({ id, days = 7 }) {
      const a = find(id);
      const claude = fs.existsSync(a.dir) ? (deps.desktopSamples || readDesktopSamples)(a.dir) : [];
      const own = historyLog ? await historyLog.read(id) : [];
      return usageHistory.buildHistory({ claude, own }, { days: Number(days) || 7, now: Date.now() });
    },

    /**
     * Turn the per-account taskbar buttons on or off. Off clears Multi-Claude's
     * properties from the running accounts' windows; they go back into
     * Claude's group the next time each window is shown.
     */
    async setTaskbarGroups({ on }) {
      data.taskbarGroups = !!on;
      await persist();
      const running = data.accounts.filter((a) => lastRunning.has(a.id));
      taskbarDone.clear();
      if (deps.taskbar && running.length > 0) {
        if (on) lastTaskbarRun = applyTaskbar(running);
        else {
          const list = running.map((a) => ({ dir: a.dir, isDefault: a.kind === 'default' }));
          lastTaskbarRun = taskbarQueue = taskbarQueue.then(() => deps.taskbar.clear(list)).catch(() => null);
        }
      }
      return this.settings();
    },

    /**
     * Save the account's icon (drawn by the renderer in its colour and letter)
     * so its taskbar button and shortcut can use it. When it changed, the
     * running window's button and an existing desktop shortcut follow.
     */
    async saveIcon({ id, iconPng, iconSmall }) {
      const a = find(id);
      const before = iconFileFor(a);
      const file = await writeIcon(a, iconPng, iconSmall);
      const changed = file !== before;
      let shortcutUpdated = false;
      if (changed && before && fs.existsSync(shortcutPathFor(a))) {
        await makeShortcutFor(a, file);
        shortcutUpdated = true;
      }
      if (changed && lastRunning.has(a.id)) {
        taskbarDone.delete(a.id);
        lastTaskbarRun = applyTaskbar([a]);
      }
      return { ok: true, changed, shortcutUpdated };
    },

    /**
     * Quit a running profile — a force-kill of that one instance's process tree
     * (see closer.js for why a graceful close cannot work). The caller must have
     * confirmed with the user first: anything running inside it stops.
     *
     * Waits for the scan to agree the instance is gone, so the answer is what
     * actually happened rather than what was attempted.
     * Returns { closed, stillRunning }; closed:0 means it was not running.
     */
    async closeAccount({ id }) {
      const account = find(id);
      if (!deps.closer) throw err('unsupported', 'Closing is not available here.');

      const r = await deps.closer.close(account.dir);
      if (r.closed === 0) return { closed: 0, stillRunning: false };

      const target = P.normalizeDir(account.dir);
      const sleep = deps.sleep || ((ms) => new Promise((res) => setTimeout(res, ms)));
      let stillRunning = true;

      for (let i = 0; i < 8 && stillRunning; i++) {
        await sleep(i === 0 ? 300 : 500);
        const { dirs, ok } = await scanner.scan();
        if (!ok) continue; // a failed scan proves nothing either way
        const set = new Set(dirs.map(P.normalizeDir).filter(Boolean));
        stillRunning = set.has(target);
        if (activity) {
          try {
            await activity.record(
              data.accounts.filter((a) => set.has(P.normalizeDir(a.dir))).map((a) => a.id)
            );
          } catch { /* best effort */ }
        }
      }

      return { closed: r.closed, stillRunning };
    },

    async remove({ id, confirmLabel, unlockOutsideRoot }) {
      const account = find(id);
      const { dirs } = await scanner.scan();

      await deleter.removeProfile({
        account,
        runningDirs: dirs,
        confirmLabel,
        unlockOutsideRoot: unlockOutsideRoot === true,
        profilesRoot: deps.profilesRoot,
        userProfile: deps.userProfile
      });

      // A sign-in still running for it would keep a hidden Claude Code alive.
      try { logins.cancel(id); } catch { /* nothing running */ }
      // The account's Claude Code sign-in goes with it. Guarded so it can only
      // ever delete a folder inside Multi-Claude's own cc root.
      const cc = ccDirFor(account);
      if (cc && P.isInside(cc, deps.ccRoot)) {
        try { await fsp.rm(cc, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      // If VS Code was using this account, it would now point at a deleted
      // folder and look signed out. Take the block out instead, so VS Code
      // falls back to the plain ~/.claude. Best effort: the account is gone
      // either way, and a settings problem must not undo that.
      if (cc && deps.vscodeSettingsFile) {
        await vscodeSerially(async () => {
          const file = deps.vscodeSettingsFile;
          const text = await fsp.readFile(file, 'utf8');
          const pointed = vscodeSettings.readManaged(text);
          if (pointed && path.resolve(pointed).toLowerCase() === path.resolve(cc).toLowerCase()) {
            await writeVsCodeSettings(file, text, vscodeSettings.removeManaged(text));
          }
        }).catch(() => {});
      }
      authCache.delete(id);
      planCache.delete(id);
      planHalted.delete(id);
      if (historyLog) await historyLog.forget(id).catch(() => {});
      if (scheduleState[id]) { delete scheduleState[id]; await saveScheduleState(); }

      data.accounts = data.accounts.filter((x) => x.id !== id);
      await persist();
      return { ok: true };
    },

    /** Drops the entry from the list. Never touches the filesystem. */
    async forget({ id }) {
      find(id);
      if (scheduleState[id]) { delete scheduleState[id]; await saveScheduleState(); }
      data.accounts = data.accounts.filter((x) => x.id !== id);
      await persist();
      return { ok: true };
    },

    /**
     * Open Gmail in the browser, for the email sign-in code. The address is
     * fixed here: the renderer cannot ask for any other page.
     */
    async openGmail() {
      await deps.shellImpl.openExternal(GMAIL_URL);
      return { ok: true };
    },

    /**
     * iconPng: the account's icon as a PNG data URL, drawn by the renderer in
     * the account's colour. Optional: without it the shortcut uses
     * Multi-Claude's own icon.
     */
    async createShortcut({ id, iconPng, iconSmall }) {
      const a = find(id);
      const iconFile = iconPng ? await writeIcon(a, iconPng, iconSmall) : null;
      return { path: await makeShortcutFor(a, iconFile) };
    },

    /**
     * Change an account's colour. If its desktop shortcut exists, it is
     * written again with the new icon so the colour follows it there too.
     */
    async setColor({ id, color, iconPng, iconSmall }) {
      const a = find(id);
      if (!colors.isPaletteColor(color)) throw err('bad_color', 'Pick one of the colours shown.');
      a.color = color.toLowerCase();
      await persist();

      let shortcutUpdated = false;
      if (iconPng) {
        const file = await writeIcon(a, iconPng, iconSmall);
        if (fs.existsSync(shortcutPathFor(a))) {
          await makeShortcutFor(a, file);
          shortcutUpdated = true;
        }
        if (lastRunning.has(a.id)) {
          taskbarDone.delete(a.id);
          lastTaskbarRun = applyTaskbar([a]);
        }
      }
      return { ok: true, color: a.color, shortcutUpdated };
    },

    async setExePath(p) {
      data.exePath = p;
      await persist();
      return { ok: true };
    },

    async scan() {
      const { dirs, ok } = await scanner.scan();
      const set = new Set(dirs.map(P.normalizeDir).filter(Boolean));
      const running = data.accounts
        .filter((a) => set.has(P.normalizeDir(a.dir)))
        .map((a) => a.id);

      // Only record when the scan actually succeeded. A failed scan returns an
      // empty set, and treating that as "everything stopped" would write a
      // stream of false stop events into the activity log.
      if (ok && activity) {
        try { await activity.record(running); } catch { /* logging is best effort */ }
      }

      if (ok) {
        runningKnown = true;
        lastRunning = new Set(running);
        for (const id of [...taskbarDone]) if (!lastRunning.has(id)) taskbarDone.delete(id);
        // Accounts started outside Multi-Claude (a shortcut, a script), or whose
        // window wasn't up yet last time, get their taskbar button now.
        const todo = data.accounts.filter((a) => lastRunning.has(a.id)
          && !taskbarDone.has(a.id) && !taskbarPending.has(a.id));
        if (taskbarOn() && todo.length > 0) lastTaskbarRun = applyTaskbar(todo);
      }

      return { running, ok };
    },

    /** Token and cost metadata from Claude Code's session logs. */
    async usage({ days = 30 } = {}) {
      if (!deps.claudeProjectsRoot) {
        throw err('no_usage_source', 'Claude Code session logs were not found on this machine.');
      }
      const r = await scanUsage({ projectsRoot: deps.claudeProjectsRoot, cache: usageCache });
      if (r.parsed > 0) usageCacheDirty = true;
      usageCache = r.cache;
      saveUsageCache(); // deliberately not awaited: the answer should not wait on disk

      return {
        ...buildDashboard(r.sessions, { days }),
        scan: { files: r.files, parsed: r.parsed, reused: r.reused }
      };
    },

    /**
     * Identity of the account Claude Code is signed in as. One account only —
     * see account-info.js for why there is no per-profile equivalent.
     */
    async accountInfo() {
      if (!deps.claudeConfigFile) {
        return { available: false, reason: 'Claude Code config path not configured.' };
      }
      return readAccountInfo(deps.claudeConfigFile);
    },

    /**
     * Each account's real Session (5hr) / Weekly (7 day) limits, as recorded by
     * that account's own Claude Code status line. See limits.js.
     */
    async limits({ force = false, cachedOnly = false, maxAgeMs = null } = {}) {
      const found = await cli();
      const now = Date.now();
      // How old a cached answer may be: none on Refresh, maxAgeMs when a page
      // is opened, the usual cache times otherwise.
      const fresh = (hit, ttl) => !force && hit && now - hit.at < (maxAgeMs === null ? ttl : maxAgeMs);

      const rows = await Promise.all(data.accounts.map(async (a) => {
        // A free Claude plan can't sign in to Claude Code, so there is nothing
        // to ask: no process is started for it.
        // What the account's own Claude window last recorded: shown when no
        // live report is available, so limits need no second sign-in.
        const desktop = fs.existsSync(a.dir) ? (deps.desktopUsage || readDesktopUsage)(a.dir) : null;
        if (a.freePlan === true) {
          return { id: a.id, label: a.label, freePlan: true, connected: false, auth: { loggedIn: false }, plan: null, limits: null, desktop };
        }
        const dir = ccDirFor(a);
        const connected = !!dir && fs.existsSync(dir);
        let auth = { loggedIn: false };

        if (connected && found) {
          const hit = authCache.get(a.id);
          if (cachedOnly) {
            // Instant answer for first paint: no process is started.
            auth = hit ? hit.auth : { loggedIn: false, pending: true };
          } else if (fresh(hit, AUTH_TTL_MS)) {
            auth = hit.auth;
          } else {
            auth = await once(authInFlight, a.id, async () => {
              const v = await ccCli.authStatus(found.path, dir);
              authCache.set(a.id, { at: Date.now(), auth: v });
              return v;
            });
          }
        }

        // Primary source: Claude Code's own /usage report, fetched with no
        // window and no model call. Fallback: whatever the status line last
        // recorded, if the account was ever used in Claude Code.
        let plan = null;
        if (connected && found && auth.loggedIn) {
          const hit = planCache.get(a.id);
          if (cachedOnly) {
            plan = hit ? hit.value : null;
          } else if (fresh(hit, PLAN_TTL_MS)) {
            plan = hit.value;
          } else if (!force && planHalted.has(a.id)) {
            plan = hit ? hit.value : { ok: false, reachedModel: true, reason: 'Paused: Claude Code answered /usage with the model.' };
          } else {
            plan = await once(planInFlight, a.id, async () => {
              const v = await ccUsage.fetch(found.path, dir);
              v.fetchedAt = Date.now();
              planCache.set(a.id, { at: v.fetchedAt, value: v });
              if (v.reachedModel) planHalted.add(a.id);
              if (v.needsSignIn) authCache.delete(a.id);
              return v;
            });
          }
        }

        const lim = connected ? await limitsMod.readLimits(path.join(dir, LIMITS_FILE), now) : null;
        return { id: a.id, label: a.label, connected, auth, plan, limits: lim, desktop };
      }));

      // A real fetch (not the instant first paint) is checked for alerts, and
      // its live figures go into the usage history. A cached report has the
      // same fetch time, so it is never kept twice.
      if (!cachedOnly) {
        lastLimitsAt = Date.now();
        try { runAlerts(rows); } catch { /* alerts never break the limits view */ }
        if (historyLog) {
          for (const r of rows) {
            const reading = usageHistory.liveReading(r);
            if (reading) await historyLog.record(r.id, reading).catch(() => false);
          }
        }
      }

      return {
        cli: found ? { version: found.version.join('.') } : null,
        accounts: rows
      };
    },

    /**
     * Start Anthropic's own sign-in for this account, with no terminal window.
     * The CLI opens the browser; the UI polls loginStatus and can pass a pasted
     * code through loginSubmit. See cc-login.js.
     */
    async connectAccount({ id }) {
      const a = find(id);
      const found = await requireCli();
      const dir = await prepareCcDir(a);
      authCache.delete(id);
      return logins.start(id, { cliPath: found.path, configDir: dir });
    },

    async loginStatus({ id }) {
      find(id);
      const st = logins.status(id);
      if (st.state === 'done') {
        // Next limits() re-asks the CLI and fetches a fresh report.
        authCache.delete(id);
        planCache.delete(id);
        planHalted.delete(id);
      }
      return st;
    },

    async loginSubmit({ id, code }) {
      find(id);
      return logins.submit(id, code);
    },

    async loginCancel({ id }) {
      return logins.cancel(id);
    },

    async loginOpenPage({ id }) {
      find(id);
      return logins.openPage(id);
    },

    /**
     * Download Anthropic's Claude Code into Multi-Claude's own folder, for a PC
     * that has none. Not awaited by the caller: the UI polls ccInstallStatus.
     */
    ccInstallStart() {
      if (!deps.ccInstaller) throw err('unsupported', 'Downloading Claude Code is not available here.');
      deps.ccInstaller.start().catch(() => {});
      return deps.ccInstaller.status();
    },

    ccInstallStatus() {
      return deps.ccInstaller ? deps.ccInstaller.status() : { state: 'idle' };
    },

    /** Open an interactive Claude Code session as this account. */
    async openClaudeCode({ id }) {
      const a = find(id);
      const found = await requireCli();
      const dir = await prepareCcDir(a);
      ccCli.openTerminal(found.path, dir, [], { title: `Claude Code: ${a.label}` });
      return { ok: true };
    },

    // ---- chats (Copy a chat to another account) -----------------------------
    // For a Claude Code chat started in the wrong account: copy it, by hand,
    // to another account and continue it there. Nothing here looks at usage.

    /**
     * This account's Claude Code chats, newest first, each tagged with its
     * source: 'account' (the account's own folder), 'home' (all of ~/.claude,
     * for the Default account only) or 'desktop' (the ~/.claude chats this
     * account's own Claude Desktop Code tab lists).
     */
    async listChats({ id }) {
      const a = find(id);
      const out = [];
      for (const s of chatSources(a)) {
        if (s.source === 'account') {
          for (const c of chatsMod.listChats(s.dir, { isAlive: deps.isAlive })) out.push({ ...c, source: s.source });
          continue;
        }
        // ~/.claude: Claude Desktop keeps a Code-tab chat's real title in the
        // profile's own list, so that title wins.
        const mine = chatsMod.desktopChats(a.dir);
        if (s.own && mine.size === 0) continue;
        const opts = { isAlive: deps.isAlive, ...(s.own ? { only: new Set(mine.keys()) } : {}) };
        // A shared chat: one this account's Code tab lists and another
        // account's Code tab lists too (the same conversation in ~/.claude).
        const others = data.accounts.filter((o) => o.id !== a.id && o.dir)
          .map((o) => ({ id: o.id, label: o.label, chats: chatsMod.desktopChats(o.dir) }));
        for (const c of chatsMod.listChats(s.dir, opts)) {
          const key = c.id.toLowerCase();
          const d = mine.get(key);
          // remoteControl: true/false for this account's own Code-tab chats,
          // null where it is not known (other chats in ~/.claude).
          const sharers = d ? others.filter((o) => o.chats.has(key)) : [];
          // Behind: another account used this shared chat after this account
          // last did, so this account's open window shows an old copy of it.
          const myLast = Math.max(d ? d.lastActivityAt : 0, usedHereAt.get(`${a.id}:${key}`) || 0);
          const theirLast = Math.max(0, ...sharers.map((o) => o.chats.get(key).lastActivityAt));
          out.push({
            ...c, title: (d && d.title) || c.title, source: s.source,
            remoteControl: d ? d.remoteControl : null,
            sharedWith: sharers.map((o) => ({ id: o.id, label: o.label })),
            behind: sharers.length > 0 && theirLast > myLast + BEHIND_SLACK_MS
          });
        }
      }
      out.sort((x, y) => y.lastUsed - x.lastUsed);
      return out;
    },

    /**
     * Copy one chat to another account, then open a terminal there that
     * continues it in the chat's own project folder.
     * mode: 'copy' (keep the original), 'move' (remove it after a good copy),
     * or 'new' (copy under a new chat id, when the target already has one).
     */
    async copyChat({ fromId, toId, chatId, mode = 'copy', source = 'account', open = true }) {
      const a = find(fromId);
      const b = find(toId);
      if (a.id === b.id) throw err('same_account', 'Pick a different account to copy to.');
      if (!['copy', 'move', 'new'].includes(mode)) throw err('bad_mode', 'Unknown copy mode.');
      const fromDir = chatSourceDir(a, source, chatId);

      const found = await requireCli();
      // Check the sign-in before touching the target at all: an account
      // that was never signed in to Claude Code has no folder, and refusing
      // must not leave one behind.
      const notSignedIn = () => err('not_signed_in',
        `${b.label} isn't signed in to Claude Code yet. Sign it in from its page, then copy again.`);
      const targetDir = ccDirFor(b);
      if (!targetDir || !fs.existsSync(targetDir)) throw notSignedIn();
      const auth = await ccCli.authStatus(found.path, targetDir);
      if (!auth || !auth.loggedIn) throw notSignedIn();
      const toDir = await prepareCcDir(b);

      const r = await chatsMod.copyChat({
        fromDir, toDir, id: chatId,
        move: mode === 'move',
        newId: mode === 'new' ? crypto.randomUUID() : null,
        isAlive: deps.isAlive
      });
      if (open) ccCli.openTerminal(found.path, toDir, ['--resume', r.id], { title: `Claude Code: ${b.label}`, cwd: r.cwd });
      return r;
    },

    /**
     * Copy one chat so it shows in another account's Claude Desktop Code tab
     * (copying a chat, phase 2). The transcript is copied inside ~/.claude, where
     * every Claude profile's Code tab keeps them, under a new chat id; then
     * one entry is added to that profile's Code-tab list. Only while that
     * account's Claude window is closed, since Claude Desktop reads the list
     * at start and writes it back.
     */
    async copyChatToDesktop({ fromId, toId, chatId, source = 'account' }) {
      const a = find(fromId);
      const b = find(toId);
      if (a.id === b.id) throw err('same_account', 'Pick a different account to copy to.');
      const fromDir = chatSourceDir(a, source, chatId);
      const home = deps.homeClaudeDir;
      if (!home) throw err('unsupported', 'Claude Desktop chats are not available here.');
      if (!b.dir || !fs.existsSync(b.dir)) throw err('missing', `${b.label}'s Claude profile folder is missing.`);
      needCodeTab(b);

      const { dirs, ok } = await scanner.scan();
      if (!ok) throw err('scan_failed', "Couldn't check whether its Claude window is open. Try again.");
      const target = P.normalizeDir(b.dir);
      if (dirs.map(P.normalizeDir).includes(target)) {
        throw err('window_open', `Close ${b.label}'s Claude window first, then copy again.`);
      }

      const newId = crypto.randomUUID();
      const r = await chatsMod.copyChat({ fromDir, toDir: home, id: chatId, newId, isAlive: deps.isAlive });
      try {
        await chatsMod.addDesktopEntry({
          profileDir: b.dir, cliSessionId: r.id, cwd: r.cwd, title: r.title,
          completedTurns: r.completedTurns, entryId: crypto.randomUUID()
        });
      } catch (e) {
        await chatsMod.removeChatFiles(home, r.id);
        throw e;
      }
      return { id: r.id, cwd: r.cwd, title: r.title };
    },

    /**
     * Share one chat with another account: its Claude Desktop Code tab gets
     * an entry pointing at the same conversation in ~/.claude, so both
     * accounts continue one chat. Nothing is copied. Only while that
     * account's Claude window is closed (Claude Desktop reads the list at
     * start and writes it back). The two accounts take turns: a window that
     * already has the chat loaded does not re-read it.
     */
    /**
     * Whether a chat can be added to this account's Code tab. It can only when
     * the account already has one Code-tab chat: that chat shows where Claude
     * Desktop keeps the list. Asked before anything is closed for a copy.
     */
    async codeTabReady({ id }) {
      const a = find(id);
      return { ready: !!(a.dir && fs.existsSync(a.dir) && chatsMod.newestDesktopEntry(a.dir)) };
    },

    async shareChat({ fromId, toId, chatId, source = 'desktop' }) {
      const a = find(fromId);
      const b = find(toId);
      if (a.id === b.id) throw err('same_account', 'Pick a different account to share with.');
      const home = deps.homeClaudeDir;
      if (!home || source === 'account') {
        throw err('unsupported', 'Only Claude Desktop Code-tab chats can be shared. Use Copy for this one.');
      }
      const fromDir = chatSourceDir(a, source, chatId);
      if (!b.dir || !fs.existsSync(b.dir)) throw err('missing', `${b.label}'s Claude profile folder is missing.`);

      const key = String(chatId).toLowerCase();
      const chat = chatsMod.listChats(fromDir, { isAlive: deps.isAlive, only: new Set([key]) })[0];
      if (!chat) throw err('missing', 'That chat is no longer there.');
      if (!chat.folderExists) throw err('folder_missing', "The chat's project folder is not on this PC.");
      if (chatsMod.desktopChats(b.dir).has(key)) throw err('exists', `${b.label} already has this chat.`);
      needCodeTab(b);

      const { dirs, ok } = await scanner.scan();
      if (!ok) throw err('scan_failed', "Couldn't check whether its Claude window is open. Try again.");
      if (dirs.map(P.normalizeDir).includes(P.normalizeDir(b.dir))) {
        throw err('window_open', `Close ${b.label}'s Claude window first, then share again.`);
      }

      const mine = chatsMod.desktopChats(a.dir).get(key);
      const title = (mine && mine.title) || chat.title || 'Shared chat';
      await chatsMod.addDesktopEntry({
        profileDir: b.dir, cliSessionId: chat.id, cwd: chat.cwd, title,
        completedTurns: mine ? mine.completedTurns : 0, entryId: crypto.randomUUID(),
        // Dated as the chat's last use, not now: sharing is not a message, so
        // it must not make the first account look behind.
        now: Math.round((mine && mine.lastActivityAt) || chat.lastUsed)
      });
      return { id: chat.id, cwd: chat.cwd, title };
    },

    /**
     * Note that this account's Claude window was just restarted for a shared
     * chat (Use here), so it is up to date until the other account uses it.
     */
    async usedChatHere({ id, chatId }) {
      const a = find(id);
      usedHereAt.set(`${a.id}:${String(chatId).toLowerCase()}`, Date.now());
      return { ok: true };
    },

    /**
     * Stop sharing: take the chat out of this account's Code tab. Refused
     * unless another account's Code tab still lists it, so a chat can never
     * be removed from the only place it shows. The conversation is kept.
     */
    async unshareChat({ id, chatId }) {
      const a = find(id);
      const key = String(chatId).toLowerCase();
      if (!a.dir || !chatsMod.desktopChats(a.dir).has(key)) throw err('missing', 'That chat is no longer there.');
      const elsewhere = data.accounts.some((o) => o.id !== a.id && o.dir && chatsMod.desktopChats(o.dir).has(key));
      if (!elsewhere) throw err('not_shared', 'This chat is not shared with another account.');

      const { dirs, ok } = await scanner.scan();
      if (!ok) throw err('scan_failed', "Couldn't check whether its Claude window is open. Try again.");
      if (dirs.map(P.normalizeDir).includes(P.normalizeDir(a.dir))) {
        throw err('window_open', `Close ${a.label}'s Claude window first, then stop sharing.`);
      }
      await chatsMod.removeDesktopEntry({ profileDir: a.dir, cliSessionId: chatId });
      return { ok: true };
    },

    /**
     * End the Claude Code process running one chat (asked for by the user,
     * after a confirmation), so it can be continued or copied.
     */
    async closeChat({ id, chatId, source = 'account' }) {
      const a = find(id);
      const dir = chatSourceDir(a, source, chatId);
      return chatsMod.closeChat({
        ccDir: dir, id: chatId, isAlive: deps.isAlive,
        nameOf: chatProcess.nameOf, kill: chatProcess.kill,
        ...(deps.sleep ? { sleep: deps.sleep } : {})
      });
    },

    /** Continue one of this account's chats in a terminal. */
    async resumeChat({ id, chatId, source = 'account' }) {
      const a = find(id);
      const dir = chatSourceDir(a, source, chatId);
      const chat = chatsMod.listChats(dir, { isAlive: deps.isAlive }).find((c) => c.id === chatId);
      if (!chat) throw err('missing', 'That chat is no longer there.');
      if (!chat.folderExists) throw err('folder_missing', "The chat's project folder is not on this PC.");
      const found = await requireCli();
      // ~/.claude is the user's own: never add Multi-Claude's status line there.
      if (source === 'account') await prepareCcDir(a);
      ccCli.openTerminal(found.path, dir, ['--resume', chat.id], { title: `Claude Code: ${a.label}`, cwd: chat.cwd });
      return { ok: true };
    },

    /**
     * Point VS Code's Claude Code at this account.
     *
     * The extension watches this setting and refreshes in place, so an editor
     * that is already open switches account without a new window.
     */
    async useVsCodeAccount({ id }) {
      const a = find(id);
      const file = deps.vscodeSettingsFile;
      if (!file) throw err('unsupported', 'VS Code settings are not available here.');
      return vscodeSerially(async () => {
        const ccDir = await prepareCcDir(a);

        let text = '';
        try {
          text = await fsp.readFile(file, 'utf8');
        } catch (e) {
          // Not being there is fine — we create it. Anything else means it
          // exists and cannot be read, and writing would destroy it.
          if (!e || e.code !== 'ENOENT') {
            throw err('vscode_settings', `Could not read your VS Code settings: ${e && e.message}`);
          }
        }

        // A key outside our block is the user's own. Do not fight it: in JSONC
        // the last key wins, so a second copy could silently pick the account.
        if (vscodeSettings.hasForeignKey(text)) {
          return { ok: true, switched: false, reason: 'foreign', launched: false };
        }

        await writeVsCodeSettings(file, text, vscodeSettings.writeManaged(text, ccDir));

        // An open editor picks the setting up by itself; only start one if none is.
        if (await vscode.isRunning()) return { ok: true, switched: true, launched: false };
        const exe = await vscode.find();
        if (!exe) return { ok: true, switched: true, launched: false, notFound: true };
        vscode.launch(exe);
        return { ok: true, switched: true, launched: true };
      });
    },

    /** Launch history that Multi-Claude observed itself. */
    async activity({ days = 30 } = {}) {
      if (!activity) return { accounts: [], daily: [], recent: [], observedSince: null };

      const events = await activity.read();
      const now = Date.now();
      const labels = Object.fromEntries(data.accounts.map((a) => [a.id, a.label]));
      // Every account no longer in the list counts as one: "Removed accounts".
      const sessions = buildSessions(events, now)
        .map((s) => (s.id in labels ? s : { ...s, id: REMOVED_ID }));
      const summary = summariseActivity(sessions, { days, now });
      const name = (id) => labels[id] || 'Removed accounts';

      return {
        accounts: summary.accounts.map((a) => ({ ...a, label: name(a.id) })),
        daily: summary.daily,
        // The page shows them 20 at a time.
        recent: sessions.slice(0, RECENT_MAX).map((s) => ({ ...s, label: name(s.id) })),
        sessionCount: sessions.length,
        observedSince: events.length ? Math.min(...events.map((e) => e.t)) : null
      };
    },

    /**
     * Per-profile disk usage split into vm / runtime / cache / sessions / data.
     *
     * Walking these profiles means ~23 GB across hundreds of thousands of
     * files, so results are cached on disk and reused for STORAGE_TTL_MS. The
     * Recalculate button passes force:true.
     */
    async storage({ force = false } = {}) {
      const now = Date.now();
      const out = [];
      let changed = false;

      for (const a of data.accounts) {
        const hit = storageCache[a.dir];
        if (!force && hit && now - hit.at < STORAGE_TTL_MS) {
          out.push({ id: a.id, label: a.label, kind: a.kind, dir: a.dir, ...hit.value, cached: true });
          continue;
        }
        const value = await breakdown(a.dir);
        storageCache[a.dir] = { at: now, value };
        changed = true;
        out.push({ id: a.id, label: a.label, kind: a.kind, dir: a.dir, ...value, cached: false });
      }

      if (changed) saveStorageCache(); // not awaited: the answer should not wait on disk
      return out;
    },

    async purgeCache({ id }) {
      const account = find(id);
      const { dirs } = await scanner.scan();
      return purgeCaches({ account, runningDirs: dirs });
    },

    /** Called on shutdown so an open activity session gets a real end time. */
    async shutdown() {
      try { logins.cancelAll(); } catch { /* best effort */ }
      if (activity) {
        try { await activity.closeAll(); } catch { /* best effort */ }
      }
      await saveUsageCache(); // no-ops unless a scan actually changed it
      await alertSave;
      await scheduleSave;
      if (historyLog) await historyLog.flush();
    },

    async sizes() {
      const out = {};
      for (const a of data.accounts) out[a.id] = await profiles.dirSize(a.dir);
      return out;
    },

    /** One account's scheduled message: its settings, last result and next time. */
    getSchedule({ id }) {
      return scheduleView(find(id));
    },

    /**
     * Change an account's scheduled message. Turning it on, or changing its
     * times or days, starts counting from now: a time earlier today is not
     * sent straight away.
     */
    async setSchedule({ id, ...p }) {
      const a = find(id);
      const cur = scheduleMod.normaliseSchedule(a.schedule);
      if ('message' in p && !scheduleMod.normaliseMessage(p.message)) {
        throw err('bad_message', `Type a message of up to ${scheduleMod.MAX_MESSAGE} characters that doesn't start with "-".`);
      }
      if (Array.isArray(p.times) && p.times.some((t) => !scheduleMod.normaliseTime(t))) {
        throw err('bad_time', 'Use a time like 09:00.');
      }
      if (Array.isArray(p.times) && new Set(p.times.map(scheduleMod.normaliseTime)).size > scheduleMod.MAX_TIMES) {
        throw err('too_many_times', `Up to ${scheduleMod.MAX_TIMES} times a day.`);
      }
      const next = scheduleMod.normaliseSchedule({
        on: 'on' in p ? !!p.on : cur.on,
        times: Array.isArray(p.times) ? p.times : cur.times,
        days: Array.isArray(p.days) ? p.days : cur.days,
        message: 'message' in p ? p.message : cur.message
      });
      const restart = (next.on && !cur.on)
        || JSON.stringify(next.times) !== JSON.stringify(cur.times)
        || JSON.stringify(next.days) !== JSON.stringify(cur.days);
      a.schedule = next;
      await persist();
      if (restart) {
        scheduleStateFor(a.id).lastSlot = Date.now();
        await saveScheduleState();
      }
      return scheduleView(a);
    },

    /** Send the account's message now, to try it. */
    async sendScheduledNow({ id }) {
      const a = find(id);
      const r = await once(scheduleInFlight, a.id, () => sendScheduled(a, { manual: true }));
      return { ...scheduleView(a), result: { ok: r.ok === true, reason: r.ok ? null : r.reason } };
    },

    /**
     * Called every few seconds and when the PC wakes: sends each account's
     * message when one of its times has passed. After a sleep only the latest
     * missed time is sent.
     */
    async scheduleTick() {
      const now = Date.now();
      const runs = [];
      for (const a of data.accounts) {
        const schedule = scheduleMod.normaliseSchedule(a.schedule);
        if (!schedule.on || scheduleInFlight.has(a.id)) continue;
        const st = scheduleStateFor(a.id);
        if (!Number.isFinite(st.lastSlot)) {
          // No record (a lost state file): start counting now rather than guess.
          st.lastSlot = now;
          await saveScheduleState();
          continue;
        }
        const slot = scheduleMod.dueSlot(schedule, now, st.lastSlot);
        if (slot === null) continue;
        // Marked before sending, so a slow send is never sent twice.
        st.lastSlot = slot;
        await saveScheduleState();
        runs.push(once(scheduleInFlight, a.id, () => sendScheduled(a, { slot })));
      }
      await Promise.all(runs);
      return { sent: runs.length };
    },

    _setScannerForTest(s) { scanner = s; },
    _setCloserForTest(c) { deps.closer = c; },
    _setSleepForTest(f) { deps.sleep = f; },
    _expirePlanCacheForTest() { for (const v of planCache.values()) v.at = 0; },
    _setLocatorForTest(l) { locator = l; },
    _alertSaved() { return alertSave; },
    _alertStateFileForTest() { return deps.alertStateFile; },
    _expireAlertTickForTest() { lastLimitsAt = 0; },
    /** Resolves when the last taskbar run started by a call has finished. */
    _taskbarIdle() { return Promise.resolve(lastTaskbarRun).then(() => taskbarQueue); }
  };
}

module.exports = { createService };
