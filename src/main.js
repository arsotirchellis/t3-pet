// T3 Pet: a desktop companion for T3 Code. Shows a Codex-compatible pet that reacts to T3 threads
// on this computer and on every linked environment.
const { app, BrowserWindow, ipcMain, Tray, Menu, screen, safeStorage, nativeImage, nativeTheme, shell, dialog, powerMonitor, session, systemPreferences } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const watcher = require('./watcher');
const { readT3Theme, watchT3Theme } = require('./theme');
const { listPets, hasImageMagic, ATLAS, CODEX_PETS } = require('./pets');
const { PetBuilder, validateModelId } = require('./builder');
const { T3Client } = require('./t3client');
const { TaskSource } = require('./tasks');
const { VoiceSessionManager } = require('./voice');
const { IS_WIN, IS_MAC, defaultPython, defaultT3App, openT3App, setMacDevLoginItem } = require('./platform');
const { normalizeSettings, sanitizeSettingPatch, parseThreadKey, isSafeId } = require('./settings-util');
const { CHECK_INTERVAL_MS, RELEASES_URL, UpdateManager } = require('./updater');
const { MacUpdater } = require('./mac-updater');

const PKG = require('../package.json');
const APP_NAME = (typeof PKG.productName === 'string' && PKG.productName.trim())
  ? PKG.productName.trim()
  : 'T3 Pet';
const APP_ID = (typeof PKG.appId === 'string' && PKG.appId.trim())
  ? PKG.appId.trim()
  : 'dev.t3pet.desktop';
app.setName(APP_NAME);
if (IS_WIN) app.setAppUserModelId(APP_ID);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const USER_DIR = app.getPath('userData');
const SETTINGS_FILE = path.join(USER_DIR, 'settings.json');
const RUNS_DIR = path.join(USER_DIR, 'pet-runs');
const ASSETS = path.join(__dirname, '..', 'assets');
const ICON = path.join(ASSETS, 'icon.png');
const PET_PAGE_URL = pathToFileURL(path.join(__dirname, 'renderer', 'pet.html')).href;
const PANEL_PAGE_URL = pathToFileURL(path.join(__dirname, 'renderer', 'panel.html')).href;

const DEFAULTS = {
  petId: 'scout',        // the bundled default pet
  scale: 0.6,
  motion: 'calm',          // calm: play each mood slowly, then rest in that pose; lively: loop nonstop
  normalizeSize: true,     // scale every animation row to the idle row's size
  pollMs: 3000,
  remotePollMs: 10000,
  lookbackHours: 72,
  dataSource: 'auto',      // auto: T3's MCP tools (all machines), falling back to the local database
  preciseLocalUnread: true,
  autoFallback: true,
  fallbackOrder: ['fal', 'venice'],
  falModel: 'openai/gpt-image-2.6/sunburst/edit',
  veniceEditModel: 'gpt-image-2-6-sunburst-edit',
  veniceModel: 'gpt-image-2-6-sunburst',
  codexCmd: 'codex',
  codexModel: '',          // blank: Codex's default, or the first model the account may use
  pythonCmd: defaultPython(),
  apiConcurrency: 3,
  t3DbPath: watcher.DEFAULT_DB,
  t3App: defaultT3App(),
  position: null,
  lastLaunchProject: '',
  keys: {},
  secrets: {},
  openAtLogin: false,
  muted: { projects: [], schedules: [] }, // "<environmentId>/<projectId>" and "<environmentId>/<scheduledTaskId>"
};

let settings = loadSettings();
let petWin = null;
let panelWin = null;
let panelReady = false;
let pendingPanelTab = null;
let panelPinned = false;
let dialogCount = 0;
let petRecreateTimer = null;
let petUnresponsiveTimer = null;
let petCrashTimes = [];
let tray = null;
let snapshot = null;
let lastGoodSnapshot = null;
let consecutivePollErrors = 0;
let pollTimer = null;
let updateCheckTimer = null;
let updateManager = null;
let polling = false;
let pollPromise = null;
let repollRequested = false;

