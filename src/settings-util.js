// Pure, dependency-free settings normalization/validation and thread key parsing.
// Shared by Electron main process and Node self-checks.

const SAFE_ID_RE = /^[A-Za-z0-9._:@-]{1,200}$/;
const NOTIFY_KEYS = ['done', 'failed', 'waiting', 'needs-reply'];
const FALLBACK_PROVIDERS = new Set(['fal', 'venice']);
const ALLOWED_PATCH_KEYS = [
  'motion',
  'normalizeSize',
  'scale',
  'pollMs',
  'remotePollMs',
  'lookbackHours',
  'dataSource',
  'notify',
  'sound',
  'autoFallback',
  'falModel',
  'veniceEditModel',
  'veniceModel',
  'codexModel',
  'openAtLogin',
  'muted',
];

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && id !== '.' && id !== '..' && !id.includes('..');
}

/**
 * Parse a thread key:
 * - Composite "<envId>/<threadId>": splits on the first "/" and validates both IDs.
 * - Single "<threadId>" (no "/"): validates the ID and returns { envId: null, threadId }.
 * Returns null if invalid.
 */
function parseThreadKey(key) {
  if (typeof key !== 'string' || !key) return null;
  const slash = key.indexOf('/');
  if (slash === -1) {
    return isSafeId(key) ? { envId: null, threadId: key } : null;
  }
  const envId = key.slice(0, slash);
  const threadId = key.slice(slash + 1);
  if (!isSafeId(envId) || !isSafeId(threadId)) return null;
  return { envId, threadId };
}

function clampNumber(v, min, max, fallback, { int = false } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const clamped = Math.min(max, Math.max(min, v));
  return int ? Math.round(clamped) : clamped;
}

function normalizeBool(v, fallback) {
  return typeof v === 'boolean' ? v : Boolean(fallback);
}

function normalizeEnum(v, allowed, fallback) {
  return typeof v === 'string' && allowed.includes(v) ? v : fallback;
}

function normalizeNotify(v, fallback) {
  const base = isPlainObject(fallback) ? fallback : { done: true, failed: true, waiting: true, 'needs-reply': true };
  const src = isPlainObject(v) ? v : {};
  const out = {};
  for (const k of NOTIFY_KEYS) {
    out[k] = typeof src[k] === 'boolean' ? src[k] : (typeof base[k] === 'boolean' ? base[k] : true);
  }
  return out;
}

function normalizeFallbackOrder(v, fallback) {
  const fb = Array.isArray(fallback)
    ? fallback.filter((x, i, a) => typeof x === 'string' && FALLBACK_PROVIDERS.has(x) && a.indexOf(x) === i)
    : ['fal', 'venice'];
  const defaultOrder = fb.length ? fb : ['fal', 'venice'];
  if (!Array.isArray(v)) return [...defaultOrder];
  const out = [];
  for (const item of v) {
    if (typeof item === 'string' && FALLBACK_PROVIDERS.has(item) && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length ? out : [...defaultOrder];
}

function normalizeCodexModel(v, fallback = '') {
  if (typeof v !== 'string') return typeof fallback === 'string' ? fallback : '';
  return v.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 120);
}

function normalizePos(v) {
  if (!isPlainObject(v)) return null;
  if (typeof v.x !== 'number' || typeof v.y !== 'number') return null;
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
  return { x: Math.round(v.x), y: Math.round(v.y) };
}

function normalizeString(v, fallback, { allowEmpty = false } = {}) {
  if (typeof v !== 'string') return typeof fallback === 'string' ? fallback : '';
  if (!allowEmpty && !v.trim()) return typeof fallback === 'string' ? fallback : '';
  return v;
}

function normalizeStringList(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const item of v) {
    if (typeof item !== 'string' || item.length === 0 || item.length >= 400) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= 500) break;
  }
  return out;
}

