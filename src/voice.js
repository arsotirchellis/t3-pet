// Inherits voice transcription from the local T3 Code installation with zero duplicate settings:
// - Reads T3 Code's speech options (~/.t3/userdata/client-settings.json & settings.json) and
//   active transcription destination (Local model, Cloud speech provider, or macOS Apple Speech)
//   from T3 Code's Chromium Local Storage.
// - Streams 16 kHz mono Float32 PCM to T3 Code's `/ws/voice` WebSocket (for live streaming preview)
//   or sends it to `/api/voice/transcribe`, `/api/voice/cloud/:provider/transcribe`, or T3's bundled
//   `t3-apple-speech` helper, and optionally runs T3's `/api/voice/post-process` cleanup.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const watcher = require('./watcher');
const { IS_MAC, IS_WIN, defaultT3App, killTree } = require('./platform');

const SAMPLE_RATE = 16000;
const MAX_DURATION_SEC = 5 * 60;
const MAX_PCM_BYTES = SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_DURATION_SEC; // 19,200,000 bytes
const MAX_OPTIONS_BYTES = 300000;
const MAX_STREAM_CHUNK_BYTES = 64000; // T3 server rejects WS binary frames > 64,000 bytes
const MAX_JSON_BYTES = 512 * 1024;
const CLOUD_PROVIDERS = ['openai', 'xai', 'elevenlabs', 'openrouter'];
const CLOUD_PROVIDER_LABELS = {
  openai: 'OpenAI',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  elevenlabs: 'ElevenLabs',
};
const VOICE_AUDIO_GRANT_KEY = 't3code:voice-audio-grant:v1';
const VOICE_CLEANUP_GRANT_KEY = 't3code:voice-cleanup-grant:v1';
const T3_DESKTOP_ORIGINS = ['t3code://app', 't3code-dev://app'];

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readJsonCapped(filePath, maxBytes = MAX_JSON_BYTES) {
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

// ============================================================================
// Pure-JS read-only Chromium LevelDB reader (safe while T3 Code is running)
// ============================================================================
const LOG_BLOCK_SIZE = 32768;
const LOG_HEADER_SIZE = 7;
const BLOCK_TRAILER_SIZE = 5;
const TABLE_FOOTER_SIZE = 48;
const textDecoderUtf8 = new TextDecoder('utf-8');
const textDecoderUtf16 = new TextDecoder('utf-16le', { ignoreBOM: true });

function decodeLatin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    out += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return out;
}

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0x82f63b78) : (crc >>> 1);
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32c(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC32C_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function unmaskCrc(masked) {
  const rotated = (masked - 0xa282ead8) >>> 0;
  return ((rotated >>> 17) | (rotated << 15)) >>> 0;
}

function readUint32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)) + bytes[offset + 3] * 16777216;
}

class ByteReader {
  constructor(bytes, offset = 0) {
    this.bytes = bytes;
    this.offset = offset;
  }
  get done() { return this.offset >= this.bytes.length; }
  byte() {
    if (this.offset >= this.bytes.length) throw new Error('unexpected end of LevelDB data');
    return this.bytes[this.offset++];
  }
  varint() {
    let result = 0;
    let multiplier = 1;
    for (let shift = 0; shift < 64; shift += 7) {
      const b = this.byte();
      result += (b & 127) * multiplier;
      if ((b & 128) === 0) return result;
      multiplier *= 128;
    }
    throw new Error('LevelDB varint too long');
  }
  take(length) {
    if (length < 0 || this.offset + length > this.bytes.length) throw new Error('LevelDB slice out of range');
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
  lengthPrefixed() {
    return this.take(this.varint());
  }
}

function decompressSnappy(input) {
  const reader = new ByteReader(input);
  const expectedLen = reader.varint();
  if (expectedLen > 32 * 1024 * 1024) throw new Error('snappy block too large');
  const output = new Uint8Array(expectedLen);
  let written = 0;
  while (!reader.done) {
    const tag = reader.byte();
    const kind = tag & 3;
    if (kind === 0) {
      let length = tag >>> 2;
      if (length >= 60) {
        const extra = length - 59;
        length = 0;
        for (let i = 0; i < extra; i++) length += reader.byte() * (256 ** i);
      }
      length += 1;
      if (written + length > output.length) throw new Error('snappy literal overflow');
      output.set(reader.take(length), written);
      written += length;
      continue;
    }
    let length;
    let offset;
    if (kind === 1) {
      length = 4 + ((tag >>> 2) & 7);
      offset = ((tag >>> 5) << 8) | reader.byte();
    } else if (kind === 2) {
      length = (tag >>> 2) + 1;
      offset = reader.byte() | (reader.byte() << 8);
    } else {
      length = (tag >>> 2) + 1;
      offset = readUint32LE(reader.take(4), 0);
    }
    if (offset === 0 || offset > written || written + length > output.length) throw new Error('snappy copy out of range');
    for (let i = 0; i < length; i++) {
      output[written] = output[written - offset];
      written++;
    }
  }
  if (written !== output.length) throw new Error('snappy output length mismatch');
  return output;
}

function readLogRecords(bytes) {
  const records = [];
  let pending = null;
  let offset = 0;
  while (offset + LOG_HEADER_SIZE <= bytes.length) {
    const blockRemaining = LOG_BLOCK_SIZE - (offset % LOG_BLOCK_SIZE);
    if (blockRemaining < LOG_HEADER_SIZE) {
      offset += blockRemaining;
      continue;
    }
    const length = bytes[offset + 4] | (bytes[offset + 5] << 8);
    const type = bytes[offset + 6];
    const end = offset + LOG_HEADER_SIZE + length;
    const fitsBlock = LOG_HEADER_SIZE + length <= blockRemaining;
    if (fitsBlock && end > bytes.length) break;
    const typeAndPayload = bytes.subarray(offset + 6, end);
    if (type === 0 || !fitsBlock || crc32c(typeAndPayload) !== unmaskCrc(readUint32LE(bytes, offset))) {
      offset += blockRemaining;
      pending = null;
      continue;
    }
    const payload = typeAndPayload.subarray(1);
    offset = end;
    if (type === 1) {
      records.push(payload);
      pending = null;
    } else if (type === 2) {
      pending = [payload];
    } else if (type === 3 && pending) {
      pending.push(payload);
    } else if (type === 4 && pending) {
      pending.push(payload);
      const total = pending.reduce((sum, part) => sum + part.length, 0);
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const part of pending) {
        merged.set(part, pos);
        pos += part.length;
      }
      records.push(merged);
      pending = null;
    } else {
      pending = null;
    }
  }
  return records;
}

