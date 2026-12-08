// Finds Codex-compatible pets (pet.json + 8x9 spritesheet, or 8x11 v2 with look rows; rows 0-8 are used) in ~/.codex/pets and the app's own pets folder.
const fs = require('fs');
const path = require('path');
const os = require('os');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const CODEX_PETS = path.join(CODEX_HOME, 'pets');
// Pets shipped with the app (Scout is the default). A Codex pet with the same id takes priority.
const BUNDLED_PETS = path.join(__dirname, '..', 'assets', 'pets');

// Codex pet atlas contract (from the hatch-pet skill: references/animation-rows.md).
const ATLAS = {
  columns: 8, rows: 9, cellWidth: 192, cellHeight: 208, width: 1536, height: 1872,
  states: {
    idle:            { row: 0, durations: [280, 110, 110, 140, 140, 320] },
    'running-right': { row: 1, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
    'running-left':  { row: 2, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
    waving:          { row: 3, durations: [140, 140, 140, 280] },
    jumping:         { row: 4, durations: [140, 140, 140, 140, 280] },
    failed:          { row: 5, durations: [140, 140, 140, 140, 140, 140, 140, 240] },
    waiting:         { row: 6, durations: [150, 150, 150, 150, 150, 260] },
    running:         { row: 7, durations: [120, 120, 120, 120, 120, 220] },
    review:          { row: 8, durations: [150, 150, 150, 150, 150, 280] },
  },
};

const ALLOWED_SHEET_EXTS = new Set(['.webp', '.png']);
const MAX_SHEET_BYTES = 20 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

function hasImageMagic(buf, ext) {
  if (!Buffer.isBuffer(buf)) return false;
  const e = String(ext || '').toLowerCase();
  if (e === '.png') {
    return buf.length >= 8
      && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (e === '.webp') {
    return buf.length >= 12
      && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
  }
  if (e === '.jpg' || e === '.jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  return false;
}

function isStrictlyInside(realBase, realTarget) {
  const rel = path.relative(realBase, realTarget);
  return !!(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function cleanManifestString(v, fallback, maxLen) {
  const s = (typeof v === 'string' && v.trim()) ? v.trim() : fallback;
  return String(s || '').slice(0, maxLen);
}

function readPet(dir) {
  try {
    const realDir = fs.realpathSync(dir);
    const realManifest = fs.realpathSync(path.join(realDir, 'pet.json'));
    if (!isStrictlyInside(realDir, realManifest)) return null;
    const manifestStat = fs.statSync(realManifest);
    if (!manifestStat.isFile() || manifestStat.size <= 0 || manifestStat.size > MAX_MANIFEST_BYTES) return null;

    const manifest = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;

    const baseId = path.basename(realDir);
    const id = cleanManifestString(manifest.id, baseId, 80);
    const displayName = cleanManifestString(manifest.displayName, id, 80);
    const description = cleanManifestString(manifest.description, '', 300);
    const sheetRel = cleanManifestString(manifest.spritesheetPath, 'spritesheet.webp', 260);
    if (path.isAbsolute(sheetRel)) return null;

    const realSheet = fs.realpathSync(path.join(realDir, sheetRel));
    if (!isStrictlyInside(realDir, realSheet)) return null;

    const stat = fs.statSync(realSheet);
    const ext = path.extname(realSheet).toLowerCase();
    if (!stat.isFile() || !ALLOWED_SHEET_EXTS.has(ext) || stat.size <= 0 || stat.size > MAX_SHEET_BYTES) return null;

    const header = Buffer.alloc(12);
    const fd = fs.openSync(realSheet, 'r');
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!hasImageMagic(header.subarray(0, bytesRead), ext)) return null;

    return {
      id,
      displayName,
      description,
      dir: realDir,
      spritesheet: realSheet,
      mtime: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function listPets(extraDirs = []) {
  const roots = [CODEX_PETS, ...extraDirs, BUNDLED_PETS];
  const seen = new Map();
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const pet = readPet(path.join(root, e.name));
      if (pet && !seen.has(pet.id)) seen.set(pet.id, pet);
    }
  }
  return [...seen.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

module.exports = { listPets, readPet, hasImageMagic, ATLAS, CODEX_HOME, CODEX_PETS, BUNDLED_PETS };