function normalizeMuted(v) {
  const src = isPlainObject(v) ? v : {};
  return {
    projects: normalizeStringList(src.projects),
    schedules: normalizeStringList(src.schedules),
  };
}

function normalizeStringMap(v) {
  if (!isPlainObject(v)) return {};
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof val === 'string' && val.length > 0) out[k] = val;
  }
  return out;
}

function defaultValidateModelId(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const trimmed = v.trim();
  return trimmed ? trimmed : fallback;
}

function normalizeSettings(raw, defaults = {}, { validateModelId = defaultValidateModelId } = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const def = isPlainObject(defaults) ? defaults : {};
  const valModel = typeof validateModelId === 'function' ? validateModelId : defaultValidateModelId;

  const defScale = clampNumber(def.scale, 0.35, 1, 0.6);
  const defPollMs = clampNumber(def.pollMs, 1500, 300000, 3000, { int: true });
  const defRemotePollMs = clampNumber(def.remotePollMs, 5000, 600000, 10000, { int: true });
  const defLookbackHours = clampNumber(def.lookbackHours, 1, 8760, 72, { int: true });
  const defApiConcurrency = clampNumber(def.apiConcurrency, 1, 4, 3, { int: true });
  const defMotion = normalizeEnum(def.motion, ['calm', 'lively'], 'calm');
  const defDataSource = normalizeEnum(def.dataSource, ['auto', 'database'], 'auto');

  return {
    petId: normalizeString(src.petId, def.petId || 'scout'),
    scale: clampNumber(src.scale, 0.35, 1, defScale),
    motion: normalizeEnum(src.motion, ['calm', 'lively'], defMotion),
    normalizeSize: normalizeBool(src.normalizeSize, def.normalizeSize !== undefined ? def.normalizeSize : true),
    pollMs: clampNumber(src.pollMs, 1500, 300000, defPollMs, { int: true }),
    remotePollMs: clampNumber(src.remotePollMs, 5000, 600000, defRemotePollMs, { int: true }),
    lookbackHours: clampNumber(src.lookbackHours, 1, 8760, defLookbackHours, { int: true }),
    dataSource: normalizeEnum(src.dataSource, ['auto', 'database'], defDataSource),
    preciseLocalUnread: normalizeBool(src.preciseLocalUnread, def.preciseLocalUnread !== undefined ? def.preciseLocalUnread : true),
    notify: normalizeNotify(src.notify, def.notify),
    sound: normalizeBool(src.sound, def.sound !== undefined ? def.sound : true),
    autoFallback: normalizeBool(src.autoFallback, def.autoFallback !== undefined ? def.autoFallback : true),
    fallbackOrder: normalizeFallbackOrder(src.fallbackOrder, def.fallbackOrder),
    falModel: valModel(src.falModel, def.falModel),
    veniceEditModel: valModel(src.veniceEditModel, def.veniceEditModel),
    veniceModel: valModel(src.veniceModel, def.veniceModel),
    codexCmd: normalizeString(src.codexCmd, def.codexCmd || 'codex'),
    codexModel: normalizeCodexModel(src.codexModel, normalizeCodexModel(def.codexModel, '')),
    pythonCmd: normalizeString(src.pythonCmd, def.pythonCmd || 'python3'),
    apiConcurrency: clampNumber(src.apiConcurrency, 1, 4, defApiConcurrency, { int: true }),
    t3DbPath: normalizeString(src.t3DbPath, def.t3DbPath || ''),
    t3App: normalizeString(src.t3App, def.t3App || '', { allowEmpty: true }),
    position: normalizePos(src.position),
    petPos: normalizePos(src.petPos),
    petHidden: normalizeBool(src.petHidden, Boolean(def.petHidden)),
    lastLaunchProject: normalizeString(src.lastLaunchProject, def.lastLaunchProject || '', { allowEmpty: true }),
    keys: normalizeStringMap(src.keys),
    secrets: normalizeStringMap(src.secrets),
    openAtLogin: normalizeBool(src.openAtLogin, Boolean(def.openAtLogin)),
    muted: normalizeMuted(src.muted),
  };
}