function readManifest(bytes) {
  const tables = new Set();
  let logNumber = 0;
  let previousLogNumber = 0;
  for (const record of readLogRecords(bytes)) {
    const reader = new ByteReader(record);
    while (!reader.done) {
      const tag = reader.varint();
      switch (tag) {
        case 1: reader.lengthPrefixed(); break;
        case 2: logNumber = reader.varint(); break;
        case 3:
        case 4: reader.varint(); break;
        case 5: reader.varint(); reader.lengthPrefixed(); break;
        case 6: reader.varint(); tables.delete(reader.varint()); break;
        case 7:
          reader.varint();
          tables.add(reader.varint());
          reader.varint();
          reader.lengthPrefixed();
          reader.lengthPrefixed();
          break;
        case 9: previousLogNumber = reader.varint(); break;
        default: throw new Error(`unknown manifest tag ${tag}`);
      }
    }
  }
  return { tables: [...tables], logNumber, previousLogNumber };
}

function recordLdbEntry(entries, key, entry) {
  const id = decodeLatin1(key);
  const existing = entries.get(id);
  if (!existing || existing.entry.sequence < entry.sequence) {
    entries.set(id, { key, entry });
  }
}

function readWriteBatch(entries, batch) {
  if (batch.length < 12) throw new Error('write batch too short');
  const sequence = readUint32LE(batch, 0) + readUint32LE(batch, 4) * 4294967296;
  const count = readUint32LE(batch, 8);
  const reader = new ByteReader(batch, 12);
  for (let i = 0; i < count; i++) {
    const type = reader.byte();
    const key = reader.lengthPrefixed();
    if (type === 1) {
      recordLdbEntry(entries, key, { sequence: sequence + i, value: reader.lengthPrefixed() });
    } else if (type === 0) {
      recordLdbEntry(entries, key, { sequence: sequence + i, value: null });
    } else {
      throw new Error(`unknown write batch record type ${type}`);
    }
  }
}

function readBlock(table, reader) {
  const offset = reader.varint();
  const size = reader.varint();
  if (offset + size + BLOCK_TRAILER_SIZE > table.length) throw new Error('block handle out of range');
  const contents = table.subarray(offset, offset + size);
  const compression = table[offset + size];
  const checksum = unmaskCrc(readUint32LE(table, offset + size + 1));
  if (crc32c(table.subarray(offset, offset + size + 1)) !== checksum) throw new Error('block checksum mismatch');
  if (compression === 0) return contents;
  if (compression === 1) return decompressSnappy(contents);
  throw new Error(`unsupported block compression ${compression}`);
}

function* blockEntries(block) {
  if (block.length < 4) throw new Error('block too short');
  const restartCount = readUint32LE(block, block.length - 4);
  const limit = block.length - 4 - restartCount * 4;
  if (limit < 0) throw new Error('restart array out of range');
  const reader = new ByteReader(block.subarray(0, limit));
  let key = new Uint8Array(0);
  while (!reader.done) {
    const shared = reader.varint();
    const unshared = reader.varint();
    const valueLen = reader.varint();
    if (shared > key.length) throw new Error('block key prefix out of range');
    const nextKey = new Uint8Array(shared + unshared);
    nextKey.set(key.subarray(0, shared));
    nextKey.set(reader.take(unshared), shared);
    key = nextKey;
    yield [key, reader.take(valueLen)];
  }
}

function readTable(entries, table) {
  if (table.length < TABLE_FOOTER_SIZE) throw new Error('table too short');
  const footer = new ByteReader(table, table.length - TABLE_FOOTER_SIZE);
  footer.varint(); // metaindex offset
  footer.varint(); // metaindex size
  const index = readBlock(table, footer);
  for (const [, handle] of blockEntries(index)) {
    const block = readBlock(table, new ByteReader(handle));
    for (const [internalKey, value] of blockEntries(block)) {
      if (internalKey.length < 8) throw new Error('internal key too short');
      const trailerOffset = internalKey.length - 8;
      const trailer = readUint32LE(internalKey, trailerOffset) + readUint32LE(internalKey, trailerOffset + 4) * 4294967296;
      const type = trailer % 256;
      const sequence = Math.floor(trailer / 256);
      recordLdbEntry(entries, internalKey.subarray(0, trailerOffset), {
        sequence,
        value: type === 1 ? value : null,
      });
    }
  }
}

function decodeChromiumString(bytes) {
  if (!bytes || bytes.length === 0) return null;
  const body = bytes.subarray(1);
  if (bytes[0] === 1) return decodeLatin1(body);
  if (bytes[0] === 0 && body.length % 2 === 0) return textDecoderUtf16.decode(body);
  return null;
}

/**
 * Read Chromium Local Storage keys for any of `origins` directly from a LevelDB folder.
 * Returns a Map<string, string> (empty if absent or unreadable).
 */
