// Reads T3 Code's active theme and appearance from ~/.t3/userdata and maps them
// to validated CSS custom properties for T3 Pet's hover bubble and task panel.
// Never evaluates or injects arbitrary CSS from theme files.
const fs = require('fs');
const path = require('path');
const watcher = require('./watcher');

const SAFE_THEME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_COLOR_RE = /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgba?|hsla?|oklch)\(\s*[0-9.%+\-\s,/a-zA-Z]{1,52}\s*\))$/;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_THEME_BYTES = 256 * 1024;

const DEFAULT_FONT_SANS = '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif';
const DEFAULT_FONT_MONO = 'ui-monospace, "Cascadia Code", Menlo, Consolas, monospace';

const FALLBACK_PALETTES = {
  dark: {
    canvas: '#121318',
    sidebar: '#121318',
    chrome: '#171920',
    surface: '#1d1f27',
    surfaceRaised: '#252833',
    surfaceOverlay: '#252833',
    sidebarRowHover: '#252833',
    sidebarRowActive: '#2d3140',
    border: '#2d3140',
    sidebarBorder: '#232631',
    text: '#eceef4',
    textMuted: '#b8bdca',
    mutedForeground: '#858b9b',
    accent: '#8b7cf6',
    accent2: '#6d8cff',
    accentForeground: '#ffffff',
    warning: '#f5a524',
    error: '#f87171',
    update: '#34d399',
    run: '#4ea1ff',
    idle: '#7c8291',
  },
  light: {
    canvas: '#f7f7fa',
    sidebar: '#f7f7fa',
    chrome: '#ffffff',
    surface: '#ffffff',
    surfaceRaised: '#f1f2f6',
    surfaceOverlay: '#ffffff',
    sidebarRowHover: '#f1f2f6',
    sidebarRowActive: '#e7e9ef',
    border: '#d9dce6',
    sidebarBorder: '#e5e7ef',
    text: '#151821',
    textMuted: '#3c4252',
    mutedForeground: '#6b7180',
    accent: '#6d5ce8',
    accent2: '#4a6cf7',
    accentForeground: '#ffffff',
    warning: '#d98a12',
    error: '#dc2626',
    update: '#16a34a',
    run: '#2563eb',
    idle: '#6b7280',
  },
};

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readJsonCapped(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeColor(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 64) return null;
  if (/[;{}()\\<>'"\r\n]/.test(s.replace(/^(?:rgba?|hsla?|oklch)\(/, '').replace(/\)$/, ''))) return null;
  if (/\b(?:url|expression|var|calc|env|attr)\b/i.test(s)) return null;
  return SAFE_COLOR_RE.test(s) ? s : null;
}

function sanitizeFont(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 160) return null;
  if (/[;{}\\\r\n\0<>]/.test(s) || /\b(?:url|expression|import)\b/i.test(s)) return null;
  if (!/^[A-Za-z0-9 ,\-'"_]+$/.test(s)) return null;
  return s;
}

function parseRgb(color) {
  if (typeof color !== 'string') return null;
  const s = color.trim();
  let m = /^#([0-9a-fA-F]{3,4})$/.exec(s);
  if (m) {
    const h = m[1];
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(s);
  if (m) {
    const h = m[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = m[2] ? parseInt(m[2], 16) / 255 : 1;
    return { r, g, b, a };
  }
  m = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+)(%?))?\s*\)$/.exec(s);
  if (m) {
    const r = Math.max(0, Math.min(255, Math.round(Number(m[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(m[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(m[3]))));
    let a = 1;
    if (m[4] !== undefined) a = m[5] === '%' ? Number(m[4]) / 100 : Number(m[4]);
    return { r, g, b, a: Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1)) };
  }
  return null;
}

function toHex({ r, g, b }) {
  const h = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function mixColors(base, target, amount) {
  const a = parseRgb(base);
  const b = parseRgb(target);
  if (!a || !b) return base;
  const t = Math.max(0, Math.min(1, amount));
  return toHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

function withAlpha(color, alpha) {
  const rgb = parseRgb(color);
  if (!rgb) return color;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Number(a.toFixed(3))})`;
}

function colorDistance(c1, c2) {
  const a = parseRgb(c1);
  const b = parseRgb(c2);
  if (!a || !b) return 999;
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function relativeLuminance(color) {
  const rgb = parseRgb(color);
  if (!rgb) return null;
  const lin = c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
}

function contrastText(bg, darkText = '#141413', lightText = '#ffffff') {
  const lum = relativeLuminance(bg);
  if (lum === null) return lightText;
  return lum > 0.36 ? darkText : lightText;
}

function rgbHue(color) {
  const rgb = parseRgb(color);
  if (!rgb) return null;
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d < 0.05) return null; // achromatic
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = Math.round(h * 60);
  return h < 0 ? h + 360 : h;
}

function isGreenish(color) {
  const h = rgbHue(color);
  return h !== null && h >= 72 && h <= 172;
}

function isCoolAccent(color) {
  const h = rgbHue(color);
  return h !== null && h >= 170 && h <= 275;
}

function readThemeFile(t3Dir, themeId) {
  if (typeof themeId !== 'string' || !SAFE_THEME_ID_RE.test(themeId)) return null;
  const themesDir = path.join(t3Dir, 'themes');
  let realDir;
  try { realDir = fs.realpathSync(themesDir); } catch { return null; }
  const candidate = path.join(realDir, `${themeId}.json`);
  let realFile;
  try { realFile = fs.realpathSync(candidate); } catch { return null; }
  const rel = path.relative(realDir, realFile);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return readJsonCapped(realFile, MAX_THEME_BYTES);
}

function collectValidColors(obj) {
  const out = {};
  if (!isPlainObject(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const clean = sanitizeColor(v);
    if (clean) out[k] = clean;
  }
  return out;
}

function pick(tokens, keys, fallback) {
  for (const k of keys) {
    if (tokens[k]) return tokens[k];
  }
  return fallback;
}

function buildThemeVars(tokens, appearance, fonts) {
  const dark = appearance === 'dark';
  const fb = FALLBACK_PALETTES[dark ? 'dark' : 'light'];
  const mixTarget = dark ? '#ffffff' : '#000000';
  const invertTarget = dark ? '#000000' : '#ffffff';

  const canvas = pick(tokens, ['canvas', 'surface', 'sidebar'], fb.canvas);
  const sidebar = pick(tokens, ['sidebar', 'chrome', 'canvas'], mixColors(canvas, invertTarget, dark ? 0.14 : 0.03));
  const surface = pick(tokens, ['surface', 'canvas', 'sidebar'], canvas);

  let surfaceRaised = pick(tokens, ['surfaceRaised', 'surfaceOverlay', 'secondary', 'sidebarRowActive'], null);
  if (!surfaceRaised || colorDistance(surfaceRaised, surface) < 8) {
    surfaceRaised = mixColors(surface, mixTarget, dark ? 0.08 : 0.045);
  }
  let surface3 = pick(tokens, ['sidebarRowActive', 'border', 'toolbarControlHover'], null);
  if (!surface3 || colorDistance(surface3, surfaceRaised) < 8) {
    surface3 = mixColors(surfaceRaised, mixTarget, dark ? 0.08 : 0.045);
  }

  // Hover background on the bubble (which uses `surface`) must have clear contrast against `surface`.
  let hover = pick(tokens, ['sidebarRowHover', 'muted', 'surfaceRaised'], null);
  if (!hover || colorDistance(hover, surface) < 10) {
    hover = colorDistance(surfaceRaised, surface) >= 10
      ? surfaceRaised
      : mixColors(surface, mixTarget, dark ? 0.075 : 0.05);
  }

  const fg = pick(tokens, ['text', 'messageForeground', 'sidebarForeground'], fb.text);
  const fg2 = pick(tokens, ['textMuted', 'sidebarForeground', 'secondaryForeground'], mixColors(fg, surface, 0.25));
  const muted = pick(tokens, ['mutedForeground', 'sidebarMutedForeground', 'iconMuted', 'textMuted'], mixColors(fg, surface, 0.46));

  const border2 = pick(tokens, ['border', 'toolbarBorder', 'sidebarBorder'], mixColors(surface, mixTarget, dark ? 0.15 : 0.12));
  const border = pick(tokens, ['sidebarBorder', 'toolbarBorder'], mixColors(surface, mixTarget, dark ? 0.09 : 0.08));

  const accent = pick(tokens, ['accent', 'focus'], fb.accent);
  const accent2 = tokens.accent
    ? mixColors(accent, dark ? '#ffffff' : '#000000', dark ? 0.12 : 0.08)
    : fb.accent2;
  const accentFg = pick(tokens, ['accentForeground'], contrastText(accent));
  const accentSoft = pick(tokens, ['accentSurface'], withAlpha(accent, dark ? 0.18 : 0.13));

  const need = pick(tokens, ['warning'], fb.warning);
  const needSoft = pick(tokens, ['warningSurface'], withAlpha(need, dark ? 0.18 : 0.15));
  const needFg = contrastText(need, '#1d1300', '#ffffff');

  const fail = pick(tokens, ['error'], fb.error);
  const failSoft = pick(tokens, ['errorSurface'], withAlpha(fail, dark ? 0.18 : 0.14));
  const failFg = contrastText(fail, '#1c0c0b', '#ffffff');

  // Only adopt `update` for "done" when it reads as green/positive and isn't identical to accent or error.
  const rawUpdate = tokens.update;
  const done = (rawUpdate && isGreenish(rawUpdate) && colorDistance(rawUpdate, accent) > 20 && colorDistance(rawUpdate, fail) > 20)
    ? rawUpdate
    : fb.update;
  const doneSoft = (done === rawUpdate && tokens.updateSurface)
    ? tokens.updateSurface
    : withAlpha(done, dark ? 0.16 : 0.14);

  // Use the theme accent for running dots only when it's a cool blue/cyan/violet hue that stays distinct
  // from amber (waiting), green (done), and red (failed); otherwise use a clean harmonious blue.
  const run = (tokens.accent && isCoolAccent(accent) && colorDistance(accent, done) > 35)
    ? accent
    : fb.run;
  const runSoft = withAlpha(run, dark ? 0.15 : 0.13);

  const idle = pick(tokens, ['iconMuted', 'placeholder'], fb.idle);

  const bubbleBgSolid = surface;
  const bubbleBg = surface;
  const bubbleHeadBg = colorDistance(sidebar, surface) >= 6 ? sidebar : mixColors(surface, invertTarget, dark ? 0.16 : 0.03);
  const qaCandidate = dark ? pick(tokens, ['chrome', 'sidebar', 'surfaceOverlay'], surfaceRaised) : pick(tokens, ['surfaceOverlay', 'surfaceRaised', 'chrome'], surface);
  const qaBg = colorDistance(qaCandidate, hover) >= 8 ? qaCandidate : bubbleBgSolid;
  const bubbleShadow = dark
    ? '0 14px 34px -8px rgba(0, 0, 0, 0.50), 0 4px 12px -2px rgba(0, 0, 0, 0.30)'
    : '0 14px 32px -8px rgba(18, 22, 34, 0.18), 0 3px 10px -2px rgba(18, 22, 34, 0.09)';
  const panelShadow = dark
    ? '0 24px 60px rgba(0, 0, 0, 0.52), 0 2px 10px rgba(0, 0, 0, 0.35)'
    : '0 24px 60px rgba(20, 20, 19, 0.18), 0 2px 8px rgba(20, 20, 19, 0.10)';

  // Liquid Glass optical tokens harmonized with the active T3 Code theme.
  // High-opacity frosted satin glass (~95-97%) inherits the active theme palette and
  // subtle ambient tone without allowing sharp text from behind the window to bleed through.
  const glassTopBase = dark
    ? mixColors(surface, '#ffffff', 0.14)
    : mixColors(surface, '#ffffff', 0.65);
  const glassBottomBase = dark
    ? mixColors(surface, '#ffffff', 0.06)
    : mixColors(surface, '#eef1f8', 0.25);
  const glassHoverTopBase = dark
    ? mixColors(surface, '#ffffff', 0.20)
    : mixColors(surface, '#ffffff', 0.80);
  const glassHoverBottomBase = dark
    ? mixColors(surface, '#ffffff', 0.11)
    : mixColors(surface, '#ffffff', 0.45);
  const glassDoneTopBase = dark
    ? mixColors(surface, '#ffffff', 0.08)
    : mixColors(surface, '#ffffff', 0.42);
  const glassDoneBottomBase = dark
    ? mixColors(surface, '#ffffff', 0.02)
    : mixColors(surface, '#eef1f8', 0.30);

  const glassTop = withAlpha(glassTopBase, dark ? 0.96 : 0.96);
  const glassBottom = withAlpha(glassBottomBase, dark ? 0.97 : 0.95);
  const glassHoverTop = withAlpha(glassHoverTopBase, dark ? 0.97 : 0.98);
  const glassHoverBottom = withAlpha(glassHoverBottomBase, dark ? 0.98 : 0.97);
  const glassDoneTop = withAlpha(glassDoneTopBase, dark ? 0.95 : 0.95);
  const glassDoneBottom = withAlpha(glassDoneBottomBase, dark ? 0.96 : 0.94);
  const glassPillBg = dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.06)';
  const glassPillHover = dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(15, 23, 42, 0.10)';
  const glassOuterRing = dark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(15, 23, 42, 0.11)';

  const vars = {
    // Hover bubble (pet.css)
    '--bubble-bg': bubbleBg,
    '--bubble-bg-solid': bubbleBgSolid,
    '--bubble-head-bg': bubbleHeadBg,
    '--bubble-fg': fg,
    '--bubble-fg2': fg2,
    '--bubble-muted': muted,
    '--bubble-border': border2,
    '--bubble-divider': border,
    '--bubble-shadow': bubbleShadow,
    '--hover': hover,
    '--qa-bg': qaBg,
    // Liquid glass surface tokens
    '--glass-top': glassTop,
    '--glass-bottom': glassBottom,
    '--glass-hover-top': glassHoverTop,
    '--glass-hover-bottom': glassHoverBottom,
    '--glass-done-top': glassDoneTop,
    '--glass-done-bottom': glassDoneBottom,
    '--glass-pill-bg': glassPillBg,
    '--glass-pill-hover': glassPillHover,
    '--glass-outer-ring': glassOuterRing,
    // Panel (panel.css)
    '--bg': sidebar,
    '--bg2': canvas,
    '--surface': surface,
    '--surface2': surfaceRaised,
    '--surface3': surface3,
    '--border': border,
    '--border2': border2,
    '--fg': fg,
    '--fg2': fg2,
    '--muted': muted,
    // Shared brand & status tokens
    '--accent': accent,
    '--accent2': accent2,
    '--accent-fg': accentFg,
    '--accent-soft': accentSoft,
    '--need': need,
    '--need-fg': needFg,
    '--need-soft': needSoft,
    '--run': run,
    '--run-soft': runSoft,
    '--done': done,
    '--done-soft': doneSoft,
    '--fail': fail,
    '--fail-fg': failFg,
    '--fail-soft': failSoft,
    '--idle': idle,
    '--shadow': panelShadow,
  };

  if (fonts && fonts.sans) vars['--font-sans'] = `${fonts.sans}, ${DEFAULT_FONT_SANS}`;
  if (fonts && fonts.mono) vars['--font-mono'] = `${fonts.mono}, ${DEFAULT_FONT_MONO}`;

  return vars;
}

/**
 * Read T3 Code's current theme from `t3Dir` (~/.t3/userdata) and resolve all CSS variables.
 * Always returns a valid, sanitized theme payload (falling back cleanly if T3 Code is absent).
 */
function readT3Theme({ t3Dir = watcher.T3_DIR, systemDark = true } = {}) {
  const settings = readJsonCapped(path.join(t3Dir, 'settings.json'), MAX_JSON_BYTES) || {};
  const client = readJsonCapped(path.join(t3Dir, 'client-settings.json'), MAX_JSON_BYTES) || {};

  const pref = settings.defaultAppearance === 'dark' || settings.defaultAppearance === 'light'
    ? settings.defaultAppearance
    : 'system';
  const targetAppearance = pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;

  const rawId = typeof settings.defaultTheme === 'string' ? settings.defaultTheme.trim() : '';
  const themeId = SAFE_THEME_ID_RE.test(rawId) && rawId !== 'default' ? rawId : '';

  const fonts = {
    sans: sanitizeFont(client.fontFamilySans),
    mono: sanitizeFont(client.fontFamilyCode),
  };

  const file = themeId ? readThemeFile(t3Dir, themeId) : null;
  if (!file) {
    return {
      id: themeId || 'default',
      name: themeId || 'Default',
      source: settings.defaultAppearance || settings.defaultTheme ? 't3-default' : 'fallback',
      appearance: targetAppearance,
      vars: buildThemeVars({}, targetAppearance, fonts),
    };
  }

  const baseAppearance = file.appearance === 'light' ? 'light' : file.appearance === 'dark' ? 'dark' : targetAppearance;
  const baseTokens = collectValidColors({
    ...(file.canvas ? { canvas: file.canvas } : {}),
    ...(file.accent ? { accent: file.accent } : {}),
    ...(isPlainObject(file.colors) ? file.colors : {}),
  });

  let merged = baseTokens;
  let appearance = baseAppearance;
  if (isPlainObject(file.variants) && isPlainObject(file.variants[targetAppearance])) {
    merged = { ...baseTokens, ...collectValidColors(file.variants[targetAppearance]) };
    appearance = targetAppearance;
  } else if (baseAppearance === targetAppearance) {
    appearance = targetAppearance;
  }

  const name = typeof file.name === 'string' && file.name.trim()
    ? file.name.trim().slice(0, 64)
    : themeId;

  return {
    id: themeId,
    name,
    source: 't3',
    appearance,
    vars: buildThemeVars(merged, appearance, fonts),
  };
}

/**
 * Watch T3 Code's settings and themes folder and invoke `onChange(theme)` whenever
 * the resolved theme changes. Handles atomic file replacements and missing directories.
 */
function watchT3Theme({ t3Dir = watcher.T3_DIR, getSystemDark = () => true, onChange = () => {} } = {}) {
  let latest = readT3Theme({ t3Dir, systemDark: !!getSystemDark() });
  let latestKey = JSON.stringify(latest);
  let debounceTimer = null;
  let closed = false;
  const watchers = new Map();

  function refresh() {
    if (closed) return latest;
    attachWatchers();
    const next = readT3Theme({ t3Dir, systemDark: !!getSystemDark() });
    const nextKey = JSON.stringify(next);
    if (nextKey !== latestKey) {
      latest = next;
      latestKey = nextKey;
      try { onChange(next); } catch {}
    }
    return latest;
  }

  function scheduleRefresh() {
    if (closed) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(refresh, 150);
  }

  function watchDir(dir, filter) {
    if (closed || watchers.has(dir)) return;
    try {
      if (!fs.existsSync(dir)) return;
      const w = fs.watch(dir, { persistent: false }, (_ev, filename) => {
        if (!filename || !filter || filter(String(filename))) scheduleRefresh();
      });
      w.on('error', () => {
        try { w.close(); } catch {}
        watchers.delete(dir);
      });
      watchers.set(dir, w);
    } catch {}
  }

  function attachWatchers() {
    watchDir(t3Dir, name => name === 'settings.json' || name === 'client-settings.json' || name === 'themes');
    watchDir(path.join(t3Dir, 'themes'), name => name.endsWith('.json'));
  }

  attachWatchers();

  return {
    current: () => latest,
    refresh,
    close: () => {
      closed = true;
      clearTimeout(debounceTimer);
      for (const w of watchers.values()) {
        try { w.close(); } catch {}
      }
      watchers.clear();
    },
  };
}

module.exports = {
  readT3Theme,
  watchT3Theme,
  sanitizeColor,
  sanitizeFont,
  mixColors,
  contrastText,
};