function sanitizeSettingPatch(patch, current = {}, defaults = {}, { validateModelId = defaultValidateModelId } = {}) {
  if (!isPlainObject(patch)) return {};
  const cur = isPlainObject(current) ? current : {};
  const def = isPlainObject(defaults) ? defaults : {};
  const valModel = typeof validateModelId === 'function' ? validateModelId : defaultValidateModelId;

  const defScale = clampNumber(def.scale, 0.35, 1, 0.6);
  const defPollMs = clampNumber(def.pollMs, 1500, 300000, 3000, { int: true });
  const defRemotePollMs = clampNumber(def.remotePollMs, 5000, 600000, 10000, { int: true });
  const defLookbackHours = clampNumber(def.lookbackHours, 1, 8760, 72, { int: true });
  const defMotion = normalizeEnum(def.motion, ['calm', 'lively'], 'calm');
  const defDataSource = normalizeEnum(def.dataSource, ['auto', 'database'], 'auto');

  const out = {};
  for (const k of ALLOWED_PATCH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
    const v = patch[k];
    switch (k) {
      case 'motion':
        out.motion = normalizeEnum(v, ['calm', 'lively'], normalizeEnum(cur.motion, ['calm', 'lively'], defMotion));
        break;
      case 'dataSource':
        out.dataSource = normalizeEnum(v, ['auto', 'database'], normalizeEnum(cur.dataSource, ['auto', 'database'], defDataSource));
        break;
      case 'normalizeSize':
        out.normalizeSize = normalizeBool(v, normalizeBool(cur.normalizeSize, def.normalizeSize !== undefined ? def.normalizeSize : true));
        break;
      case 'sound':
        out.sound = normalizeBool(v, normalizeBool(cur.sound, def.sound !== undefined ? def.sound : true));
        break;
      case 'autoFallback':
        out.autoFallback = normalizeBool(v, normalizeBool(cur.autoFallback, def.autoFallback !== undefined ? def.autoFallback : true));
        break;
      case 'openAtLogin':
        out.openAtLogin = normalizeBool(v, normalizeBool(cur.openAtLogin, Boolean(def.openAtLogin)));
        break;
      case 'scale':
        out.scale = clampNumber(v, 0.35, 1, clampNumber(cur.scale, 0.35, 1, defScale));
        break;
      case 'pollMs':
        out.pollMs = clampNumber(v, 1500, 300000, clampNumber(cur.pollMs, 1500, 300000, defPollMs, { int: true }), { int: true });
        break;
      case 'remotePollMs':
        out.remotePollMs = clampNumber(v, 5000, 600000, clampNumber(cur.remotePollMs, 5000, 600000, defRemotePollMs, { int: true }), { int: true });
        break;
      case 'lookbackHours':
        out.lookbackHours = clampNumber(v, 1, 8760, clampNumber(cur.lookbackHours, 1, 8760, defLookbackHours, { int: true }), { int: true });
        break;
      case 'notify':
        out.notify = normalizeNotify(v, normalizeNotify(cur.notify, def.notify));
        break;
      case 'falModel':
      case 'veniceEditModel':
      case 'veniceModel':
        out[k] = valModel(v, def[k]);
        break;
      case 'codexModel':
        out.codexModel = normalizeCodexModel(v, normalizeCodexModel(cur.codexModel, normalizeCodexModel(def.codexModel, '')));
        break;
      case 'muted':
        out.muted = normalizeMuted(v);
        break;
    }
  }
  return out;
}

module.exports = {
  SAFE_ID_RE,
  ALLOWED_PATCH_KEYS,
  isSafeId,
  parseThreadKey,
  normalizeSettings,
  sanitizeSettingPatch,
};