function readChromiumLocalStorage(directory, origins = T3_DESKTOP_ORIGINS) {
  const items = new Map();
  if (!directory || !fs.existsSync(directory)) return items;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const current = textDecoderUtf8.decode(fs.readFileSync(path.join(directory, 'CURRENT'))).trim();
      if (!/^MANIFEST-\d+$/.test(current)) return items;
      const manifestPath = path.join(directory, current);
      const manifest = fs.readFileSync(manifestPath);
      const live = readManifest(manifest);
      const dirFiles = fs.readdirSync(directory);
      const logs = dirFiles
        .map(name => /^(\d+)\.log$/.exec(name))
        .filter(m => m && (Number(m[1]) >= live.logNumber || Number(m[1]) === live.previousLogNumber))
        .sort((a, b) => Number(a[1]) - Number(b[1]))
        .map(m => m[0]);

      const entries = new Map();
      for (const number of live.tables) {
        const stem = String(number).padStart(6, '0');
        let bytes = null;
        try { bytes = fs.readFileSync(path.join(directory, `${stem}.ldb`)); } catch {}
        if (!bytes) {
          try { bytes = fs.readFileSync(path.join(directory, `${stem}.sst`)); } catch {}
        }
        if (bytes) readTable(entries, bytes);
      }
      for (const name of logs) {
        const bytes = fs.readFileSync(path.join(directory, name));
        for (const batch of readLogRecords(bytes)) readWriteBatch(entries, batch);
      }

      const currentAfter = textDecoderUtf8.decode(fs.readFileSync(path.join(directory, 'CURRENT'))).trim();
      const manifestAfter = fs.statSync(manifestPath);
      if (currentAfter !== current || Number(manifestAfter.size) !== manifest.length) {
        continue; // concurrent compaction: retry once
      }

      const prefixes = origins.map(o => `_${o}\u0000`);
      for (const [id, { key: rawKey, entry }] of entries) {
        if (entry.value === null) continue;
        const prefix = prefixes.find(p => id.startsWith(p));
        if (!prefix) continue;
        const key = decodeChromiumString(rawKey.subarray(prefix.length));
        const val = decodeChromiumString(entry.value);
        if (key !== null && val !== null) items.set(key, val);
      }
      return items;
    } catch {
      if (attempt === 1) return items;
    }
  }
  return items;
}

function defaultAppDataDir() {
  if (IS_MAC) return path.join(os.homedir(), 'Library', 'Application Support');
  if (IS_WIN) return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function findT3LocalStorageDirs(appDataDir = defaultAppDataDir()) {
  if (!appDataDir) return [];
  const names = ['t3code-v2', 'T3 Code (Beta)', 'T3 Code (Alpha)', 't3code'];
  const found = [];
  for (const name of names) {
    const dir = path.join(appDataDir, name, 'Local Storage', 'leveldb');
    try {
      if (fs.existsSync(path.join(dir, 'CURRENT'))) found.push(dir);
    } catch {}
  }
  return found;
}

function resolveGrantFromStorage(storage) {
  if (!storage || storage.size === 0) return { grant: null, explicitOff: false, cleanupEnabled: false };
  let rawAudio = null;
  try {
    const s = storage.get(VOICE_AUDIO_GRANT_KEY);
    if (s) rawAudio = JSON.parse(s);
  } catch {}
  let resolved = rawAudio;
  if (isPlainObject(rawAudio) && 'pending' in rawAudio) {
    const pending = rawAudio.pending;
    const saved = pending && pending.id ? storage.get(`${VOICE_AUDIO_GRANT_KEY}:saved:${pending.id}`) : null;
    if (saved === 'true') resolved = pending;
    else if (saved === null || saved === undefined) resolved = rawAudio.previous;
    else resolved = 'off';
  }
  const explicitOff = resolved === 'off';
  const grant = isPlainObject(resolved) && isPlainObject(resolved.destination) ? resolved : null;

  let cleanupGrant = null;
  try {
    const c = storage.get(VOICE_CLEANUP_GRANT_KEY);
    if (c) cleanupGrant = JSON.parse(c);
  } catch {}
  const cleanupEnabled = typeof cleanupGrant === 'string' && cleanupGrant.trim().length > 0;
  return { grant, explicitOff, cleanupEnabled };
}

// ============================================================================
// Wire codecs & option normalization (matches T3 Code's exact HTTP/WS schema)
// ============================================================================
function normalizeCustomWords(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.term !== 'string') continue;
    const term = item.term.trim();
    if (!term || term.length > 50) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const aliases = [];
    if (Array.isArray(item.aliases)) {
      const seenAlias = new Set([key]);
      for (const a of item.aliases) {
        if (typeof a !== 'string') continue;
        const clean = a.trim();
        if (!clean || clean.length > 50) continue;
        const aKey = clean.toLowerCase();
        if (seenAlias.has(aKey)) continue;
        seenAlias.add(aKey);
        aliases.push(clean);
        if (aliases.length >= 8) break;
      }
    }
    out.push({ term, aliases });
  }
  return out;
}

function mergeSpeechWords(personal, project, hints = []) {
  const customWords = normalizeCustomWords([...(personal || []), ...(project || [])]);
  const termSet = new Set(customWords.map(w => w.term.toLowerCase()));
  const cleanHints = [];
  const seenHints = new Set();
  for (const h of hints) {
    if (typeof h !== 'string') continue;
    const clean = h.trim();
    if (!clean || clean.length > 50) continue;
    const lower = clean.toLowerCase();
    if (termSet.has(lower) || seenHints.has(lower)) continue;
    seenHints.add(lower);
    cleanHints.push(clean);
    if (cleanHints.length >= 8) break;
  }
  return { speechCustomWords: customWords, speechHints: cleanHints };
}