function loadSettings() {
  let text;
  try { text = fs.readFileSync(SETTINGS_FILE, 'utf8'); } catch { return normalizeSettings({}, DEFAULTS, { validateModelId }); } // first run
  try {
    const s = JSON.parse(text.replace(/^\uFEFF/, '')); // tolerate a byte-order mark from Windows editors
    return normalizeSettings(s, DEFAULTS, { validateModelId });
  } catch (e) {
    // Never silently replace an unreadable file (it holds sign-ins and keys): keep a copy first.
    try { fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.unreadable-${Date.now()}`); } catch {}
    console.error('settings.json could not be read; a copy was kept and defaults are used:', e.message);
    return normalizeSettings({}, DEFAULTS, { validateModelId });
  }
}
function saveSettings() {
  fs.mkdirSync(USER_DIR, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    try { fs.chmodSync(USER_DIR, 0o700); } catch {}
  }
  const tmp = path.join(USER_DIR, `.settings.json.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    if (!IS_WIN) {
      try { fs.chmodSync(tmp, 0o600); } catch {}
    }
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// ---------------- secrets (OS-encrypted: DPAPI on Windows, Keychain on macOS) ----------------
const memorySecrets = {};
function hasStrongEncryption() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
      if (safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
    }
    return true;
  } catch {
    return false;
  }
}
function encrypt(text) {
  if (!hasStrongEncryption()) return null;
  try {
    return safeStorage.encryptString(text).toString('base64');
  } catch {
    return null;
  }
}
function decrypt(b64) {
  try { return safeStorage.decryptString(Buffer.from(b64, 'base64')); } catch { return null; }
}
function loadSecret(name) {
  if (memorySecrets[name] !== undefined) return memorySecrets[name];
  const enc = settings.secrets && settings.secrets[name];
  const v = enc ? decrypt(enc) : null;
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}
function saveSecret(name, value) {
  settings.secrets = settings.secrets || {};
  if (!value) {
    delete settings.secrets[name];
    delete memorySecrets[name];
  } else {
    const enc = encrypt(JSON.stringify(value));
    if (enc) {
      settings.secrets[name] = enc;
      delete memorySecrets[name];
    } else {
      if (name === 'actions') {
        throw new Error('This system has no OS encryption available (or Keychain access was denied), so full-access thread actions were not saved.');
      }
      memorySecrets[name] = value; // no OS encryption: keep it for this run only
      delete settings.secrets[name];
    }
  }
  saveSettings();
}
function getKey(name) {
  const enc = settings.keys && settings.keys[name];
  return enc ? decrypt(enc) : null;
}
function hasValidActions() {
  const actions = loadSecret('actions');
  return !!(actions && !(actions.expiresAt && Number.isFinite(Date.parse(actions.expiresAt)) && Date.parse(actions.expiresAt) <= Date.now()));
}
function publicSettings() {
  const { keys, secrets, ...rest } = settings;
  const actions = loadSecret('actions');
  const actionsExpired = !!(actions && actions.expiresAt && Number.isFinite(Date.parse(actions.expiresAt)) && Date.parse(actions.expiresAt) <= Date.now());
  return {
    ...rest,
    platform: process.platform,
    keysSet: Object.fromEntries(['fal', 'venice'].map(k => [k, !!(keys && keys[k] && getKey(k))])),
    encryptionAvailable: hasStrongEncryption(),
    actions: actions && !actionsExpired ? { enabled: true, expiresAt: actions.expiresAt } : { enabled: false },
  };
}

const t3 = new T3Client({
  loadSecret,
  saveSecret,
  readLabel: `${APP_NAME} (read-only)`,
  actionsLabel: `${APP_NAME} (actions)`,
  voiceLabel: `${APP_NAME} (voice)`,
  log: l => console.log('[t3]', l),
});
const tasks = new TaskSource({ client: t3, getSettings: () => settings, log: l => console.log('[tasks]', l) });
const voice = new VoiceSessionManager({
  client: t3,
  getSettings: () => settings,
  onPreview: ev => send(petWin, 'voice:preview', ev),
  log: l => console.log('[voice]', l),
});

const builder = new PetBuilder({ runsDir: RUNS_DIR, getKey, getSettings: () => settings });
builder.on('update', st => send(panelWin, 'builder:update', st));
builder.on('done', result => {
  send(panelWin, 'pets:list', petsPayload());
  if (result && result.ok && tray) tray.setContextMenu(trayMenu());
});

function send(win, channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

let themeWatcher = null;
function currentTheme() {
  return themeWatcher
    ? themeWatcher.current()
    : readT3Theme({ t3Dir: watcher.T3_DIR, systemDark: nativeTheme.shouldUseDarkColors });
}
function broadcastTheme(theme) {
  send(petWin, 'theme:update', theme);
  send(panelWin, 'theme:update', theme);
}

// ---------------- pets ----------------
function currentPet() {
  const pets = listPets();
  return pets.find(p => p.id === settings.petId) || pets[0] || null;
}
function petsPayload() {
  const cur = currentPet();
  return {
    current: cur ? cur.id : null,
    folder: CODEX_PETS,
    pets: listPets().map(p => ({ id: p.id, displayName: p.displayName, description: p.description, url: pathToFileURL(p.spritesheet).href + '?v=' + Math.round(p.mtime), dir: p.dir })),
  };
}
let petDataUrlCache = { key: null, dataUrl: null };
function petConfig() {
  const pet = currentPet();
  let dataUrl = null;
  if (pet) {
    const cacheKey = `${pet.spritesheet}:${pet.mtime}`;
    if (petDataUrlCache.key === cacheKey && petDataUrlCache.dataUrl) {
      dataUrl = petDataUrlCache.dataUrl;
    } else {
      // A data URL (not file://) so windows can measure each row's size on a canvas.
      const mime = path.extname(pet.spritesheet).toLowerCase() === '.png' ? 'image/png' : 'image/webp';
      try {
        dataUrl = `data:${mime};base64,${fs.readFileSync(pet.spritesheet).toString('base64')}`;
        petDataUrlCache = { key: cacheKey, dataUrl };
      } catch {}
    }
  }
  return {
    atlas: ATLAS,
    scale: settings.scale,
    motion: settings.motion,
    normalizeSize: settings.normalizeSize,
    pet: pet ? { id: pet.id, displayName: pet.displayName, url: pathToFileURL(pet.spritesheet).href, dataUrl } : null,
  };
}

// ---------------- T3 ----------------
function localEnvironmentId() {
  try { return fs.readFileSync(path.join(watcher.T3_DIR, 'environment-id'), 'utf8').trim(); } catch { return null; }
}
function focusT3() {
  // The saved path can go stale (T3 moved, renamed, or the default was saved before T3 was installed).
  if (!settings.t3App || !fs.existsSync(settings.t3App)) {
    const found = defaultT3App();
    if (found && fs.existsSync(found) && found !== settings.t3App) { settings.t3App = found; saveSettings(); }
  }
  // Last resort: T3's own link scheme, which starts or focuses it.
  openT3App(settings.t3App, () => shell.openExternal('t3code://').catch(() => {}));
}
// T3's own link format: t3code://threads/<environmentId>/<threadId>. Works for linked environments too.
function openThreadTarget(envId, threadId) {
  if (!isSafeId(envId) || !isSafeId(threadId)) return focusT3();
  shell.openExternal(`t3code://threads/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`).catch(() => focusT3());
}
function openThread(key) {
  if (typeof key !== 'string' || !key) return focusT3();
  const t = snapshot && Array.isArray(snapshot.threads)
    ? snapshot.threads.find(x => x.key === key || x.id === key)
    : null;
  if (t) return openThreadTarget(t.envId || localEnvironmentId(), t.id);
  const parsed = parseThreadKey(key);
  if (!parsed) return focusT3();
  return openThreadTarget(parsed.envId || localEnvironmentId(), parsed.threadId);
}

// ---------------- pet event log (why did the pet show / hide / move?) ----------------
function petLog(event, detail = '') {
  try {
    const file = path.join(USER_DIR, 'pet-events.log');
    const st = fs.existsSync(file) ? fs.statSync(file) : null;
    if (st && st.size > 256 * 1024) fs.renameSync(file, file + '.old'); // keep it small
    const safeEvent = String(event || '').replace(/[\r\n]+/g, ' ');
    const safeDetail = detail ? String(detail).replace(/[\r\n]+/g, ' ') : '';
    fs.appendFileSync(file, `${new Date().toISOString()} ${safeEvent}${safeDetail ? ' ' + safeDetail : ''}\n`);
  } catch {}
}

/**
 * Keep the pet above other windows. On Windows, showInactive() (show without stealing focus) silently
 * drops always-on-top, so the pet ended up behind maximised windows and seemed to vanish. Re-apply it.
 */
function ensurePetOnTop(reason) {
  if (!petWin || petWin.isDestroyed() || !petWin.isVisible()) return;
  if (petWin.isAlwaysOnTop() && reason === 'check') return;
  petWin.setAlwaysOnTop(false);
  petWin.setAlwaysOnTop(true, 'screen-saver');
  if (IS_MAC) petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (reason === 'check') petLog('on-top restored', '(was dropped)');
}

// ---------------- windows ----------------
const PET_W = 356;
const PET_H = 608; // room for floating glass thread bubbles above + pet + morphing glass dock below; empty space is click-through
const PET_DOCK_RESERVE = 64;

// The pet's own position (settings.petPos, the sprite's top-left on screen) is kept separate from its
// window. The window always stays fully on screen; near an edge the pet moves inside the window instead,
// so the bubbles can open wherever there is room (above or below, shifted left or right).
function spriteSize() {
  const s = settings.scale || 0.6;
  return { w: Math.round(192 * s), h: Math.round(208 * s) };
}
function displayFor(p, w, h) {
  return screen.getDisplayNearestPoint({ x: Math.round(p.x + w / 2), y: Math.round(p.y + h / 2) }).workArea;
}
function currentPetPos() {
  const { w, h } = spriteSize();
  let p = settings.petPos;
  if (!p && settings.position) p = { x: settings.position.x + PET_W - 24 - w, y: settings.position.y + PET_H - PET_DOCK_RESERVE - h }; // older setting
  if (!p) {
    const wa = screen.getPrimaryDisplay().workArea;
    p = { x: wa.x + wa.width - w - 36, y: wa.y + wa.height - h - PET_DOCK_RESERVE - 6 };
  }
  const d = displayFor(p, w, h);
  const maxY = Math.max(d.y, d.y + d.height - h - Math.min(PET_DOCK_RESERVE, 58));
  return { x: Math.min(Math.max(p.x, d.x), d.x + d.width - w), y: Math.min(Math.max(p.y, d.y), maxY) };
}
function petLayout() {
  const { w, h } = spriteSize();
  const p = currentPetPos();
  const d = displayFor(p, w, h);
  const winW = Math.min(PET_W, d.width);
  const winH = Math.min(PET_H, d.height);
  let wx = p.x - (winW - 24 - w); // preferred: pet near the window's bottom-right with breathing room for glass shadows
  let wy = p.y - (winH - PET_DOCK_RESERVE - h);
  wx = Math.min(Math.max(wx, d.x), d.x + d.width - winW);
  wy = Math.min(Math.max(wy, d.y), d.y + d.height - winH);
  return {
    pet: p,
    win: { x: Math.round(wx), y: Math.round(wy), width: winW, height: winH },
    sprite: { x: Math.round(p.x - wx), y: Math.round(p.y - wy), w, h },
  };
}
function applyPetLayout() {
  if (!petWin || petWin.isDestroyed()) return;
  const L = petLayout();
  petWin.setBounds(L.win);
  ensurePetOnTop('check');
  send(petWin, 'pet:layout', L.sprite);
}

function schedulePetRecreate(reason, baseDelayMs = 500) {
  if (app.isQuitting || settings.petHidden) return;
  if (petRecreateTimer) return;
  const now = Date.now();
  petCrashTimes = petCrashTimes.filter(ts => now - ts < 60_000);
  if (petCrashTimes.length >= 5) {
    petLog('rebuild paused', '(too many crashes in 60s)');
    return;
  }
  const delay = Math.min(10_000, baseDelayMs * Math.pow(2, petCrashTimes.length));
  petRecreateTimer = setTimeout(() => {
    petRecreateTimer = null;
    if (app.isQuitting || settings.petHidden) return;
    petCrashTimes.push(Date.now());
    recreatePetWindow(reason);
  }, delay);
}

function createPetWindow() {
  const L = petLayout();
  const win = new BrowserWindow({
    ...L.win,
    transparent: true, frame: false, resizable: false, movable: true, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, focusable: true, show: false, backgroundColor: '#00000000',
    title: APP_NAME, fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-pet.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  petWin = win;
  win.setAlwaysOnTop(true, 'floating');
  if (IS_MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  if (process.env.T3PET_DEBUG) {
    win.webContents.on('console-message', (e) => console.log('[pet]', e.level, e.message, e.sourceId ? `${path.basename(e.sourceId)}:${e.lineNumber}` : ''));
    win.webContents.on('render-process-gone', (_e, d) => console.log('[pet] renderer gone', JSON.stringify(d)));
  }
  win.webContents.on('render-process-gone', (_e, d) => {
    if (petWin === win) schedulePetRecreate('renderer gone: ' + (d && d.reason), 500);
  });
  win.on('unresponsive', () => {
    if (petWin !== win || petUnresponsiveTimer) return;
    petUnresponsiveTimer = setTimeout(() => {
      petUnresponsiveTimer = null;
      if (petWin === win && !win.isDestroyed()) schedulePetRecreate('unresponsive', 500);
    }, 3000);
  });
  win.on('responsive', () => {
    if (petUnresponsiveTimer) { clearTimeout(petUnresponsiveTimer); petUnresponsiveTimer = null; }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'pet.html'));
  win.webContents.on('did-finish-load', () => send(win, 'pet:layout', petLayout().sprite));
  win.once('ready-to-show', () => {
    if (petWin !== win || win.isDestroyed() || settings.petHidden) return;
    win.showInactive();
    ensurePetOnTop('shown');
    petLog('pet shown', '(window created)');
    if (tray) tray.setContextMenu(trayMenu()); // the menu was built while the pet was still hidden
    send(panelWin, 'pet:visibility', { visible: true });
  });
  win.on('closed', () => {
    if (petUnresponsiveTimer) { clearTimeout(petUnresponsiveTimer); petUnresponsiveTimer = null; }
    if (petWin === win) {
      voice.dispose();
      petWin = null;
    }
  });
}

const PANEL_W = 420;
const PANEL_H = 640;

/** Place the panel beside the pet (left of it if there is room, else right), inside the screen. */
function panelBounds() {
  const { w, h } = spriteSize();
  const p = currentPetPos();
  const d = displayFor(p, w, h);
  if (!petVisible()) return { x: d.x + d.width - PANEL_W - 16, y: d.y + d.height - PANEL_H - 16 };
  let x = p.x - PANEL_W - 6;                                   // left of the pet if there is room,
  if (x < d.x + 8) x = p.x + w + 6;                            // else right of it,
  x = Math.min(Math.max(x, d.x + 8), d.x + d.width - PANEL_W - 8); // and always on screen
  let y = p.y + h - PANEL_H + 20;
  y = Math.min(Math.max(y, d.y + 8), d.y + d.height - PANEL_H - 8);
  return { x: Math.round(x), y: Math.round(y) };
}

function openPanel(tab = 'tasks') {
  if (panelWin && !panelWin.isDestroyed()) {
    if (!panelReady) {
      pendingPanelTab = tab;
      return;
    }
    if (!panelWin.isVisible()) panelWin.setBounds({ ...panelBounds(), width: PANEL_W, height: PANEL_H });
    panelWin.show();
    panelWin.focus();
    send(panelWin, 'panel:tab', tab);
    return;
  }
  panelReady = false;
  pendingPanelTab = tab;
  const pos = panelBounds();
  const win = new BrowserWindow({
    width: PANEL_W, height: PANEL_H, x: pos.x, y: pos.y,
    frame: false, transparent: true, resizable: false, skipTaskbar: true, show: false,
    alwaysOnTop: true, fullscreenable: false, minimizable: false, maximizable: false,
    backgroundColor: '#00000000', hasShadow: !IS_WIN,
    ...(IS_MAC ? { vibrancy: 'popover', visualEffectState: 'active' } : {}),
    title: APP_NAME, icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload-panel.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  panelWin = win;
  if (IS_MAC) {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } else {
    win.setAlwaysOnTop(true, 'floating');
  }
  win.on('show', () => send(win, 'panel:visibility', { visible: true }));
  win.on('hide', () => send(win, 'panel:visibility', { visible: false }));
  if (process.env.T3PET_DEBUG) {
    win.webContents.on('console-message', (e) => console.log('[panel]', e.level, e.message, e.sourceId ? `${path.basename(e.sourceId)}:${e.lineNumber}` : ''));
    win.on('blur', () => console.log('[panel] blur'));
  }
  win.webContents.on('render-process-gone', () => {
    if (panelWin === win) {
      if (!win.isDestroyed()) {
        win.removeAllListeners('closed');
        win.destroy();
      }
      panelWin = null;
      panelReady = false;
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'panel.html'), { query: { tab, platform: process.platform } });
  win.once('ready-to-show', () => {
    if (panelWin !== win || win.isDestroyed()) return;
    panelReady = true;
    win.show();
    win.focus();
    if (pendingPanelTab && pendingPanelTab !== tab) {
      send(win, 'panel:tab', pendingPanelTab);
    }
  });
  win.on('blur', () => {
    if (!panelPinned && dialogCount === 0 && win && !win.isDestroyed()) win.hide();
  });
  win.on('closed', () => {
    if (panelWin === win) {
      panelWin = null;
      panelReady = false;
    }
  });
}

function togglePanel(tab) {
  if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) panelWin.hide();
  else openPanel(tab);
}

// ---------------- polling ----------------
function requestPoll() {
  if (polling) { repollRequested = true; return; }
  poll();
}

async function poll() {
  if (polling || app.isQuitting) return;
  polling = true;
  let finished;
  pollPromise = new Promise(r => { finished = r; });
  try {
    if (themeWatcher) themeWatcher.refresh();
    const next = await tasks.snapshot();
    if (next && next.ok) {
      consecutivePollErrors = 0;
      const events = watcher.diffSnapshots(lastGoodSnapshot, next);
      lastGoodSnapshot = next;
      snapshot = next;
      const mood = watcher.petMood(next);
      const payload = {
        snapshot: next,
        mood,
        events: events.map(e => ({ kind: e.kind, key: e.thread.key, title: e.thread.title, detail: e.thread.detail, envLabel: e.thread.isLocal ? '' : e.thread.envLabel })),
      };
      send(petWin, 'tasks:update', payload);
      send(panelWin, 'tasks:update', payload);
      updateTray(mood);
    } else {
      consecutivePollErrors++;
      if (consecutivePollErrors >= 3) lastGoodSnapshot = null;
      const suppressTransientBusy = !!(next && next.busy && lastGoodSnapshot && consecutivePollErrors < 2);
      if (!suppressTransientBusy) {
        snapshot = next;
        const mood = watcher.petMood(next);
        const payload = { snapshot: next, mood, events: [] };
        send(petWin, 'tasks:update', payload);
        send(panelWin, 'tasks:update', payload);
        updateTray(mood);
      }
    }
  } catch (e) {
    console.error('poll failed', e);
  } finally {
    polling = false;
    finished();
    if (repollRequested) {
      repollRequested = false;
      setImmediate(() => { if (!app.isQuitting) poll(); });
    }
  }
}

/** Poll now, after any poll that is already running (a click on "Check again" must not be skipped). */
async function pollNow() {
  while (polling && pollPromise) await pollPromise.catch(() => {}); // the running poll ends (its calls time out)
  repollRequested = false;
  // Reset right before our own poll, so a poll that was already running cannot refill the caches first.
  t3.resetBackoff();
  tasks.refreshRemotes();
  await poll();
}

function startPolling() {
  if (app.isQuitting) return;
  clearInterval(pollTimer);
  requestPoll();
  pollTimer = setInterval(poll, Math.max(1500, settings.pollMs || 3000));
}

// ---------------- tray ----------------
function trayImage() {
  if (IS_MAC) {
    const img = nativeImage.createFromPath(path.join(ASSETS, 'trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
}
function openQuickCompose(channel = 'pet:compose') {
  if (!petVisible()) setPetVisible(true, channel === 'pet:voice' ? 'voice dictate' : 'new thread');
  if (!petWin || petWin.isDestroyed()) return;
  const trigger = () => {
    if (!petWin || petWin.isDestroyed()) return;
    if (IS_MAC) app.focus({ steal: true });
    petWin.show();
    petWin.focus();
    ensurePetOnTop('check');
    send(petWin, channel, {});
  };
  if (petWin.webContents.isLoading()) petWin.webContents.once('did-finish-load', trigger);
  else trigger();
}
function openVoiceCompose() {
  openQuickCompose('pet:voice');
}
function trayMenu() {
  const pets = listPets();
  const cur = currentPet();
  return Menu.buildFromTemplate([
    { label: 'New thread…', click: () => openQuickCompose('pet:compose') },
    { label: 'Dictate new thread…', click: openVoiceCompose },
    { label: 'Open tasks', click: () => openPanel('tasks') },
    { label: 'Build a new pet…', click: () => openPanel('build') },
    { label: 'Switch pet', submenu: pets.length ? pets.map(p => ({ label: p.displayName, type: 'radio', checked: !!cur && p.id === cur.id, click: () => setPet(p.id) })) : [{ label: 'No pets yet', enabled: false }] },
    { label: 'Open T3 Code', click: focusT3 },
    { type: 'separator' },
    { label: petVisible() ? 'Hide pet' : 'Show pet', click: togglePet },
    { label: 'Bring pet back', click: resetPet },
    { label: 'Settings', click: () => openPanel('settings') },
    { label: 'Check for updates…', click: () => { openPanel('settings'); if (updateManager) updateManager.check(); } },
    { type: 'separator' },
    { label: `Quit ${APP_NAME}`, click: () => { app.isQuitting = true; app.quit(); } },
  ]);
}
function updateTray(mood) {
  if (tray) tray.setToolTip(`${APP_NAME}: ${mood.label}${petVisible() ? '' : ' (pet hidden: right-click for Show pet)'}`);
}
function petVisible() {
  return !!(petWin && !petWin.isDestroyed() && petWin.isVisible());
}
function setPetVisible(show, source = 'unknown') {
  petLog(show ? 'show pet' : 'hide pet', `(from ${source})`);
  if (show) {
    if (!petWin || petWin.isDestroyed()) createPetWindow();
    else { petWin.showInactive(); ensurePetOnTop('shown'); }
  } else if (petWin && !petWin.isDestroyed()) {
    petWin.hide();
  }
  settings.petHidden = !show;
  saveSettings();
  if (tray) tray.setContextMenu(trayMenu());
  send(panelWin, 'pet:visibility', { visible: show });
}
function togglePet() {
  setPetVisible(!petVisible(), 'tray menu');
}
/** Move the pet back to the bottom-right corner of the primary screen, rebuild its window, and show it. */
function resetPet() {
  settings.position = null;
  settings.petPos = null;
  settings.petHidden = false;
  saveSettings();
  petCrashTimes = [];
  petLog('bring pet back');
  recreatePetWindow();
  if (tray) tray.setContextMenu(trayMenu());
  send(panelWin, 'pet:visibility', { visible: true });
}
/** Rebuild the pet window, e.g. after its renderer or the GPU process died (it would stay open but blank). */
function recreatePetWindow(reason = '') {
  if (petRecreateTimer) { clearTimeout(petRecreateTimer); petRecreateTimer = null; }
  if (petUnresponsiveTimer) { clearTimeout(petUnresponsiveTimer); petUnresponsiveTimer = null; }
  if (reason) petLog('rebuild pet window', `(${reason})`);
  if (petWin && !petWin.isDestroyed()) {
    petWin.removeAllListeners('closed');
    petWin.destroy();
  }
  voice.dispose();
  petWin = null;
  if (!app.isQuitting && !settings.petHidden) createPetWindow();
}
function setPet(id) {
  settings.petId = id;
  saveSettings();
  send(petWin, 'pet:config', petConfig());
  send(panelWin, 'pet:config', petConfig());
  send(panelWin, 'pets:list', petsPayload());
  if (tray) tray.setContextMenu(trayMenu());
}

// ---------------- IPC ----------------
function stripUrlQueryHash(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return '';
  }
}

function samePageUrl(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isAllowedSender(event, target) {
  if (!event || !event.sender || event.sender.isDestroyed()) return false;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  const frameUrl = stripUrlQueryHash(event.senderFrame.url);
  const isPet = !!(petWin && !petWin.isDestroyed() && event.sender === petWin.webContents && samePageUrl(frameUrl, PET_PAGE_URL));
  const isPanel = !!(panelWin && !panelWin.isDestroyed() && event.sender === panelWin.webContents && samePageUrl(frameUrl, PANEL_PAGE_URL));
  if (target === 'pet') return isPet;
  if (target === 'panel') return isPanel;
  if (target === 'either') return isPet || isPanel;
  return false;
}

function handleIpc(channel, target, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAllowedSender(event, target)) throw new Error('Unauthorized IPC sender');
    return handler(event, ...args);
  });
}

function onIpc(channel, target, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isAllowedSender(event, target)) return;
    handler(event, ...args);
  });
}

handleIpc('pet:config', 'either', () => petConfig());
handleIpc('theme:get', 'either', () => currentTheme());
handleIpc('tasks:get', 'either', () => ({ snapshot, mood: watcher.petMood(snapshot) }));
handleIpc('tasks:refresh', 'panel', async () => {
  await pollNow();
  return { snapshot, mood: watcher.petMood(snapshot) };
});
onIpc('pet:mouse', 'pet', (_e, capture) => { if (petWin && !petWin.isDestroyed()) petWin.setIgnoreMouseEvents(!capture, { forward: true }); });
onIpc('pet:drag', 'pet', (_e, d) => {
  if (!petWin || petWin.isDestroyed() || !d || !Number.isFinite(d.dx) || !Number.isFinite(d.dy)) return;
  const p = currentPetPos();
  settings.petPos = { x: Math.round(p.x + d.dx), y: Math.round(p.y + d.dy) };
  applyPetLayout();
});
onIpc('pet:dragEnd', 'pet', () => {
  settings.petPos = currentPetPos();
  settings.position = null;
  saveSettings();
});
handleIpc('pet:layout', 'pet', () => petLayout().sprite);
onIpc('pet:click', 'pet', () => togglePanel('tasks'));
onIpc('pet:menu', 'pet', () => { if (petWin && !petWin.isDestroyed()) trayMenu().popup({ window: petWin }); });
onIpc('pet:focus', 'pet', () => {
  if (petWin && !petWin.isDestroyed()) {
    if (IS_MAC) app.focus({ steal: true });
    petWin.show();
    petWin.focus();
    ensurePetOnTop('check');
  }
});
onIpc('t3:focus', 'either', () => focusT3());
onIpc('t3:get', 'panel', () => shell.openExternal('https://github.com/pingdotgg/t3code').catch(() => {}));
onIpc('t3:openThread', 'either', (_e, key) => { if (typeof key === 'string') openThread(key); });
handleIpc('voice:permission', 'pet', async () => {
  if (!IS_MAC || !systemPreferences || typeof systemPreferences.getMediaAccessStatus !== 'function') {
    return { ok: true, status: 'granted' };
  }
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return { ok: true, status: 'granted' };
  if (status === 'not-determined' && typeof systemPreferences.askForMediaAccess === 'function') {
    dialogCount++;
    try {
      const granted = await systemPreferences.askForMediaAccess('microphone');
      if (granted) return { ok: true, status: 'granted' };
      return {
        ok: false,
        status: 'denied',
        error: 'Microphone access was denied. Allow T3 Pet in System Settings → Privacy & Security → Microphone.',
      };
    } catch {
      return {
        ok: false,
        status: 'denied',
        error: 'Could not request microphone access. Check System Settings → Privacy & Security → Microphone.',
      };
    } finally {
      dialogCount = Math.max(0, dialogCount - 1);
    }
  }
  return {
    ok: false,
    status,
    error: 'Microphone access is blocked. Allow T3 Pet in System Settings → Privacy & Security → Microphone.',
  };
});
onIpc('voice:openMicSettings', 'pet', () => {
  if (IS_MAC) {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone').catch(() => {});
  } else if (IS_WIN) {
    shell.openExternal('ms-settings:privacy-microphone').catch(() => {});
  }
});
handleIpc('voice:start', 'pet', async (_e, req) => {
  const safe = req && typeof req === 'object' ? req : {};
  const projectName = typeof safe.projectName === 'string' ? safe.projectName.trim().slice(0, 50) : '';
  return voice.start({ projectName });
});
onIpc('voice:chunk', 'pet', (_e, req) => {
  if (!req || typeof req !== 'object' || typeof req.sessionId !== 'string' || !req.pcm) return;
  voice.feed(req.sessionId, req.pcm);
});
handleIpc('voice:finish', 'pet', async (_e, req) => {
  const safe = req && typeof req === 'object' ? req : {};
  const sessionId = typeof safe.sessionId === 'string' ? safe.sessionId : '';
  const draft = typeof safe.draft === 'string' ? safe.draft.slice(0, 100000) : '';
  const sel = safe.selection && typeof safe.selection === 'object'
    ? { start: Number(safe.selection.start) || 0, end: Number(safe.selection.end) || 0 }
    : null;
  return voice.finish(sessionId, { draft, selection: sel });
});
onIpc('voice:cancel', 'pet', (_e, sessionId) => {
  voice.cancel(typeof sessionId === 'string' ? sessionId : undefined);
});
onIpc('panel:pin', 'panel', (_e, pinned) => { panelPinned = !!pinned; });
onIpc('panel:close', 'panel', () => { if (panelWin && !panelWin.isDestroyed()) panelWin.hide(); });
handleIpc('pet:visibility', 'panel', () => ({ visible: !settings.petHidden }));
handleIpc('pet:setVisible', 'panel', (_e, show, source) => {
  const cleanSource = typeof source === 'string' ? source.replace(/[\r\n]+/g, ' ').trim().slice(0, 40) : '';
  setPetVisible(!!show, cleanSource || 'panel');
  return { visible: !settings.petHidden };
});
handleIpc('pet:reset', 'panel', () => { resetPet(); return { visible: !settings.petHidden }; });
handleIpc('thread:action', 'either', async (_e, req) => {
  const { key, action } = req || {};
  try {
    await tasks.act(String(key), String(action));
    requestPoll();
    return { ok: true };
  } catch (e) {
    if (e && e.code === 'link_access_denied') requestPoll();
    return {
      ok: false,
      error: e.message,
      needsActions: e.code === 'actions_off',
      linkAccessLimited: e.code === 'link_access_denied',
      envLabel: e.envLabel || null,
      linkAccess: e.linkAccess || null,
      threadMode: e.threadMode || null,
    };
  }
});
let lastLaunchAt = 0;
handleIpc('thread:projects', 'either', async () => {
  const projects = await tasks.listLaunchProjects().catch(() => []);
  const mostRecent = projects[0] || null;
  const saved = settings.lastLaunchProject || '';
  const savedValid = saved === 'scratch' || projects.some(p => p.key === saved);
  const useSaved = savedValid && (!mostRecent || lastLaunchAt > (mostRecent.recentTs || 0) || !(mostRecent.recentTs > 0));
  const defaultProject = useSaved ? saved : (mostRecent ? mostRecent.key : 'scratch');
  return {
    projects,
    defaultProject,
    lastProject: saved,
    actionsEnabled: hasValidActions(),
  };
});
handleIpc('thread:launch', 'either', async (_e, req) => {
  const safe = req && typeof req === 'object' ? req : {};
  const prompt = typeof safe.prompt === 'string' ? safe.prompt.trim() : '';
  const scratch = !!safe.scratch || !safe.projectId;
  const projectId = scratch ? '' : String(safe.projectId || '');
  const envId = typeof safe.envId === 'string' ? safe.envId : '';
  const openInT3 = !!safe.openInT3 || !prompt;
  try {
    const res = await tasks.launchThread({ projectId, envId, scratch, prompt });
    settings.lastLaunchProject = scratch ? 'scratch' : (envId ? `${envId}/${projectId}` : projectId);
    lastLaunchAt = Date.now();
    saveSettings();
    requestPoll();
    if (openInT3 && res.threadId) {
      openThreadTarget(res.envId || localEnvironmentId(), res.threadId);
    } else if (openInT3) {
      focusT3();
    }
    return res;
  } catch (e) {
    if (e && e.code === 'link_access_denied') requestPoll();
    return {
      ok: false,
      error: e.message,
      needsActions: e.code === 'actions_off',
      linkAccessLimited: e.code === 'link_access_denied',
      envLabel: e.envLabel || null,
      linkAccess: e.linkAccess || null,
    };
  }
});
handleIpc('actions:enable', 'either', async (event) => {
  dialogCount++;
  let response;
  const parentWin = (panelWin && !panelWin.isDestroyed() && event && event.sender === panelWin.webContents)
    ? panelWin
    : (petWin && !petWin.isDestroyed() ? petWin : undefined);
  try {
    const r = await dialog.showMessageBox(parentWin, {
      type: 'warning',
      buttons: ['Cancel', 'Enable Full Access'],
      defaultId: 0,
      cancelId: 0,
      title: 'Enable Thread Actions?',
      message: `Allow ${APP_NAME} to sign in to T3 Code with full access?`,
      detail: 'Starting threads and organizing tasks (settle, mark unread, snooze) require a 30-day full-access sign-in in T3 Code. You can turn it off or revoke it at any time.',
    });
    response = r.response;
  } finally {
    dialogCount = Math.max(0, dialogCount - 1);
  }
  if (response !== 1) return { ok: false, cancelled: true, error: 'Cancelled.' };
  try { await t3.enableActions(); return { ok: true, settings: publicSettings() }; } catch (e) { return { ok: false, error: e.message }; }
});
handleIpc('actions:disable', 'panel', async () => {
  const res = await t3.disableActions().catch(() => ({
    ok: true,
    revoked: false,
    warning: `Turned off locally, but ${APP_NAME} could not revoke the sign-in in T3. Please revoke "${t3.actionsLabel}" in T3 → Settings → Sharing & access.`,
  }));
  return { ...publicSettings(), revocationWarning: res && res.warning ? res.warning : null };
});

handleIpc('settings:get', 'panel', () => publicSettings());
handleIpc('updates:get', 'either', () => updateManager ? updateManager.getState() : { status: 'idle', currentVersion: app.getVersion(), available: false });
handleIpc('updates:check', 'either', async () => updateManager
  ? updateManager.check()
  : { status: 'check-error', currentVersion: app.getVersion(), available: false, error: 'The update checker is starting.' });
handleIpc('updates:open', 'either', async () => updateManager
  ? updateManager.openUpdate()
  : { status: 'error', currentVersion: app.getVersion(), available: false, error: 'The update checker is starting.' });
handleIpc('updates:release', 'either', async () => {
  if (updateManager) await updateManager.openRelease();
  else await shell.openExternal(RELEASES_URL);
  return { ok: true };
});
handleIpc('settings:set', 'panel', (_e, patch) => {
  const clean = sanitizeSettingPatch(patch, settings, DEFAULTS, { validateModelId });
  if (!Object.keys(clean).length) return publicSettings();
  Object.assign(settings, clean);
  saveSettings();
  if ('openAtLogin' in clean) setLoginItem(!!clean.openAtLogin);
  if (['pollMs', 'lookbackHours', 'dataSource', 'muted'].some(k => k in clean)) startPolling();
  if (['scale', 'motion', 'normalizeSize'].some(k => k in clean)) send(petWin, 'pet:config', petConfig());
  if ('scale' in clean) applyPetLayout();
  return publicSettings();
});
handleIpc('settings:pickPython', 'panel', async () => {
  dialogCount++;
  try {
    const opts = { title: 'Select Python executable', properties: ['openFile'] };
    if (IS_WIN) opts.filters = [{ name: 'Executables', extensions: ['exe'] }];
    const r = await dialog.showOpenDialog(panelWin && !panelWin.isDestroyed() ? panelWin : undefined, opts);
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return publicSettings();
    const p = r.filePaths[0];
    let stat;
    try { stat = fs.statSync(p); } catch { return publicSettings(); }
    if (!stat.isFile() || (IS_WIN && !p.toLowerCase().endsWith('.exe'))) return publicSettings();
    settings.pythonCmd = p;
    saveSettings();
    return publicSettings();
  } finally {
    dialogCount = Math.max(0, dialogCount - 1);
  }
});
handleIpc('settings:resetPython', 'panel', () => {
  settings.pythonCmd = defaultPython();
  saveSettings();
  return publicSettings();
});
handleIpc('settings:pickT3App', 'panel', async () => {
  dialogCount++;
  try {
    const opts = { title: 'Select T3 Code app', properties: ['openFile'] };
    if (IS_MAC) opts.filters = [{ name: 'Applications', extensions: ['app'] }];
    else if (IS_WIN) opts.filters = [{ name: 'Executables', extensions: ['exe'] }];
    const r = await dialog.showOpenDialog(panelWin && !panelWin.isDestroyed() ? panelWin : undefined, opts);
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return publicSettings();
    const p = r.filePaths[0];
    let stat;
    try { stat = fs.statSync(p); } catch { return publicSettings(); }
    const valid = IS_MAC
      ? (stat.isDirectory() && p.endsWith('.app'))
      : (stat.isFile() && (!IS_WIN || p.toLowerCase().endsWith('.exe')));
    if (!valid) return publicSettings();
    settings.t3App = p;
    saveSettings();
    return publicSettings();
  } finally {
    dialogCount = Math.max(0, dialogCount - 1);
  }
});
handleIpc('settings:resetT3App', 'panel', () => {
  settings.t3App = defaultT3App();
  saveSettings();
  return publicSettings();
});
// One mute change at a time, applied to the current list here, so two quick toggles can't undo each other.
handleIpc('mute:set', 'panel', (_e, req) => {
  const { kind, key, on } = req || {};
  if (!['projects', 'schedules'].includes(kind) || typeof key !== 'string' || key.length > 400) return publicSettings();
  const m = settings.muted || {};
  const cur = { projects: [...(m.projects || [])], schedules: [...(m.schedules || [])] };
  cur[kind] = on ? [...new Set([...cur[kind], key])].slice(0, 500) : cur[kind].filter(k => k !== key);
  settings.muted = cur;
  saveSettings();
  startPolling();
  return publicSettings();
});
handleIpc('keys:set', 'panel', (_e, req) => {
  if (!req || typeof req !== 'object') throw new Error('Invalid key request');
  const { name, value } = req;
  if (!['fal', 'venice'].includes(name)) throw new Error('Unknown key');
  settings.keys = settings.keys || {};
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) delete settings.keys[name];
  else {
    const enc = encrypt(trimmed);
    if (!enc) throw new Error('This system has no OS encryption available, so the key was not saved.');
    settings.keys[name] = enc;
  }
  saveSettings();
  return publicSettings();
});
handleIpc('pets:list', 'panel', () => petsPayload());
handleIpc('pets:set', 'panel', (_e, id) => { setPet(String(id)); return petsPayload(); });
handleIpc('pets:openFolder', 'panel', () => { fs.mkdirSync(CODEX_PETS, { recursive: true }); return shell.openPath(CODEX_PETS); });
const ALLOWED_REF_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_FILE_URL_EXTS = new Set(['.png', '.webp', '.jpg']);
const MAX_REF_BYTES = 20 * 1024 * 1024;
const allowedReferencePaths = new Set();

function validateReferenceImage(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  try {
    const realPath = fs.realpathSync(p);
    const stat = fs.statSync(realPath);
    const ext = path.extname(realPath).toLowerCase();
    if (!stat.isFile() || !ALLOWED_REF_EXTS.has(ext) || stat.size < 1 || stat.size > MAX_REF_BYTES) return null;
    const header = Buffer.alloc(12);
    const fd = fs.openSync(realPath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!hasImageMagic(header.subarray(0, bytesRead), ext)) return null;
    return realPath;
  } catch {
    return null;
  }
}

handleIpc('builder:status', 'panel', () => builder.status());
handleIpc('builder:start', 'panel', async (_e, req) => {
  if (builder.state.active) return builder.status();
  const safeReq = (req && typeof req === 'object' && !Array.isArray(req)) ? { ...req } : null;
  if (!safeReq) {
    builder.set({ active: false, step: 'Failed', result: { ok: false, error: 'Invalid build request.' } });
    return builder.status();
  }
  if (safeReq.reference) {
    const realPath = validateReferenceImage(safeReq.reference);
    if (!realPath || !allowedReferencePaths.has(realPath)) {
      builder.set({ active: false, step: 'Failed', result: { ok: false, error: 'Selected reference image is not allowed or invalid.' } });
      return builder.status();
    }
    safeReq.reference = realPath;
  } else {
    safeReq.reference = null;
  }
  builder.build(safeReq).catch(err => builder.log('Error: ' + err.message));
  return builder.status();
});
handleIpc('builder:cancel', 'panel', () => { builder.cancel(); return builder.status(); });
handleIpc('builder:pickReference', 'panel', async () => {
  dialogCount++;
  try {
    const r = await dialog.showOpenDialog(panelWin && !panelWin.isDestroyed() ? panelWin : undefined, { title: 'Pick a reference image', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    const realPath = validateReferenceImage(r.filePaths[0]);
    if (!realPath) return null;
    allowedReferencePaths.add(realPath);
    return realPath;
  } finally {
    dialogCount = Math.max(0, dialogCount - 1);
  }
});
handleIpc('file:url', 'panel', (_e, p) => {
  if (typeof p !== 'string' || !p.trim()) return null;
  const expected = builder.state && builder.state.result && builder.state.result.contactSheet;
  if (typeof expected !== 'string' || !expected) return null;
  try {
    const realRuns = fs.realpathSync(RUNS_DIR);
    const realExpected = fs.realpathSync(expected);
    const realRequested = fs.realpathSync(p);
    if (IS_WIN ? realRequested.toLowerCase() !== realExpected.toLowerCase() : realRequested !== realExpected) {
      return null;
    }
    const rel = path.relative(realRuns, realRequested);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    const stat = fs.statSync(realRequested);
    const ext = path.extname(realRequested).toLowerCase();
    if (!stat.isFile() || !ALLOWED_FILE_URL_EXTS.has(ext)) return null;
    return pathToFileURL(realRequested).href + '?v=' + Date.now();
  } catch {
    return null;
  }
});

function setLoginItem(on) {
  if (IS_MAC && !app.isPackaged) {
    const ok = setMacDevLoginItem(on, { label: APP_ID, execPath: process.execPath, appPath: app.getAppPath(), envPath: process.env.PATH });
    if (!ok) {
      settings.openAtLogin = !on;
      saveSettings();
    }
    return;
  }
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] });
}

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-navigate', e => e.preventDefault());
  contents.on('will-redirect', e => e.preventDefault());
  contents.on('will-attach-webview', e => e.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

// Opening T3 Pet again (Start Menu, Spotlight) while it runs: bring the pet back and open the panel.
app.on('second-instance', () => {
  app.whenReady().then(() => {
    if (app.isQuitting) return;
    if (!petVisible()) setPetVisible(true, 'app opened again');
    openPanel('tasks');
  });
});
// A GPU process crash can leave transparent windows blank: rebuild the pet window when it happens.
app.on('child-process-gone', (_e, d) => {
  if (d && d.type === 'GPU') {
    schedulePetRecreate('GPU process gone: ' + d.reason, 800);
    if (panelWin) {
      if (panelWin.isDestroyed()) {
        panelWin = null;
        panelReady = false;
      } else if (!panelWin.isVisible() || !panelReady || panelWin.webContents.isCrashed()) {
        panelWin.removeAllListeners('closed');
        panelWin.destroy();
        panelWin = null;
        panelReady = false;
      }
    }
  }
});
let quittingCleanupDone = false;
app.on('before-quit', e => {
  app.isQuitting = true;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  updateManager?.dispose?.({ keepOpened: true });
  if (petRecreateTimer) { clearTimeout(petRecreateTimer); petRecreateTimer = null; }
  if (petUnresponsiveTimer) { clearTimeout(petUnresponsiveTimer); petUnresponsiveTimer = null; }
  if (updateCheckTimer) { clearInterval(updateCheckTimer); updateCheckTimer = null; }
  if (themeWatcher) { themeWatcher.close(); themeWatcher = null; }
  voice.dispose();
  builder.cancel();
  const memReadSid = memorySecrets.read && memorySecrets.read.sessionId;
  if (!quittingCleanupDone && (t3.activeSetupSessionId || t3.activeVoiceSessionId || memReadSid)) {
    quittingCleanupDone = true;
    e.preventDefault();
    const cleanups = [];
    if (t3.activeSetupSessionId || t3.activeVoiceSessionId) cleanups.push(t3.cleanup().catch(() => {}));
    if (memReadSid) {
      delete memorySecrets.read;
      cleanups.push(t3.revokeSession(memReadSid).catch(() => {}));
    }
    Promise.race([
      Promise.allSettled(cleanups),
      new Promise(r => setTimeout(r, 3000)),
    ]).finally(() => { app.quit(); });
  }
});
app.on('window-all-closed', () => { /* keep running in the tray */ });

app.whenReady().then(() => {
  const isPetMediaOrigin = wc => {
    if (!wc || wc.isDestroyed() || !petWin || petWin.isDestroyed() || wc !== petWin.webContents) return false;
    return samePageUrl(stripUrlQueryHash(wc.getURL()), PET_PAGE_URL);
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (permission === 'media' && isPetMediaOrigin(wc)) {
      const types = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : null;
      const audioOnly = !types || (types.length > 0 && types.every(t => t === 'audio'));
      if (audioOnly) return cb(true);
    }
    cb(false);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if ((permission === 'media' || permission === 'microphone') && isPetMediaOrigin(wc)) {
      const mediaType = details && details.mediaType;
      if (!mediaType || mediaType === 'audio') return true;
    }
    return false;
  });
  if (IS_MAC && app.dock) app.dock.hide();
  themeWatcher = watchT3Theme({
    t3Dir: watcher.T3_DIR,
    getSystemDark: () => nativeTheme.shouldUseDarkColors,
    onChange: broadcastTheme,
  });
  nativeTheme.on('updated', () => { if (themeWatcher) themeWatcher.refresh(); });
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const signedUpdates = IS_MAC && app.isPackaged
    && fs.existsSync(path.join(process.resourcesPath, 'signed-updates.json'));
  try {
    if (signedUpdates) updateManager = new MacUpdater({
      app,
      autoUpdater: require('electron').autoUpdater,
      beforeInstall: async () => {
        // Squirrel closes windows before before-quit. Finish temporary session cleanup first.
        app.isQuitting = true;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (updateCheckTimer) { clearInterval(updateCheckTimer); updateCheckTimer = null; }
        if (pollPromise) await Promise.race([pollPromise.catch(() => {}), new Promise(resolve => setTimeout(resolve, 3000))]);
        voice.dispose();
        builder.cancel();
        const cleanup = [t3.cleanup().catch(() => {})];
        const sid = memorySecrets.read && memorySecrets.read.sessionId;
        delete memorySecrets.read;
        if (sid) cleanup.push(t3.revokeSession(sid).catch(() => {}));
        await Promise.race([Promise.allSettled(cleanup), new Promise(resolve => setTimeout(resolve, 3000))]);
        quittingCleanupDone = true;
        app.isQuitting = true;
      },
      installFailed: () => {
        quittingCleanupDone = false;
        startPolling();
        if (updateCheckTimer) clearInterval(updateCheckTimer);
        updateCheckTimer = setInterval(() => {
          if (app.isQuitting) return;
          updateManager.check().catch(console.error);
        }, CHECK_INTERVAL_MS);
        updateCheckTimer.unref();
      },
    });
  } catch (error) {
    console.error('[updates] Native updater unavailable:', error.message);
  }
  if (!updateManager) updateManager = new UpdateManager({
    app,
    shell,
    platform: process.platform,
    arch: process.arch,
  });
  updateManager.on('state', state => {
    send(panelWin, 'updates:state', state);
    send(petWin, 'updates:state', state);
  });
  const checkForUpdates = async () => {
    if (app.isQuitting) return;
    try { await updateManager.check(); }
    catch (error) { console.error('[updates]', error.message); }
  };
  setTimeout(checkForUpdates, 3500).unref();
  updateCheckTimer = setInterval(checkForUpdates, CHECK_INTERVAL_MS);
  updateCheckTimer.unref();
  tray = new Tray(trayImage());
  tray.setContextMenu(trayMenu());
  if (!IS_MAC) tray.on('click', () => togglePanel('tasks'));
  if (!settings.petHidden) createPetWindow();
  // Screens added, removed or resized: keep the pet (and its bubble) on a visible screen.
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, () => applyPetLayout());
  // Safety net: Windows can drop always-on-top (showInactive, sleep, full-screen apps). Check and repair.
  setInterval(() => ensurePetOnTop('check'), 5000);
  for (const ev of ['resume', 'unlock-screen']) powerMonitor.on(ev, () => setTimeout(() => ensurePetOnTop('shown'), 1000));
  petLog('app started', `(v${app.getVersion()}, pet ${settings.petHidden ? 'hidden' : 'shown'})`);
  // The first check reads the stored sign-in, and on macOS that can wait on a Keychain prompt (after
  // every update). Start it once the pet is on screen, so the pet shows while the prompt waits.
  const begin = () => { if (!pollTimer) startPolling(); };
  if (petWin) petWin.once('ready-to-show', () => setTimeout(begin, 300));
  setTimeout(begin, 4000);
  // `--panel` or `--panel=<tasks|pets|build|settings>` opens the panel at start (handy while developing).
  const panelArg = process.argv.find(a => a === '--panel' || a.startsWith('--panel='));
  if (panelArg) setTimeout(() => openPanel(panelArg.split('=')[1] || 'tasks'), 600);
});