function readT3VoiceConfig({ t3Dir = watcher.T3_DIR, appDataDir = defaultAppDataDir(), projectName = '' } = {}) {
  const client = readJsonCapped(path.join(t3Dir, 'client-settings.json')) || {};
  const server = readJsonCapped(path.join(t3Dir, 'settings.json')) || {};

  let storageInfo = { grant: null, explicitOff: false, cleanupEnabled: false };
  for (const dir of findT3LocalStorageDirs(appDataDir)) {
    const items = readChromiumLocalStorage(dir);
    if (items.has(VOICE_AUDIO_GRANT_KEY) || items.has(VOICE_CLEANUP_GRANT_KEY)) {
      storageInfo = resolveGrantFromStorage(items);
      break;
    }
  }

  const rawLang = typeof client.speechLanguage === 'string' ? client.speechLanguage.trim() : '';
  const speechLanguage = rawLang.length >= 2 && rawLang.length <= 16 ? rawLang : 'auto';
  const speechTranslateToEnglish = client.speechTranslateToEnglish === true;
  const speechSilenceFiltering = client.speechSilenceFiltering !== false;
  const speechStreaming = client.speechStreaming !== false;
  const speechRemoveFillerWords = client.speechRemoveFillerWords !== false;
  const rawCue = typeof client.speechCorrectionWord === 'string' ? client.speechCorrectionWord.trim().slice(0, 50) : '';
  const rawPrompt = isPlainObject(client.speechPostProcessingPrompt) ? client.speechPostProcessingPrompt : {};
  const speechPostProcessingPrompt = {
    mode: rawPrompt.mode === 'custom' ? 'custom' : 'default',
    customInstructions: typeof rawPrompt.customInstructions === 'string' ? rawPrompt.customInstructions.slice(0, 10000) : '',
  };

  const postProcessModel = isPlainObject(server.speechPostProcessingModelSelection) ? server.speechPostProcessingModelSelection : null;
  const postProcessActive = !!(postProcessModel && storageInfo.cleanupEnabled);
  const correctionCue = postProcessActive && rawCue ? rawCue : '';

  const { speechCustomWords, speechHints } = mergeSpeechWords(
    client.speechCustomWords,
    server.speechProjectCustomWords,
    [correctionCue, projectName]
  );

  const options = {
    speechLanguage,
    speechTranslateToEnglish,
    speechCustomWords,
    ...(speechHints.length > 0 ? { speechHints } : {}),
    speechRemoveFillerWords,
    ...(correctionCue ? { speechCorrectionWord: correctionCue } : {}),
    speechSilenceFiltering,
  };

  const postProcessOptions = postProcessActive
    ? {
        speechCustomWords,
        speechPostProcessingPrompt,
        ...(correctionCue ? { speechCorrectionWord: correctionCue } : {}),
      }
    : null;

  return {
    options,
    speechStreaming,
    destination: storageInfo.grant ? storageInfo.grant.destination : null,
    explicitOff: storageInfo.explicitOff,
    postProcessOptions,
    postProcessActive,
    speechModelId: typeof server.speechModelId === 'string' ? server.speechModelId : null,
  };
}

function encodeSpeechPcmRequest(pcmBytes, options) {
  const pcm = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
  if (pcm.byteLength === 0 || pcm.byteLength > MAX_PCM_BYTES || pcm.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new Error('Invalid PCM audio payload.');
  }
  const optJson = JSON.stringify(options || {});
  const optBytes = Buffer.from(optJson, 'utf8');
  if (optBytes.byteLength > MAX_OPTIONS_BYTES) {
    throw new Error('Speech transcription options are too large.');
  }
  const payload = new Uint8Array(4 + optBytes.byteLength + pcm.byteLength);
  new DataView(payload.buffer, payload.byteOffset, payload.byteLength).setUint32(0, optBytes.byteLength, true);
  payload.set(optBytes, 4);
  payload.set(pcm, 4 + optBytes.byteLength);
  return payload;
}

function decodeSpeechPcmRequest(payloadBytes) {
  const buf = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
  if (buf.byteLength < 4) throw new Error('Missing speech options.');
  const optLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, true);
  if (optLen > MAX_OPTIONS_BYTES || 4 + optLen >= buf.byteLength) {
    throw new Error('Invalid speech options length.');
  }
  const options = JSON.parse(textDecoderUtf8.decode(buf.subarray(4, 4 + optLen)));
  return { pcm: buf.subarray(4 + optLen), options };
}

/** 16 kHz mono Float32LE PCM -> 16-bit PCM RIFF/WAVE for Apple Speech helper. */
function encodeSpeechWav(pcmBytes) {
  const raw = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
  if (raw.byteLength === 0 || raw.byteLength > MAX_PCM_BYTES || raw.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new Error('Invalid PCM audio payload.');
  }
  const aligned = raw.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0 ? raw : new Uint8Array(raw);
  const samples = new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / Float32Array.BYTES_PER_ELEMENT);
  const wav = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(wav.buffer);
  const ascii = (offset, s) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0;
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return wav;
}

function clipDraftWindow(draftText, selection) {
  const text = typeof draftText === 'string' ? draftText : '';
  const rawStart = selection && Number.isFinite(selection.start) ? Math.floor(selection.start) : text.length;
  const rawEnd = selection && Number.isFinite(selection.end) ? Math.floor(selection.end) : rawStart;
  const start = Math.max(0, Math.min(rawStart, text.length));
  const end = Math.max(start, Math.min(rawEnd, text.length));
  const pad = 1024;
  const before = text.slice(Math.max(0, start - pad), start);
  const selected = text.slice(start, Math.min(end, start + pad));
  const after = text.slice(end, end + pad);
  return {
    text: before + selected + after,
    selection: { start: before.length, end: before.length + selected.length },
  };
}

// ============================================================================
// Apple Speech helper (reuses T3 Code.app's bundled `t3-apple-speech` on macOS 26+)
// ============================================================================
function findAppleSpeechHelper(t3App) {
  if (!IS_MAC) return null;
  const major = Number.parseInt(os.release(), 10);
  if (!Number.isFinite(major) || major < 25) return null;
  const candidates = [];
  if (typeof t3App === 'string' && t3App.endsWith('.app')) candidates.push(t3App);
  const def = defaultT3App();
  if (def && !candidates.includes(def)) candidates.push(def);
  for (const extra of ['/Applications/T3 Code (Beta).app', '/Applications/T3 Code.app']) {
    if (!candidates.includes(extra)) candidates.push(extra);
  }
  for (const appBundle of candidates) {
    const bin = path.join(appBundle, 'Contents', 'Resources', 'apple-speech', 't3-apple-speech');
    try {
      if (fs.statSync(bin).isFile()) return bin;
    } catch {}
  }
  return null;
}

function runAppleSpeechHelper(helperPath, args, { timeoutMs = 180000, signal = null } = {}) {
  return new Promise(resolve => {
    if (!helperPath || (signal && signal.aborted)) {
      resolve({ ok: false, code: signal && signal.aborted ? 'aborted' : 'unavailable' });
      return;
    }
    let child;
    try {
      child = spawn(helperPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ ok: false, code: 'failed' });
      return;
    }
    const outChunks = [];
    let outBytes = 0;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      killTree(child);
      finish({ ok: false, code: 'aborted' });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, code: 'timeout' });
    }, timeoutMs);
    child.stdout.on('data', d => {
      if (settled) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      outBytes += buf.byteLength;
      if (outBytes > 2 * 1024 * 1024) {
        killTree(child);
        finish({ ok: false, code: 'failed' });
        return;
      }
      outChunks.push(buf);
    });
    child.on('error', () => finish({ ok: false, code: 'failed' }));
    child.on('close', code => {
      if (settled) return;
      if (code === 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(outChunks).toString('utf8'));
          if (parsed && typeof parsed.value === 'string') {
            return finish({ ok: true, value: parsed.value });
          }
        } catch {}
        return finish({ ok: false, code: 'failed' });
      }
      if (code === 2) return finish({ ok: false, code: 'unsupported-locale' });
      if (code === 3) return finish({ ok: false, code: 'unavailable' });
      return finish({ ok: false, code: 'failed' });
    });
  });
}

function matchAppleLocale(supported, preferred) {
  if (!Array.isArray(supported) || !supported.length) return null;
  if (typeof preferred === 'string' && preferred && preferred !== 'auto') {
    const norm = s => s.toLowerCase().replace(/_/g, '-');
    const target = norm(preferred);
    const exact = supported.find(l => norm(l) === target);
    if (exact) return exact;
    const base = target.split('-')[0];
    const partial = supported.find(l => norm(l).split('-')[0] === base);
    if (partial) return partial;
  }
  const sysLocale = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return 'en-US'; }
  })();
  const norm = s => String(s || '').toLowerCase().replace(/_/g, '-');
  const sysNorm = norm(sysLocale);
  return supported.find(l => norm(l) === sysNorm)
    || supported.find(l => norm(l).split('-')[0] === sysNorm.split('-')[0])
    || supported[0];
}

// ============================================================================
// VoiceSessionManager: manages capture sessions, live WS streaming, and batch transcription
// ============================================================================
class VoiceSessionManager {
  /**
   * @param {object} o
   * @param {import('./t3client').T3Client} o.client
   * @param {() => object} [o.getSettings]
   * @param {string} [o.t3Dir]
   * @param {string} [o.appDataDir]
   * @param {(ev: { sessionId: string, committed: string, tentative: string }) => void} [o.onPreview]
   * @param {(line: string) => void} [o.log]
   * @param {typeof WebSocket} [o.WebSocketImpl]
   * @param {(helperPath: string, args: string[], opts?: object) => Promise<object>} [o.execAppleSpeech]
   * @param {(t3App?: string) => string|null} [o.findAppleSpeech]
   */
  constructor({
    client,
    getSettings = () => ({}),
    t3Dir = watcher.T3_DIR,
    appDataDir = defaultAppDataDir(),
    onPreview = () => {},
    log = () => {},
    WebSocketImpl = globalThis.WebSocket,
    execAppleSpeech = runAppleSpeechHelper,
    findAppleSpeech = findAppleSpeechHelper,
  }) {
    this.client = client;
    this.getSettings = getSettings;
    this.t3Dir = t3Dir;
    this.appDataDir = appDataDir;
    this.onPreview = onPreview;
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;
    this.execAppleSpeech = execAppleSpeech;
    this.findAppleSpeech = findAppleSpeech;
    this.active = null;
    this.appleLocalesCache = null;
  }

  async _probeLocalStatus(signal) {
    try {
      const { res, json } = await this.client.voiceFetch('/api/voice/status', { method: 'GET', timeoutMs: 8000, signal });
      if (res.ok && json) return json;
      return null;
    } catch {
      return null;
    }
  }

  async _probeCloudKeys(signal) {
    try {
      const { res, json } = await this.client.voiceFetch('/api/voice/cloud/keys', { method: 'GET', timeoutMs: 8000, signal });
      if (res.ok && json) return json;
      return null;
    } catch {
      return null;
    }
  }

  async _probeOpenRouterModel(signal) {
    try {
      const { res, json } = await this.client.voiceFetch('/api/voice/cloud/openrouter/models', { method: 'GET', timeoutMs: 10000, signal });
      if (res.ok && json && Array.isArray(json.models) && json.models[0] && typeof json.models[0].id === 'string') {
        return json.models[0].id;
      }
      return null;
    } catch {
      return null;
    }
  }

  async _probeAppleSpeech(speechLanguage, signal) {
    const s = this.getSettings() || {};
    const helperPath = this.findAppleSpeech(s.t3App);
    if (!helperPath) return null;
    if (!this.appleLocalesCache) {
      const r = await this.execAppleSpeech(helperPath, ['available'], { timeoutMs: 10000, signal });
      if (!r || !r.ok || !r.value) return null;
      this.appleLocalesCache = r.value.split(',').map(x => x.trim()).filter(Boolean);
    }
    if (!this.appleLocalesCache.length) return null;
    const locale = matchAppleLocale(this.appleLocalesCache, speechLanguage);
    if (!locale) return null;
    return {
      kind: 'apple',
      label: 'Apple Speech',
      helperPath,
      locale,
      supportsStreaming: false,
    };
  }

  async resolveTarget(config, { signal = null } = {}) {
    const dest = config.destination;

    // 1. Honor explicit Apple Speech destination configured in T3 Code (works even if T3 server is stopped).
    if (dest && dest.kind === 'device') {
      const apple = await this._probeAppleSpeech(config.options.speechLanguage, signal);
      if (apple) return { ok: true, target: apple };
      return {
        ok: false,
        code: 'unavailable',
        error: 'Apple Speech is selected in T3 Code, but is not available on this Mac.',
        needsT3Setup: true,
      };
    }

    const serverUp = this.client && typeof this.client.serverRunning === 'function' ? this.client.serverRunning() : true;
    if (!serverUp) {
      // Even if T3 server is closed, allow Apple Speech fallback only when explicitly not configured for server.
      return {
        ok: false,
        code: 'not-running',
        error: 'T3 Code is not running. Open T3 Code to use transcription.',
        needsT3Setup: true,
      };
    }

    // 2. Honor explicit Cloud destination configured in T3 Code.
    if (dest && dest.kind === 'cloud' && CLOUD_PROVIDERS.includes(dest.provider)) {
      const keys = await this._probeCloudKeys(signal);
      if (keys && keys[dest.provider]) {
        let model = typeof dest.model === 'string' && dest.model.trim() ? dest.model.trim() : undefined;
        if (dest.provider === 'openrouter' && !model) {
          model = await this._probeOpenRouterModel(signal);
        }
        if (dest.provider !== 'openrouter' || model) {
          return {
            ok: true,
            target: {
              kind: 'cloud',
              provider: dest.provider,
              model,
              label: CLOUD_PROVIDER_LABELS[dest.provider] || dest.provider,
              supportsStreaming: false,
            },
          };
        }
        return {
          ok: false,
          code: 'missing-model',
          error: 'Choose an OpenRouter speech model in T3 Code → Settings → Voice.',
          needsT3Setup: true,
        };
      }
      return {
        ok: false,
        code: 'missing-key',
        error: `${CLOUD_PROVIDER_LABELS[dest.provider] || dest.provider} is selected in T3 Code, but its API key is missing.`,
        needsT3Setup: true,
      };
    }

    // 3. Local T3 environment transcription (explicit environment destination OR auto-detect).
    const status = await this._probeLocalStatus(signal);
    if (status && status.supported && status.state !== 'missing-model') {
      const supportsStreaming = !!(config.speechStreaming && (status.supportsStreaming || status.supportsBufferedStreaming));
      return {
        ok: true,
        target: {
          kind: 'local',
          label: status.model || 'T3 Code',
          status,
          supportsStreaming,
        },
      };
    }

    // If T3 Code explicitly chose an environment whose model isn't downloaded yet, explain clearly.
    if (dest && dest.kind === 'environment') {
      const reason = status && !status.supported && status.reason
        ? status.reason
        : 'Download a speech model in T3 Code → Settings → Voice first.';
      return {
        ok: false,
        code: status && status.state === 'missing-model' ? 'missing-model' : 'unavailable',
        error: reason,
        needsT3Setup: true,
      };
    }

    // 4. Auto-detect fallback: check configured cloud speech providers on the local T3 server.
    const keys = await this._probeCloudKeys(signal);
    if (keys) {
      for (const provider of CLOUD_PROVIDERS) {
        if (!keys[provider]) continue;
        let model;
        if (provider === 'openrouter') {
          model = await this._probeOpenRouterModel(signal);
          if (!model) continue;
        }
        return {
          ok: true,
          target: {
            kind: 'cloud',
            provider,
            model,
            label: CLOUD_PROVIDER_LABELS[provider] || provider,
            supportsStreaming: false,
          },
        };
      }
    }

    // 5. Auto-detect fallback: Apple Speech on macOS 26+.
    const apple = await this._probeAppleSpeech(config.options.speechLanguage, signal);
    if (apple) return { ok: true, target: apple };

    return {
      ok: false,
      code: status && status.state === 'missing-model' ? 'missing-model' : 'unavailable',
      error: status && status.state === 'missing-model'
        ? 'No speech model downloaded yet. Set up transcription in T3 Code → Settings → Voice.'
        : 'Voice transcription is not configured in T3 Code yet. Open T3 Code → Settings → Voice.',
      needsT3Setup: true,
    };
  }

  async _openStreamingSocket(session) {
    if (!this.WebSocketImpl) return null;
    const { url } = await this.client.voiceWebSocketUrl({ signal: session.abort.signal });
    return await new Promise((resolve, reject) => {
      if (session.cancelled || session.abort.signal.aborted) {
        return reject(new Error('Voice session cancelled.'));
      }
      let ws;
      try {
        ws = new this.WebSocketImpl(url);
      } catch (e) {
        return reject(e);
      }
      const stream = {
        ws,
        ready: false,
        finishing: false,
        done: false,
        failed: false,
        queue: [],
        inFlight: 0,
        lastRevision: -1,
        finishResolve: null,
        finishReject: null,
        idleTimer: null,
      };
      const clearIdle = () => {
        if (stream.idleTimer) { clearTimeout(stream.idleTimer); stream.idleTimer = null; }
      };
      const detachAbort = () => {
        session.abort.signal.removeEventListener('abort', onAbort);
      };
      const armIdle = (ms = 60000) => {
        clearIdle();
        stream.idleTimer = setTimeout(() => fail(new Error('Live transcription timed out.')), ms);
      };
      const pump = () => {
        if (!stream.ready || stream.done || stream.failed) return;
        while (stream.inFlight < 2 && stream.queue.length > 0) {
          const frame = stream.queue.shift();
          stream.inFlight++;
          try {
            ws.send(frame);
            armIdle(60000);
          } catch (e) {
            fail(e);
            return;
          }
        }
        if (stream.finishing && stream.inFlight === 0 && stream.queue.length === 0 && !stream.sentFinish) {
          stream.sentFinish = true;
          try {
            ws.send(JSON.stringify({ type: 'finish' }));
            armIdle(120000);
          } catch (e) {
            fail(e);
          }
        }
      };
      const fail = err => {
        if (stream.done) return;
        stream.done = true;
        stream.failed = true;
        clearIdle();
        detachAbort();
        stream.queue = [];
        try { ws.close(); } catch {}
        if (!readySettled) {
          readySettled = true;
          reject(err);
        }
        if (stream.finishReject) {
          const r = stream.finishReject;
          stream.finishResolve = null;
          stream.finishReject = null;
          r(err);
        }
      };
      const onAbort = () => fail(new Error('Voice session cancelled.'));
      session.abort.signal.addEventListener('abort', onAbort, { once: true });
      stream.pump = pump;
      stream.fail = fail;
      stream.close = () => {
        stream.done = true;
        clearIdle();
        detachAbort();
        stream.queue = [];
        try { ws.close(); } catch {}
      };

      let readySettled = false;
      armIdle(8000);

      ws.addEventListener('open', () => {
        if (session.cancelled || stream.done) { stream.close(); return; }
        try {
          ws.send(JSON.stringify({ type: 'start', options: session.config.options }));
        } catch (e) {
          fail(e);
        }
      });

      ws.addEventListener('message', ev => {
        if (stream.done || session.cancelled) return;
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        } catch {
          return fail(new Error('Invalid speech stream response.'));
        }
        if (!msg || typeof msg.type !== 'string') return fail(new Error('Invalid speech stream message.'));
        if (msg.type === 'ready') {
          if (stream.ready) return fail(new Error('Duplicate ready message.'));
          stream.ready = true;
          clearIdle();
          if (!readySettled) {
            readySettled = true;
            resolve(stream);
          }
          pump();
        } else if (msg.type === 'update') {
          if (stream.inFlight > 0) stream.inFlight--;
          if (typeof msg.revision === 'number' && msg.revision >= stream.lastRevision) {
            stream.lastRevision = msg.revision;
            if (msg.text && typeof msg.text === 'object') {
              try {
                this.onPreview({
                  sessionId: session.id,
                  committed: String(msg.text.committed || ''),
                  tentative: String(msg.text.tentative || ''),
                });
              } catch {}
            }
          }
          clearIdle();
          pump();
          if (stream.inFlight > 0) armIdle(60000);
        } else if (msg.type === 'finished') {
          stream.done = true;
          clearIdle();
          detachAbort();
          try { ws.close(); } catch {}
          if (stream.finishResolve) {
            const r = stream.finishResolve;
            stream.finishResolve = null;
            stream.finishReject = null;
            r(typeof msg.text === 'string' ? msg.text : '');
          }
        } else if (msg.type === 'error') {
          fail(new Error(msg.message || 'Live transcription failed.'));
        }
      });

      ws.addEventListener('error', () => fail(new Error('Could not connect to T3 live transcription.')));
      ws.addEventListener('close', () => {
        if (!stream.done) fail(new Error('Live transcription connection closed unexpectedly.'));
      });
    });
  }

  async start({ projectName = '' } = {}) {
    // Cancel any previous session cleanly so two recordings never collide.
    if (this.active) this.cancel(this.active.id);

    const abort = new AbortController();
    const config = readT3VoiceConfig({ t3Dir: this.t3Dir, appDataDir: this.appDataDir, projectName });
    const resolved = await this.resolveTarget(config, { signal: abort.signal });
    if (!resolved.ok) {
      return resolved;
    }

    const session = {
      id: crypto.randomUUID(),
      config,
      target: resolved.target,
      abort,
      chunks: [],
      totalBytes: 0,
      stream: null,
      cancelled: false,
      finishing: false,
    };
    this.active = session;

    let streaming = false;
    if (session.target.kind === 'local' && session.target.supportsStreaming) {
      try {
        session.stream = await this._openStreamingSocket(session);
        streaming = !!session.stream;
      } catch (e) {
        this.log(`Streaming WS unavailable, falling back to batch HTTP: ${e.message}`);
        session.stream = null;
        streaming = false;
      }
    }

    if (session.cancelled || this.active !== session) {
      if (session.stream) session.stream.close();
      return { ok: false, code: 'cancelled', error: 'Cancelled.' };
    }

    // Warm the local model or Apple Speech in the background while the user speaks,
    // and track the promise so batch finish() waits for it instead of hitting `speech_busy`.
    session.preparePromise = null;
    if (!streaming && session.target.kind === 'local') {
      session.preparePromise = this.client.voiceFetch('/api/voice/models/prepare', {
        method: 'POST',
        timeoutMs: 30000,
        signal: session.abort.signal,
      }).catch(() => {});
    } else if (session.target.kind === 'apple') {
      session.preparePromise = this.execAppleSpeech(session.target.helperPath, ['prepare', session.target.locale], {
        timeoutMs: 60000,
        signal: session.abort.signal,
      }).catch(() => {});
    }

    return {
      ok: true,
      sessionId: session.id,
      streaming,
      label: session.target.label,
      maxDurationSec: MAX_DURATION_SEC,
    };
  }

  feed(sessionId, pcmBytes) {
    const session = this.active;
    if (!session || session.id !== sessionId || session.cancelled || session.finishing) return { ok: false };
    const buf = pcmBytes instanceof Uint8Array
      ? new Uint8Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength)
      : (ArrayBuffer.isView(pcmBytes) ? new Uint8Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength) : null);
    if (!buf || buf.byteLength === 0 || buf.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
      return { ok: false };
    }
    const remaining = MAX_PCM_BYTES - session.totalBytes;
    const usableLen = Math.floor(Math.min(buf.byteLength, remaining) / 4) * 4;
    if (usableLen <= 0) return { ok: false, limitReached: true };

    const copy = new Uint8Array(usableLen);
    copy.set(buf.subarray(0, usableLen));
    session.chunks.push(copy);
    session.totalBytes += usableLen;

    if (session.stream && !session.stream.done && !session.stream.failed) {
      for (let off = 0; off < copy.byteLength; off += MAX_STREAM_CHUNK_BYTES) {
        const end = Math.min(off + MAX_STREAM_CHUNK_BYTES, copy.byteLength);
        session.stream.queue.push(copy.subarray(off, end));
      }
      session.stream.pump();
    }

    return { ok: true, totalBytes: session.totalBytes, limitReached: session.totalBytes >= MAX_PCM_BYTES };
  }

  _concatPcm(session) {
    const out = new Uint8Array(session.totalBytes);
    let pos = 0;
    for (const c of session.chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  }

  async _transcribeBatch(session, pcm) {
    const { target, config, abort } = session;
    if (session.preparePromise) {
      await session.preparePromise.catch(() => {});
      if (session.cancelled || abort.signal.aborted) throw new Error('Cancelled.');
    }
    if (target.kind === 'apple') {
      const tmpFile = path.join(os.tmpdir(), `t3pet-speech-${crypto.randomUUID()}.wav`);
      try {
        fs.writeFileSync(tmpFile, encodeSpeechWav(pcm), { mode: 0o600 });
        const r = await this.execAppleSpeech(target.helperPath, ['transcribe', target.locale, tmpFile], {
          timeoutMs: 180000,
          signal: abort.signal,
        });
        if (!r || !r.ok) {
          if (r && r.code === 'aborted') throw new Error('Cancelled.');
          throw new Error('Apple Speech could not transcribe this recording.');
        }
        return r.value.trim();
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    }

    const payload = encodeSpeechPcmRequest(pcm, config.options);
    let endpoint = '/api/voice/transcribe';
    let timeoutMs = 180000;
    if (target.kind === 'cloud') {
      const qs = target.model ? `?model=${encodeURIComponent(target.model)}` : '';
      endpoint = `/api/voice/cloud/${encodeURIComponent(target.provider)}/transcribe${qs}`;
      timeoutMs = 130000;
    }
    const busyDelays = [250, 500, 1000];
    for (let attempt = 0; ; attempt++) {
      const { res, json, text } = await this.client.voiceFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: payload,
        timeoutMs,
        signal: abort.signal,
      });
      if (res.ok && json && typeof json.text === 'string') {
        return json.text.trim();
      }
      const detail = (json && (json.message || json.reason || json.code)) || text.slice(0, 200) || `HTTP ${res.status}`;
      const isBusy = detail === 'speech_busy' || (json && json.reason === 'speech_busy');
      if (isBusy && attempt < busyDelays.length && !session.cancelled && !abort.signal.aborted) {
        await new Promise(r => setTimeout(r, busyDelays[attempt]));
        if (session.cancelled || abort.signal.aborted) throw new Error('Cancelled.');
        continue;
      }
      throw new Error(`T3 Code transcription failed (${detail}).`);
    }
  }

  async _maybePostProcess(session, transcript, draft, selection) {
    if (!transcript || !session.config.postProcessActive || !session.config.postProcessOptions) {
      return { text: transcript, postProcessed: false };
    }
    try {
      const body = JSON.stringify({
        options: session.config.postProcessOptions,
        transcript,
        draft: clipDraftWindow(draft, selection),
      });
      const { res, json } = await this.client.voiceFetch('/api/voice/post-process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: 30000,
        signal: session.abort.signal,
      });
      if (res.ok && json && typeof json.text === 'string' && json.text.trim()) {
        return { text: json.text.trim(), postProcessed: true };
      }
    } catch (e) {
      this.log(`Post-processing skipped (${e.message}); keeping original transcript.`);
    }
    return { text: transcript, postProcessed: false };
  }

  async finish(sessionId, { draft = '', selection = null } = {}) {
    const session = this.active;
    if (!session || session.id !== sessionId) {
      return { ok: false, code: 'no-session', error: 'No active recording.' };
    }
    if (session.cancelled) return { ok: false, code: 'cancelled', error: 'Cancelled.' };
    session.finishing = true;

    try {
      if (session.totalBytes === 0) {
        return { ok: false, code: 'no-audio', error: 'No audio captured.' };
      }

      let rawText = null;
      if (session.stream && !session.stream.done && !session.stream.failed) {
        try {
          rawText = await new Promise((resolve, reject) => {
            session.stream.finishResolve = resolve;
            session.stream.finishReject = reject;
            session.stream.finishing = true;
            session.stream.pump();
          });
          rawText = typeof rawText === 'string' ? rawText.trim() : '';
        } catch (e) {
          if (session.cancelled) throw e;
          this.log(`Live stream finish failed (${e.message}); falling back to batch transcribe.`);
          rawText = null;
        }
      }

      if (rawText === null) {
        const pcm = this._concatPcm(session);
        rawText = await this._transcribeBatch(session, pcm);
      }

      if (session.cancelled) {
        return { ok: false, code: 'cancelled', error: 'Cancelled.' };
      }
      if (!rawText) {
        return { ok: false, code: 'no-speech', error: 'No speech heard.' };
      }

      const { text, postProcessed } = await this._maybePostProcess(session, rawText, draft, selection);
      return {
        ok: true,
        text,
        label: session.target.label,
        postProcessed,
      };
    } catch (e) {
      if (session.cancelled || (e && e.code === 'aborted')) {
        return { ok: false, code: 'cancelled', error: 'Cancelled.' };
      }
      return { ok: false, code: 'transcription-failed', error: (e && e.message) || 'Transcription failed.' };
    } finally {
      if (session.stream) session.stream.close();
      session.chunks = [];
      session.totalBytes = 0;
      if (this.active === session) this.active = null;
    }
  }

  cancel(sessionId) {
    const session = this.active;
    if (!session || (sessionId && session.id !== sessionId)) return { ok: true };
    session.cancelled = true;
    this.active = null;
    try { session.abort.abort(); } catch {}
    if (session.stream) session.stream.close();
    session.chunks = [];
    session.totalBytes = 0;
    return { ok: true };
  }

  dispose() {
    if (this.active) this.cancel(this.active.id);
  }
}

module.exports = {
  SAMPLE_RATE,
  MAX_DURATION_SEC,
  MAX_PCM_BYTES,
  MAX_STREAM_CHUNK_BYTES,
  CLOUD_PROVIDERS,
  VOICE_AUDIO_GRANT_KEY,
  VOICE_CLEANUP_GRANT_KEY,
  encodeSpeechPcmRequest,
  decodeSpeechPcmRequest,
  encodeSpeechWav,
  clipDraftWindow,
  readChromiumLocalStorage,
  readT3VoiceConfig,
  mergeSpeechWords,
  matchAppleLocale,
  findAppleSpeechHelper,
  VoiceSessionManager,
};
