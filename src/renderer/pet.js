// Pet window: plays a Codex pet atlas, keeps active/blocked threads always visible above the pet,
// expands on hover to show details + finished threads, and handles drag/click.
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
const sprite = document.getElementById('sprite');
const bubble = document.getElementById('bubble');
const bubbleClip = document.getElementById('bubble-clip') || bubble;
const badge = document.getElementById('badge');
const dock = document.getElementById('dock');
const BM = window.BubbleModel;

let cfg = null;
let mood = { anim: 'idle', label: '' };
let snapshot = null;
let rowScale = {};          // state -> size correction so every row looks the same size as idle
let override = null;        // { state, loops } for one-off reactions (jump, wave, drag)
let current = null;
let frame = 0;
let holding = false;
let frameTimer = null;
let hovering = false;
let hoverEnterTimer = null;
let hoverLeaveTimer = null;
let bubbleAnimTimer = null;
let bubbleEndHandler = null;
let lastBubbleMode = 'hidden';
let dockMode = 'idle';      // 'idle' | 'voice' | 'compose'
let petLift = 0;            // temporary upward shift (px) so below-pet composer never clips off screen bottom
let composerDraft = '';
let composerSelected = '';
let composerUserPicked = false;
let composerProjectsLoaded = false;
let composerProjects = [];
let composerActionsEnabled = true;
let composerSending = false;
let composerEnabling = false;
let composerError = '';
let voicePhase = 'idle';    // 'idle' | 'preparing' | 'recording' | 'transcribing' | 'error'
let voiceSessionId = null;
let voiceOpGen = 0;
let voiceLabel = '';
let voiceError = null;      // { message, code, needsT3Setup }
let voicePreview = null;    // { committed, tentative }
let voiceStartedAt = 0;
let voiceElapsedTimer = null;
let voiceCapture = null;    // { stop(), release() }
let voiceSelection = null;  // { start, end }
let voiceSubmitAfter = null; // { openInT3 } | null
const VOICE_METER_BARS = 14;
const voiceMeterHistory = new Array(VOICE_METER_BARS).fill(0);
let activeToast = null;     // { event, heading, extraCount }
let toastTimer = null;
let showProblemToast = false;
let problemTimer = null;
let activeNote = null;      // { text, kind }
let noteTimer = null;
let lastWave = Date.now();

const HOVER_ENTER_MS = 110;
const HOVER_LEAVE_MS = 380;
const BUBBLE_ANIM_MS = 230;
const REDUCED_MOTION = typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;

// How each activity looks. "calm" (default): play the row slowly once, then hold its last pose.
// The atlas row names are the Codex pet contract; the mapping is ours.
const CALM = {
  idle:    { row: 'idle',    speed: 1.5, holdMs: 3500 },
  running: { row: 'review',  speed: 1.5, holdMs: 2500 },   // focused work, not the busy "running" row
  waiting: { row: 'waiting', speed: 1.3, holdMs: 1800 },   // asking pose: needs your decision
  failed:  { row: 'failed',  speed: 1.3, holdMs: 7000 },   // sad, then stays sad
  review:  { row: 'idle',    speed: 1.5, holdMs: 3500, waveEveryMs: 45000 }, // finished, unread
};
const LIVELY = {
  idle: { row: 'idle', speed: 1 }, running: { row: 'running', speed: 1 }, waiting: { row: 'waiting', speed: 1 },
  failed: { row: 'failed', speed: 1 }, review: { row: 'review', speed: 1 },
};
const REACTION = { speed: 1.15 };   // jump / wave / drag play once at near-normal speed

function plan() {
  if (override) return { row: override.state, speed: override.speed || REACTION.speed, holdMs: 0 };
  const table = cfg && cfg.motion === 'lively' ? LIVELY : CALM;
  return table[mood.anim] || table.idle;
}

// ---------- size normalisation ----------
// Generated rows often draw the pet at different sizes (a walking pose fills the cell, a sitting pose
// does not). Measure the opaque area of each row and scale rows to match the idle row.
function measureRows(dataUrl, atlas) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = atlas.width; c.height = atlas.height;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const areas = {};
        for (const [state, st] of Object.entries(atlas.states)) {
          const counts = [];
          for (let f = 0; f < st.durations.length; f++) {
            const d = ctx.getImageData(f * atlas.cellWidth, st.row * atlas.cellHeight, atlas.cellWidth, atlas.cellHeight).data;
            let n = 0;
            for (let i = 3; i < d.length; i += 4) if (d[i] > 40) n++;
            if (n > 50) counts.push(n);
          }
          counts.sort((a, b) => a - b);
          areas[state] = counts.length ? counts[Math.floor(counts.length / 2)] : 0;
        }
        const base = areas.idle || 0;
        const out = {};
        for (const s of Object.keys(areas)) {
          out[s] = base && areas[s] ? Math.min(1.1, Math.max(0.55, Math.sqrt(base / areas[s]))) : 1;
        }
        resolve(out);
      } catch {
        resolve({});
      }
    };
    img.onerror = () => resolve({});
    img.src = dataUrl;
  });
}

function cssUrl(url) {
  const safe = String(url || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\d ')
    .replace(/\n/g, '\\a ');
  return `url("${safe}")`;
}

let configGen = 0;
async function applyConfig(c) {
  const gen = ++configGen;
  cfg = c;
  if (!cfg.pet) {
    rowScale = {};
    sprite.className = 'nopet';
    sprite.style.cssText = '';
    return;
  }
  const s = cfg.scale || 0.6;
  const a = cfg.atlas;
  sprite.className = '';
  sprite.style.width = Math.round(a.cellWidth * s) + 'px';
  sprite.style.height = Math.round(a.cellHeight * s) + 'px';
  sprite.style.backgroundImage = cssUrl(cfg.pet.dataUrl || cfg.pet.url);
  sprite.style.backgroundSize = `${a.width * s}px auto`; // auto height: 8x9 and 8x11 (v2) sheets both keep their aspect
  const measured = cfg.normalizeSize === false ? {} : await measureRows(cfg.pet.dataUrl || cfg.pet.url, a);
  if (gen !== configGen) return;
  rowScale = measured;
  restart();
}

function drawFrame() {
  if (!cfg || !cfg.pet) return;
  const a = cfg.atlas;
  const st = a.states[current] || a.states.idle;
  const s = cfg.scale || 0.6;
  sprite.style.backgroundPosition = `${-frame * a.cellWidth * s}px ${-st.row * a.cellHeight * s}px`;
  sprite.style.transform = `scale(${rowScale[current] || 1})`;
}

function tick() {
  if (!cfg || !cfg.pet) return;
  const p = plan();
  const st = cfg.atlas.states[current] || cfg.atlas.states.idle;
  if (holding) {
    // Rest on the last pose, then play the row again (or switch to a new mood).
    frameTimer = setTimeout(() => {
      holding = false;
      frame = 0;
      next();
    }, p.holdMs || 0);
    return;
  }
  frameTimer = setTimeout(() => {
    frame += 1;
    if (frame >= st.durations.length) {
      if (override) {
        override.loops = (override.loops || 1) - 1;
        if (override.loops <= 0 && !override.sticky) override = null;
        frame = 0;
        return next();
      }
      if (p.holdMs) {
        frame = st.durations.length - 1;
        holding = true;
        drawFrame();
        return tick();
      }
      frame = 0;
      return next();
    }
    drawFrame();
    tick();
  }, (st.durations[frame] || 150) * (p.speed || 1));
}

function next() {
  const p = plan();
  if (!override && p.waveEveryMs && Date.now() - lastWave > p.waveEveryMs) {
    lastWave = Date.now();
    override = { state: 'waving', loops: 1 };
  }
  current = plan().row;
  drawFrame();
  tick();
}

function restart() {
  clearTimeout(frameTimer);
  holding = false;
  frame = 0;
  current = plan().row;
  drawFrame();
  tick();
}

function react(state, loops = 1) {
  override = { state, loops };
  restart();
}

// ---------- bubble ----------
const LABEL = { waiting: 'Needs your decision', 'needs-reply': 'Asking you', failed: 'Failed', limited: 'Usage limit reached', running: 'Working', stale: 'Stalled (T3 not running)', done: 'Finished', stopped: 'Stopped', idle: 'Quiet' };
const EVENT_HEAD = { waiting: 'Needs your decision', 'needs-reply': 'A task is asking you', failed: 'Something failed', limited: 'Usage limit reached', done: 'A task finished' };
const QUICK = new Set(['done', 'stopped', 'failed', 'limited', 'needs-reply', 'running', 'stale', 'waiting']);

function esc(s) {
  return String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fullRowHtml(key, state, title, detail, label, machine, extraClass = '', opts = {}) {
  const st = BM.safeState(state);
  const icons = window.ICONS || {};
  const settleTitle = opts && opts.linkAccessLimited
    ? `Settle (needs Full access link to ${opts.envLabel || machine || 'this machine'})`
    : 'Settle';
  const quick = QUICK.has(st)
    ? `<div class="qa"><button data-act="settle" title="${esc(settleTitle)}">${icons.check || '✓'}</button><button data-act="dismiss" title="Hide until it changes">${icons.eyeOff || '×'}</button></div>`
    : '';
  return `<div class="row ${st}${extraClass ? ' ' + extraClass : ''}" data-thread="${esc(key)}"><span class="dot"></span><div class="txt">
      <span class="t">${esc(title)}</span>
      <span class="d">${esc(label)}${machine ? ' · ' + esc(machine) : ''}${detail ? ': ' + esc(detail) : ''}</span>
    </div>${quick}</div>`;
}

function compactRowHtml(key, state, title, machine, extraClass = '') {
  const st = BM.safeState(state);
  const tag = BM.SHORT_TAG[st] || LABEL[st] || '';
  const suffix = machine ? `${tag} · ${machine}` : tag;
  return `<div class="row compact ${st}${extraClass ? ' ' + extraClass : ''}" data-thread="${esc(key)}"><span class="dot"></span><span class="t">${esc(title)}</span><span class="tag">${esc(suffix)}</span></div>`;
}

function renderNoteHtml() {
  if (!activeNote) return '';
  const actions = Array.isArray(activeNote.actions) && activeNote.actions.length
    ? `<div class="note-actions">${activeNote.actions.map(a => `<button type="button" class="note-btn" data-note-act="${esc(a.act)}"${a.threadKey ? ` data-thread="${esc(a.threadKey)}"` : ''}>${esc(a.label)}</button>`).join('')}</div>`
    : '';
  return `<div class="note ${esc(activeNote.kind || '')}"><div class="note-text">${esc(activeNote.text)}</div>${actions}</div>`;
}

function renderBubbleHtml(view) {
  const multi = !!(snapshot && (snapshot.environments || []).length > 1);
  const machineOf = t => (multi && !t.isLocal ? t.envLabel : '');

  if (view.mode === 'loading') {
    return `<div class="head"><span class="head-title">${esc(view.header)}</span></div>`;
  }
  if (view.mode === 'problem') {
    const pr = snapshot && snapshot.problem;
    return `<div class="head"><span class="head-title">${esc(view.header)}</span></div><div class="rows-scroll"><div class="d solo">${esc(pr ? pr.text : (snapshot && snapshot.error) || '')}</div></div><div class="more">${esc(view.footer)}</div>`;
  }
  if (view.mode === 'toast' && view.toastEvent) {
    const e = view.toastEvent;
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span></div><div class="rows-scroll">${fullRowHtml(e.key, e.kind, e.title, e.detail, 'Click to open', e.envLabel, 'toast-row')}</div>${more}${renderNoteHtml()}`;
  }
  if (view.mode === 'pinned') {
    const toastBanner = view.toastEvent
      ? compactRowHtml(view.toastEvent.key, view.toastEvent.kind, view.toastEvent.title, view.toastEvent.envLabel, 'toast-row')
      : '';
    const rows = view.pinnedRows
      .map(t => compactRowHtml(t.key || t.id, t.state, t.title, machineOf(t)))
      .join('');
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span></div><div class="rows-scroll">${toastBanner}${rows}</div>${more}${renderNoteHtml()}`;
  }
  if (view.mode === 'hover') {
    if (!view.pinnedRows.length && !view.doneRows.length) {
      return `<div class="head"><span class="mood idle"></span><span class="head-title">All caught up</span></div><div class="rows-scroll"><div class="d solo">Nothing is running or waiting for you. Click me for the task list.</div></div>${renderNoteHtml()}`;
    }
    let sections = '';
    if (view.pinnedRows.length) {
      const liveRows = view.pinnedRows
        .map(t => fullRowHtml(t.key || t.id, t.state, t.title, t.detail, LABEL[BM.safeState(t.state)], machineOf(t), '', { linkAccessLimited: !!t.linkAccessLimited, envLabel: t.envLabel }))
        .join('');
      sections += liveRows;
    }
    if (view.doneRows.length) {
      const totalDone = view.doneRows.length + view.hiddenDone;
      const doneRows = view.doneRows
        .map(t => fullRowHtml(t.key || t.id, t.state, t.title, t.detail, LABEL[BM.safeState(t.state)], machineOf(t), '', { linkAccessLimited: !!t.linkAccessLimited, envLabel: t.envLabel }))
        .join('');
      const head = view.pinnedRows.length
        ? `<div class="sec-head"><span>Finished</span><span class="cnt">${totalDone}</span></div>`
        : '';
      sections += head + doneRows;
    }
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span></div><div class="rows-scroll">${sections}</div>${more}${renderNoteHtml()}`;
  }
  return '';
}

/** Make `cur`'s children match `next`'s, reusing elements so hover state survives (no flicker). */
function morph(cur, next) {
  const a = [...cur.childNodes];
  const b = [...next.childNodes];
  for (let i = 0; i < b.length; i++) {
    const n = b[i];
    const c = a[i];
    if (!c) { cur.appendChild(n.cloneNode(true)); continue; }
    if (c.nodeType !== n.nodeType || c.nodeName !== n.nodeName || (c.dataset && n.dataset && c.dataset.thread !== n.dataset.thread)) {
      cur.replaceChild(n.cloneNode(true), c);
      continue;
    }
    if (n.nodeType === Node.TEXT_NODE) {
      if (c.nodeValue !== n.nodeValue) c.nodeValue = n.nodeValue;
      continue;
    }
    if (c.isEqualNode(n)) continue;
    for (const { name, value } of [...n.attributes]) if (c.getAttribute(name) !== value) c.setAttribute(name, value);
    for (const { name } of [...c.attributes]) if (!n.hasAttribute(name)) c.removeAttribute(name);
    morph(c, n);
  }
  for (let i = a.length - 1; i >= b.length; i--) a[i].remove();
}

let bubbleHtml = '';
function clearBubbleAnim() {
  clearTimeout(bubbleAnimTimer);
  bubbleAnimTimer = null;
  if (bubbleEndHandler) {
    bubbleClip.removeEventListener('transitionend', bubbleEndHandler);
    bubbleEndHandler = null;
  }
  bubbleClip.style.height = '';
  bubble.classList.remove('animating', 'mode-enter');
}

function animateBubbleHeight(fromHeight, triggerReveal = false) {
  if (REDUCED_MOTION && REDUCED_MOTION.matches) {
    clearBubbleAnim();
    return;
  }
  clearTimeout(bubbleAnimTimer);
  if (bubbleEndHandler) {
    bubbleClip.removeEventListener('transitionend', bubbleEndHandler);
    bubbleEndHandler = null;
  }
  // Measure target natural height without clamping
  bubble.classList.remove('animating');
  bubbleClip.style.height = '';
  const toHeight = bubbleClip.getBoundingClientRect().height;
  if (!(fromHeight > 0) || !(toHeight > 0) || Math.abs(toHeight - fromHeight) < 2) {
    bubble.classList.remove('mode-enter');
    if (triggerReveal) {
      void bubble.offsetWidth;
      bubble.classList.add('mode-enter');
      bubbleAnimTimer = setTimeout(() => { bubbleAnimTimer = null; bubble.classList.remove('mode-enter'); }, BUBBLE_ANIM_MS);
    }
    return;
  }
  // FLIP: lock to previous height, force layout, then smoothly ease to target height
  bubbleClip.style.height = `${Math.round(fromHeight)}px`;
  void bubbleClip.offsetHeight;
  bubble.classList.add('animating');
  if (triggerReveal) {
    bubble.classList.remove('mode-enter');
    void bubble.offsetWidth;
    bubble.classList.add('mode-enter');
  }
  bubbleClip.style.height = `${Math.round(toHeight)}px`;
  const finish = () => {
    clearTimeout(bubbleAnimTimer);
    bubbleAnimTimer = null;
    if (bubbleEndHandler) {
      bubbleClip.removeEventListener('transitionend', bubbleEndHandler);
      bubbleEndHandler = null;
    }
    bubble.classList.remove('animating', 'mode-enter');
    bubbleClip.style.height = '';
  };
  bubbleEndHandler = e => {
    if (e.target === bubbleClip && e.propertyName === 'height') finish();
  };
  bubbleClip.addEventListener('transitionend', bubbleEndHandler);
  bubbleAnimTimer = setTimeout(finish, BUBBLE_ANIM_MS + 60);
}

function syncBubble() {
  const wasHidden = bubble.classList.contains('hidden');
  const prevMode = lastBubbleMode;
  const prevH = !wasHidden ? bubbleClip.getBoundingClientRect().height : 0;

  const view = BM.computeBubbleView({
    snapshot,
    mood,
    hovering,
    toast: activeToast,
    showProblem: showProblemToast,
  });
  bubble.classList.toggle('pinned', view.mode === 'pinned');
  bubble.classList.toggle('hover', view.mode === 'hover');
  if (!view.visible) {
    clearBubbleAnim();
    lastBubbleMode = 'hidden';
    bubble.classList.add('hidden');
    return;
  }
  const html = renderBubbleHtml(view);
  const changed = html !== bubbleHtml || prevMode !== view.mode;
  if (html !== bubbleHtml) {
    const t = document.createElement('template');
    t.innerHTML = html;
    morph(bubbleClip, t.content);
    bubbleHtml = html;
  }
  lastBubbleMode = view.mode;
  if (!wasHidden && changed) {
    bubble.classList.remove('animating');
    bubbleClip.style.height = '';
  }
  positionBubble();
  bubble.classList.remove('hidden');
  if (!wasHidden && changed) {
    const reveal = prevMode !== view.mode && view.mode === 'hover';
    animateBubbleHeight(prevH, reveal);
  } else if (wasHidden) {
    clearBubbleAnim();
  }
}

// ---------- inline quick new-thread composer + T3 Code voice transcription ----------
function isVoiceBusy() {
  return voicePhase === 'preparing' || voicePhase === 'recording' || voicePhase === 'transcribing';
}

function formatVoiceElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

class FallbackSincResampler {
  constructor(inputRate) {
    this.ratio = inputRate / 16000;
    const taps = inputRate === 16000 ? 1 : 63;
    this.coefficients = new Float64Array(taps);
    this.history = new Float32Array(taps);
    this.position = 0;
    this.phase = 0;
    const half = (taps - 1) / 2;
    const cutoff = 7200 / inputRate;
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const k = i - half;
      const sinc = k === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * k) / (Math.PI * k);
      const win = half === 0 ? 1 : 0.54 - 0.46 * Math.cos((Math.PI * i) / half);
      this.coefficients[i] = sinc * win;
      sum += this.coefficients[i];
    }
    for (let i = 0; i < taps; i++) this.coefficients[i] /= sum;
  }
  push(samples) {
    const out = [];
    const len = this.history.length;
    for (let i = 0; i < samples.length; i++) {
      this.history[this.position] = samples[i];
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        let acc = 0;
        for (let t = 0; t < len; t++) {
          acc += this.history[(this.position - t + len) % len] * this.coefficients[t];
        }
        out.push(Math.max(-1, Math.min(1, acc)));
      }
      this.position = (this.position + 1) % len;
    }
    return Float32Array.from(out);
  }
  flush() {
    if (this.coefficients.length === 1) return new Float32Array(0);
    return this.push(new Float32Array(this.history.length - 1));
  }
}

async function startPcmAudioCapture({ onChunk, onLevel, onLimit, onError }) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new Error('Microphone capture is not available on this system.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    if (e && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } else {
      throw e;
    }
  }

  let ctx = null;
  let source = null;
  let processor = null;
  let silentGain = null;
  let released = false;
  let stopResolve = null;

  const release = () => {
    if (released) return;
    released = true;
    if (stopResolve) {
      const r = stopResolve;
      stopResolve = null;
      r();
    }
    try { if (processor) processor.disconnect(); } catch {}
    try { if (processor && processor.port) processor.port.close(); } catch {}
    try { if (source) source.disconnect(); } catch {}
    try { if (silentGain) silentGain.disconnect(); } catch {}
    processor = null;
    source = null;
    silentGain = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      stream = null;
    }
    if (ctx) {
      try { ctx.close(); } catch {}
      ctx = null;
    }
  };

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    ctx = new AudioCtx();
    if (ctx.sampleRate < 16000) {
      throw new Error('Microphone sample rate must be at least 16 kHz.');
    }
    source = ctx.createMediaStreamSource(stream);
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (!released) onError('The microphone disconnected.');
      }, { once: true });
    }

    let usingWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      try {
        const workletUrl = new URL('pcm-worklet.js', location.href).href;
        await ctx.audioWorklet.addModule(workletUrl);
        if (released) return { stop: async () => {}, release };
        const node = new AudioWorkletNode(ctx, 't3pet-pcm-capture', { channelCount: 1 });
        node.port.onmessage = ({ data }) => {
          if (released) return;
          if (data === 'stopped') {
            if (stopResolve) {
              const r = stopResolve;
              stopResolve = null;
              r();
            }
          } else if (data === 'limit') {
            onLimit();
          } else if (typeof data === 'number') {
            onLevel(data);
          } else if (data instanceof Float32Array && data.length > 0) {
            onChunk(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          }
        };
        node.onprocessorerror = () => {
          if (!released) onError('Microphone audio processing failed.');
        };
        processor = node;
        source.connect(node);
        node.connect(silentGain);
        silentGain.connect(ctx.destination);
        await ctx.resume();
        node.port.postMessage('start');
        usingWorklet = true;
      } catch {
        usingWorklet = false;
      }
    }

    if (!usingWorklet) {
      const sp = ctx.createScriptProcessor(4096, 1, 1);
      const resampler = new FallbackSincResampler(ctx.sampleRate);
      const chunkBuf = new Float32Array(8000);
      let chunkLen = 0;
      let totalSamples = 0;
      let active = true;
      let smoothedLevel = 0;
      const MAX_SAMPLES = 16000 * 5 * 60;

      const emitChunk = () => {
        if (chunkLen <= 0) return;
        const slice = chunkBuf.slice(0, chunkLen);
        chunkLen = 0;
        onChunk(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
      };
      const appendResampled = samples => {
        for (let i = 0; i < samples.length; i++) {
          if (totalSamples >= MAX_SAMPLES) {
            active = false;
            emitChunk();
            onLimit();
            break;
          }
          chunkBuf[chunkLen++] = samples[i];
          totalSamples++;
          if (chunkLen === chunkBuf.length) emitChunk();
        }
      };

      sp.onaudioprocess = ev => {
        if (released || !active) return;
        const ch = ev.inputBuffer.getChannelData(0);
        let energy = 0;
        for (let i = 0; i < ch.length; i++) energy += ch[i] * ch[i];
        const rms = Math.min(1, Math.sqrt(energy / Math.max(1, ch.length)) * 4);
        const tau = rms > smoothedLevel ? 0.075 : 0.2;
        const decay = Math.exp(-ch.length / ctx.sampleRate / tau);
        smoothedLevel = rms + (smoothedLevel - rms) * decay;
        onLevel(smoothedLevel);
        appendResampled(resampler.push(ch));
      };
      sp._flushFallback = () => {
        if (!active) return;
        active = false;
        appendResampled(resampler.flush());
        emitChunk();
      };
      processor = sp;
      source.connect(sp);
      sp.connect(silentGain);
      silentGain.connect(ctx.destination);
      await ctx.resume();
    }

    const stop = async () => {
      if (released) return;
      if (usingWorklet && processor && processor.port) {
        await new Promise(resolve => {
          stopResolve = resolve;
          const timer = setTimeout(() => {
            if (stopResolve === resolve) {
              stopResolve = null;
              resolve();
            }
          }, 1500);
          const orig = stopResolve;
          stopResolve = () => { clearTimeout(timer); orig(); };
          try { processor.port.postMessage('stop'); } catch { clearTimeout(timer); resolve(); }
        });
      } else if (processor && typeof processor._flushFallback === 'function') {
        processor._flushFallback();
      }
      release();
    };

    return { stop, release };
  } catch (e) {
    release();
    throw e;
  }
}

function pushVoiceMeterLevel(level) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  const shaped = clamped > 0 ? Math.pow(clamped, 0.72) : 0;
  voiceMeterHistory.copyWithin(0, 1);
  voiceMeterHistory[voiceMeterHistory.length - 1] = shaped;
  const meter = document.getElementById('dockMeter');
  if (!meter) return;
  const reduced = !!(REDUCED_MOTION && REDUCED_MOTION.matches);
  const bars = meter.children;
  for (let i = 0; i < bars.length; i++) {
    const v = voiceMeterHistory[i] || 0;
    bars[i].style.opacity = String(0.34 + v * 0.62);
    bars[i].style.transform = `scaleY(${reduced ? 0.42 : Math.max(0.24, v)})`;
  }
}

function voicePreviewHtml() {
  if (!voicePreview || (!voicePreview.committed && !voicePreview.tentative)) return '';
  return `<div class="vpreview" id="dockVPreview"><span>${esc(voicePreview.committed)}</span>${voicePreview.tentative ? `<span class="tent">${voicePreview.committed ? ' ' : ''}${esc(voicePreview.tentative)}</span>` : ''}</div>`;
}

function voiceStripHtml() {
  const icons = window.ICONS || {};
  if (voicePhase === 'preparing') {
    return `
      <div class="vstrip preparing">
        <span class="vdot"></span>
        <span class="vlabel">Connecting…</span>
        <button type="button" class="act-btn" data-vact="cancel" title="Cancel (Esc)">${icons.close || '×'}</button>
      </div>`;
  }
  if (voicePhase === 'recording') {
    const barsHtml = Array.from({ length: VOICE_METER_BARS }, () => '<span></span>').join('');
    const elapsed = formatVoiceElapsed(Date.now() - voiceStartedAt);
    return `
      <div class="vstrip recording" title="${esc(voiceLabel ? `Transcribing with ${voiceLabel}` : 'Recording')}">
        <span class="vdot"></span>
        <div class="vmeter" id="dockMeter" aria-hidden="true">${barsHtml}</div>
        <span class="vtime" id="dockVTime">${esc(elapsed)}</span>
        <button type="button" class="act-btn" data-vact="cancel" title="Discard (Esc)">${icons.close || '×'}</button>
        <button type="button" class="act-btn stop" data-vact="stop" title="Done &amp; transcribe">${icons.check || '✓'}</button>
      </div>`;
  }
  if (voicePhase === 'transcribing') {
    return `
      <div class="vstrip transcribing">
        <span class="vdot"></span>
        <span class="vlabel">Transcribing…</span>
        <button type="button" class="act-btn" data-vact="cancel" title="Cancel (Esc)">${icons.close || '×'}</button>
      </div>`;
  }
  if (voicePhase === 'error') {
    const err = voiceError || { message: 'Transcription failed.' };
    let actionBtn = '<button type="button" class="vpill-btn" data-vact="retry">Retry</button>';
    if (err.code === 'mic-denied') actionBtn = '<button type="button" class="vpill-btn" data-vact="mic-settings">Settings</button>';
    else if (err.needsT3Setup) actionBtn = '<button type="button" class="vpill-btn" data-vact="open-t3">Open T3</button>';
    return `
      <div class="vstrip error">
        <span class="vdot"></span>
        <span class="vlabel">${esc(err.message)}</span>
        ${actionBtn}
        <button type="button" class="act-btn" data-vact="dismiss" title="Dismiss">${icons.close || '×'}</button>
      </div>`;
  }
  return '';
}

function autoSizeComposerInput(ta) {
  if (!ta) return;
  ta.style.height = 'auto';
  const nextH = Math.min(92, Math.max(22, ta.scrollHeight));
  ta.style.height = `${nextH}px`;
}

function renderDockIdle() {
  if (!dock) return;
  const icons = window.ICONS || {};
  dock.className = 'idle';
  dock.innerHTML = `
    <button type="button" class="dock-btn" data-dock="new" title="New thread in T3 Code">${icons.compose || icons.plus || '+'}</button>
    <span class="dock-sep" aria-hidden="true"></span>
    <button type="button" class="dock-btn" data-dock="voice" title="Dictate &amp; transcribe via T3 Code">${icons.voice || icons.mic || '●'}</button>
    <span class="dock-sep" aria-hidden="true"></span>
    <button type="button" class="dock-btn" data-dock="tasks" title="Open task list">${icons.chevronUp || '▴'}</button>`;
  positionDockAndPet();
}

function renderDockVoice() {
  if (!dock) return;
  dock.className = `voice${voicePhase === 'recording' ? ' is-recording' : ''}${voicePhase === 'error' ? ' is-error' : ''}`;
  dock.innerHTML = `${voiceStripHtml()}${(voicePhase === 'recording' || voicePhase === 'transcribing') ? voicePreviewHtml() : ''}`;
  if (voicePhase === 'recording') pushVoiceMeterLevel(voiceMeterHistory[voiceMeterHistory.length - 1]);
  positionDockAndPet();
}

function renderComposeBar() {
  if (dockMode !== 'compose') return;
  const bar = document.getElementById('dockBar');
  const previewSlot = document.getElementById('dockPreviewSlot');
  if (!bar) return;
  const icons = window.ICONS || {};
  dock.classList.toggle('is-recording', voicePhase === 'recording');

  if (previewSlot) {
    previewSlot.innerHTML = (voicePhase === 'recording' || voicePhase === 'transcribing') ? voicePreviewHtml() : '';
  }

  if (voicePhase !== 'idle') {
    bar.innerHTML = voiceStripHtml();
    if (voicePhase === 'recording') pushVoiceMeterLevel(voiceMeterHistory[voiceMeterHistory.length - 1]);
  } else {
    bar.innerHTML = `
      <span class="dock-proj-wrap"><select class="dock-proj" id="dockProj" aria-label="Project"></select></span>
      <div class="dock-actions">
        <button type="button" class="act-btn" data-cact="voice" title="Dictate via T3 Code"${composerSending ? ' disabled' : ''}>${icons.voice || icons.mic || '●'}</button>
        <button type="button" class="act-btn" data-cact="open" title="Start &amp; open in T3 Code"${composerSending ? ' disabled' : ''}>${icons.external || '↗'}</button>
        <button type="button" class="act-btn send" data-cact="send" title="Start thread (Enter)"${composerSending ? ' disabled' : ''}>${icons.arrowUp || '↑'}</button>
      </div>`;
    populateComposerProjects();
    const sel = document.getElementById('dockProj');
    if (sel) {
      sel.addEventListener('change', () => {
        composerUserPicked = true;
        composerSelected = sel.value;
        const ta = document.getElementById('dockInput');
        if (ta) ta.focus();
      });
    }
  }
  positionDockAndPet();
}

function updateComposerBanners() {
  if (dockMode !== 'compose') return;
  const auth = document.getElementById('dockAuth');
  if (auth) auth.hidden = !!composerActionsEnabled;
  const errEl = document.getElementById('dockErr');
  if (errEl) {
    errEl.hidden = !composerError;
    errEl.textContent = composerError;
  }
  positionDockAndPet();
}

function renderVoiceUi() {
  if (dockMode === 'voice') {
    if (voicePhase === 'idle') {
      dockMode = 'idle';
      renderDockIdle();
      releaseMouseIfIdle();
    } else {
      renderDockVoice();
    }
  } else if (dockMode === 'compose') {
    renderComposeBar();
  }
}

function updateVoicePreviewDom() {
  if (voicePhase !== 'recording' && voicePhase !== 'transcribing') return;
  if (!voicePreview || (!voicePreview.committed && !voicePreview.tentative)) return;
  const existing = document.getElementById('dockVPreview');
  if (existing) {
    existing.innerHTML = `<span>${esc(voicePreview.committed)}</span>${voicePreview.tentative ? `<span class="tent">${voicePreview.committed ? ' ' : ''}${esc(voicePreview.tentative)}</span>` : ''}`;
    existing.scrollTop = existing.scrollHeight;
    positionDockAndPet();
  } else {
    renderVoiceUi();
  }
}

function clearVoiceRuntime() {
  clearInterval(voiceElapsedTimer);
  voiceElapsedTimer = null;
  if (voiceCapture) {
    const cap = voiceCapture;
    voiceCapture = null;
    cap.release();
  }
  voiceMeterHistory.fill(0);
}

function insertTranscriptAtSelection(ta, transcript, sel) {
  const clean = String(transcript || '').trim();
  if (!ta || !clean) return;
  const val = ta.value || '';
  const start = sel && Number.isFinite(sel.start) ? Math.max(0, Math.min(sel.start, val.length)) : val.length;
  const end = sel && Number.isFinite(sel.end) ? Math.max(start, Math.min(sel.end, val.length)) : start;
  const before = val.slice(0, start);
  const after = val.slice(end);
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trail = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
  const nextVal = before + lead + clean + trail + after;
  const nextPos = before.length + lead.length + clean.length;
  ta.value = nextVal;
  composerDraft = nextVal;
  autoSizeComposerInput(ta);
  ta.focus();
  ta.setSelectionRange(nextPos, nextPos);
  positionDockAndPet();
}

function appendTranscriptToDraft(transcript) {
  const clean = String(transcript || '').trim();
  if (!clean) return;
  const before = composerDraft || '';
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  composerDraft = before + lead + clean;
}

function cancelVoiceDictation({ keepError = false } = {}) {
  voiceOpGen++;
  const sid = voiceSessionId;
  voiceSessionId = null;
  voiceSubmitAfter = null;
  voicePreview = null;
  voiceLabel = '';
  clearVoiceRuntime();
  if (sid && typeof window.pet.voiceCancel === 'function') {
    window.pet.voiceCancel(sid);
  }
  if (!keepError) {
    voicePhase = 'idle';
    voiceError = null;
  }
  renderVoiceUi();
}

function setVoiceError(message, { code = 'error', needsT3Setup = false } = {}) {
  voiceOpGen++;
  const sid = voiceSessionId;
  voiceSessionId = null;
  voiceSubmitAfter = null;
  voicePreview = null;
  clearVoiceRuntime();
  if (sid && typeof window.pet.voiceCancel === 'function') {
    window.pet.voiceCancel(sid);
  }
  voicePhase = 'error';
  voiceError = { message, code, needsT3Setup };
  renderVoiceUi();
}

function selectedComposerProjectName() {
  const sel = document.getElementById('dockProj');
  const key = (sel && sel.value) || composerSelected;
  const p = composerProjects.find(x => x.key === key);
  return p && p.name ? p.name : '';
}

let projectsLoadPromise = null;
async function ensureComposerProjects() {
  if (projectsLoadPromise) return projectsLoadPromise;
  projectsLoadPromise = (async () => {
    try {
      const info = await window.pet.launchProjects();
      if (!info) return;
      composerProjectsLoaded = true;
      if (Array.isArray(info.projects)) composerProjects = info.projects;
      composerActionsEnabled = info.actionsEnabled !== false;
      if (dockMode === 'compose') {
        populateComposerProjects(info.defaultProject || info.lastProject || '');
        updateComposerBanners();
      } else if (!composerUserPicked && (info.defaultProject || info.lastProject)) {
        composerSelected = info.defaultProject || info.lastProject;
      }
    } catch {
      composerProjectsLoaded = true;
      if (dockMode === 'compose') populateComposerProjects();
    } finally {
      projectsLoadPromise = null;
    }
  })();
  return projectsLoadPromise;
}

async function startVoiceDictation({ standalone = false } = {}) {
  if (composerSending) return;
  if (voicePhase === 'recording') {
    await stopVoiceDictation();
    return;
  }
  if (voicePhase === 'preparing' || voicePhase === 'transcribing') {
    cancelVoiceDictation();
    return;
  }

  if (standalone) {
    dockMode = 'voice';
    window.pet.focusSelf();
    ensureComposerProjects();
    voiceSelection = null;
  } else if (dockMode === 'compose') {
    const ta = document.getElementById('dockInput');
    voiceSelection = ta
      ? { start: ta.selectionStart ?? ta.value.length, end: ta.selectionEnd ?? ta.value.length }
      : { start: 0, end: 0 };
  } else {
    return;
  }

  composerError = '';
  voiceSubmitAfter = null;
  voicePreview = null;
  voiceError = null;
  voiceLabel = '';
  voicePhase = 'preparing';
  const gen = ++voiceOpGen;
  renderVoiceUi();

  try {
    const started = await window.pet.voiceStart({ projectName: selectedComposerProjectName() });
    if (gen !== voiceOpGen || dockMode === 'idle') {
      if (started && started.sessionId) window.pet.voiceCancel(started.sessionId);
      return;
    }
    if (!started || !started.ok) {
      setVoiceError((started && started.error) || 'T3 Code transcription is unavailable.', {
        code: (started && started.code) || 'unavailable',
        needsT3Setup: !!(started && started.needsT3Setup),
      });
      return;
    }
    voiceSessionId = started.sessionId;
    voiceLabel = started.label || 'T3 Code';

    const perm = await window.pet.voicePermission();
    if (gen !== voiceOpGen || dockMode === 'idle') {
      window.pet.voiceCancel(started.sessionId);
      return;
    }
    if (!perm || !perm.ok) {
      setVoiceError((perm && perm.error) || 'Microphone blocked.', { code: 'mic-denied' });
      return;
    }

    const sid = started.sessionId;
    const capture = await startPcmAudioCapture({
      onChunk: bytes => {
        if (gen !== voiceOpGen || voiceSessionId !== sid) return;
        window.pet.voiceChunk(sid, bytes);
      },
      onLevel: level => {
        if (gen !== voiceOpGen || voicePhase !== 'recording') return;
        pushVoiceMeterLevel(level);
      },
      onLimit: () => {
        if (gen === voiceOpGen && voicePhase === 'recording') stopVoiceDictation();
      },
      onError: msg => {
        if (gen === voiceOpGen && voicePhase === 'recording') {
          setVoiceError(msg || 'Microphone failed.', { code: 'mic-failed' });
        }
      },
    });

    if (gen !== voiceOpGen || dockMode === 'idle') {
      capture.release();
      window.pet.voiceCancel(sid);
      return;
    }

    voiceCapture = capture;
    voicePhase = 'recording';
    voiceStartedAt = Date.now();
    renderVoiceUi();
    window.pet.focusSelf();
    const ta = document.getElementById('dockInput');
    if (ta) ta.focus();
    clearInterval(voiceElapsedTimer);
    voiceElapsedTimer = setInterval(() => {
      if (voicePhase !== 'recording') return;
      const el = document.getElementById('dockVTime');
      if (el) el.textContent = formatVoiceElapsed(Date.now() - voiceStartedAt);
    }, 250);
  } catch (err) {
    if (gen !== voiceOpGen) return;
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      setVoiceError('Microphone access denied.', { code: 'mic-denied' });
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      setVoiceError('No microphone found.', { code: 'no-mic' });
    } else {
      setVoiceError((err && err.message) || 'Could not start recording.', { code: 'start-failed' });
    }
  }
}

async function stopVoiceDictation() {
  if (voicePhase !== 'recording') return;
  const gen = voiceOpGen;
  const sid = voiceSessionId;
  const cap = voiceCapture;
  voiceCapture = null;
  clearInterval(voiceElapsedTimer);
  voiceElapsedTimer = null;

  voicePhase = 'transcribing';
  renderVoiceUi();

  try {
    if (cap) await cap.stop();
    if (gen !== voiceOpGen || dockMode === 'idle') return;
    const ta = document.getElementById('dockInput');
    const draft = ta ? ta.value : composerDraft;
    const sel = voiceSelection || { start: draft.length, end: draft.length };
    const r = await window.pet.voiceFinish({ sessionId: sid, draft, selection: sel });
    if (gen !== voiceOpGen || dockMode === 'idle') return;

    voiceSessionId = null;
    if (r && r.ok && r.text) {
      const submitOpts = voiceSubmitAfter;
      voiceSubmitAfter = null;
      voicePhase = 'idle';
      voicePreview = null;
      voiceError = null;

      if (dockMode === 'voice') {
        appendTranscriptToDraft(r.text);
        openComposer({ focusEnd: true });
      } else {
        renderComposeBar();
        const promptEl = document.getElementById('dockInput');
        insertTranscriptAtSelection(promptEl, r.text, sel);
      }
      if (submitOpts) submitComposer(submitOpts);
      return;
    }

    if (r && r.code === 'no-speech') {
      setVoiceError('No speech heard.', { code: 'no-speech' });
      return;
    }

    setVoiceError((r && r.error) || 'Transcription failed.', {
      code: (r && r.code) || 'transcription-failed',
      needsT3Setup: !!(r && r.needsT3Setup),
    });
  } catch (err) {
    if (gen !== voiceOpGen) return;
    setVoiceError((err && err.message) || 'Transcription failed.', { code: 'transcription-failed' });
  }
}

if (typeof window.pet.onVoicePreview === 'function') {
  window.pet.onVoicePreview(ev => {
    if (!ev || ev.sessionId !== voiceSessionId) return;
    if (voicePhase !== 'recording' && voicePhase !== 'transcribing') return;
    voicePreview = { committed: String(ev.committed || ''), tentative: String(ev.tentative || '') };
    updateVoicePreviewDom();
  });
}

function populateComposerProjects(preferredKey = '') {
  const sel = document.getElementById('dockProj');
  if (!sel) return;
  if (!composerProjectsLoaded && !composerProjects.length) {
    sel.innerHTML = '<option value="" disabled selected>Loading…</option>';
    return;
  }
  const multiEnv = new Set(composerProjects.map(p => p.envId)).size > 1;
  const opts = composerProjects.map(p => {
    const label = multiEnv && !p.isLocal ? `${p.name} (${p.envLabel})` : p.name;
    return `<option value="${esc(p.key)}">${esc(label)}</option>`;
  });
  opts.push('<option value="scratch">Scratch</option>');
  sel.innerHTML = opts.join('');
  const hasOption = v => !!v && [...sel.options].some(o => o.value === v);
  if (composerUserPicked && hasOption(composerSelected)) sel.value = composerSelected;
  else if (hasOption(preferredKey)) sel.value = preferredKey;
  else if (hasOption(composerSelected)) sel.value = composerSelected;
  else if (composerProjects.length) sel.value = composerProjects[0].key;
  else sel.value = 'scratch';
  composerSelected = sel.value;
}

function releaseMouseIfIdle() {
  if (dockMode !== 'idle' || drag) return;
  if (!sprite.matches(':hover') && !bubble.matches(':hover') && !(dock && dock.matches(':hover'))) {
    hovering = false;
    window.pet.mouse(false);
    syncBubble();
  }
}

function closeDockInput({ keepDraft = true } = {}) {
  if (dockMode === 'idle') return;
  const ta = document.getElementById('dockInput');
  if (ta) composerDraft = keepDraft ? ta.value : '';
  const sel = document.getElementById('dockProj');
  if (composerUserPicked && sel && sel.value) composerSelected = sel.value;
  else if (!keepDraft) { composerSelected = ''; composerUserPicked = false; }
  dockMode = 'idle';
  composerSending = false;
  composerError = '';
  cancelVoiceDictation();
  renderDockIdle();
  releaseMouseIfIdle();
}

async function submitComposer({ openInT3 = false } = {}) {
  if (dockMode !== 'compose' || composerSending) return;
  if (voicePhase === 'recording') {
    voiceSubmitAfter = { openInT3 };
    stopVoiceDictation();
    return;
  }
  if (voicePhase === 'preparing' || voicePhase === 'transcribing') {
    voiceSubmitAfter = { openInT3 };
    return;
  }
  if (!composerProjectsLoaded) {
    await ensureComposerProjects();
    if (dockMode !== 'compose') return;
  }
  const ta = document.getElementById('dockInput');
  const sel = document.getElementById('dockProj');
  const prompt = ta ? ta.value.trim() : '';
  const pickedKey = (sel && sel.value) || composerSelected || 'scratch';
  const picked = composerProjects.find(p => p.key === pickedKey);
  const scratch = pickedKey === 'scratch' || !picked;

  composerError = '';
  composerSending = true;
  if (ta) ta.disabled = true;
  renderComposeBar();
  updateComposerBanners();

  try {
    const r = await window.pet.launchThread({
      projectId: scratch ? '' : picked.projectId,
      envId: scratch ? '' : picked.envId,
      scratch,
      prompt,
      openInT3: openInT3 || !prompt,
    });
    if (r && r.ok) {
      composerDraft = '';
      composerSelected = '';
      composerUserPicked = false;
      closeDockInput({ keepDraft: false });
      react(prompt ? 'jumping' : 'waving', 1);
      note(prompt ? `Started: ${r.title || 'New thread'}` : 'Opened new thread in T3', 'ok');
      return;
    }
    if (r && r.needsActions) {
      composerActionsEnabled = false;
      composerError = '';
      updateComposerBanners();
    } else {
      composerError = (r && r.error) || 'Could not start thread.';
      updateComposerBanners();
    }
  } catch (err) {
    composerError = (err && err.message) || 'Could not start thread.';
    updateComposerBanners();
  } finally {
    composerSending = false;
    if (dockMode === 'compose') {
      renderComposeBar();
      const inputEl = document.getElementById('dockInput');
      if (inputEl) { inputEl.disabled = false; inputEl.focus(); }
    }
  }
}

function openComposer({ autoDictate = false, focusEnd = true } = {}) {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  clearTimeout(hoverLeaveTimer);
  if (dockMode === 'compose') {
    window.pet.focusSelf();
    const existingTa = document.getElementById('dockInput');
    if (existingTa) existingTa.focus();
    if (autoDictate && !isVoiceBusy()) startVoiceDictation({ standalone: false });
    return;
  }

  dockMode = 'compose';
  composerSending = false;
  composerError = '';
  window.pet.focusSelf();

  dock.className = 'compose';
  dock.innerHTML = `
    <textarea class="dock-input" id="dockInput" rows="1" placeholder="Ask T3 Code…"></textarea>
    <div id="dockPreviewSlot"></div>
    <div class="dock-banner" id="dockAuth" hidden>
      <span>Enable Thread actions to start</span>
      <button type="button" id="dockEnable">Enable</button>
    </div>
    <div class="dock-banner error" id="dockErr" hidden></div>
    <div class="dock-bar" id="dockBar"></div>`;

  const ta = document.getElementById('dockInput');
  ta.value = composerDraft;
  autoSizeComposerInput(ta);
  ta.addEventListener('input', () => {
    composerDraft = ta.value;
    composerError = '';
    autoSizeComposerInput(ta);
    updateComposerBanners();
  });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (isVoiceBusy() || voicePhase === 'error') cancelVoiceDictation();
      else closeDockInput({ keepDraft: true });
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitComposer({ openInT3: e.metaKey || e.ctrlKey });
    }
  });
  document.getElementById('dockEnable').addEventListener('click', async e => {
    e.stopPropagation();
    const btn = e.currentTarget;
    composerEnabling = true;
    btn.disabled = true;
    btn.textContent = 'Enabling…';
    try {
      const r = await window.pet.enableActions();
      if (dockMode !== 'compose') return;
      if (r && r.ok) {
        composerActionsEnabled = true;
        composerError = '';
        updateComposerBanners();
      } else {
        composerError = (r && r.error) || 'Sign-in cancelled.';
        updateComposerBanners();
      }
    } finally {
      composerEnabling = false;
      btn.disabled = false;
      btn.textContent = 'Enable';
      if (dockMode === 'compose') {
        window.pet.focusSelf();
        ta.focus();
      }
    }
  });

  renderComposeBar();
  updateComposerBanners();
  ta.focus();
  if (focusEnd) ta.setSelectionRange(ta.value.length, ta.value.length);

  if (autoDictate) startVoiceDictation({ standalone: false });
  ensureComposerProjects();
}

function openVoicePill() {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  clearTimeout(hoverLeaveTimer);
  if (dockMode === 'compose') {
    startVoiceDictation({ standalone: false });
  } else {
    startVoiceDictation({ standalone: true });
  }
}

if (typeof window.pet.onCompose === 'function') {
  window.pet.onCompose(() => openComposer());
}
if (typeof window.pet.onVoiceCompose === 'function') {
  window.pet.onVoiceCompose(() => openVoicePill());
}

// ---------- placement: pet, morphing below-pet dock, and status bubble above ----------
let layout = null; // { x, y, w, h } of the pet inside this window, from the main process
const petwrapEl = document.getElementById('petwrap');

function positionDockAndPet() {
  if (!layout || !dock) return;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const dw = dock.offsetWidth || (dockMode === 'idle' ? 96 : 260);
  const dh = dock.offsetHeight || 30;
  const gap = 6;
  const naturalTop = layout.y + layout.h + gap;
  const overflow = Math.max(0, (naturalTop + dh) - (H - 6));
  const nextLift = dockMode === 'idle' ? 0 : Math.min(overflow, Math.max(0, layout.y - 8));
  petLift = nextLift;
  petwrapEl.style.transform = petLift > 0 ? `translateY(${-Math.round(petLift)}px)` : '';

  const cx = layout.x + layout.w / 2;
  const rawLeft = dockMode === 'idle' ? (cx - dw / 2) : (cx - dw * 0.78);
  const left = Math.min(Math.max(rawLeft, 4), W - dw - 4);
  const top = Math.min(Math.max(naturalTop - petLift, 4), H - dh - 4);
  dock.style.left = `${Math.round(left)}px`;
  dock.style.top = `${Math.round(top)}px`;
  positionBubble();
}

function applyLayout(l) {
  if (!l) return;
  layout = l;
  petwrapEl.style.left = `${l.x}px`;
  petwrapEl.style.top = `${l.y}px`;
  positionDockAndPet();
}

/** Status bubble above the pet if it fits, else below the dock; follows petLift seamlessly. */
function positionBubble() {
  if (!layout) return;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const bw = bubble.offsetWidth || 286;
  const gap = 10;
  const cx = layout.x + layout.w / 2;
  const petTop = layout.y - petLift;
  const dockBottom = dock
    ? Math.max(layout.y + layout.h - petLift, (parseFloat(dock.style.top) || (layout.y + layout.h)) + (dock.offsetHeight || 30))
    : (layout.y + layout.h - petLift);
  const spaceAbove = petTop - gap - 4;
  const spaceBelow = H - dockBottom - gap - 4;
  const prelimBh = bubble.offsetHeight || 120;
  const below = spaceAbove < Math.min(prelimBh, 130) && spaceBelow > spaceAbove;
  const availH = below ? spaceBelow : spaceAbove;
  const maxBubbleH = Math.max(110, Math.floor(availH));
  bubble.style.maxHeight = `${maxBubbleH}px`;
  bubble.style.setProperty('--bubble-clip-max-h', `${Math.max(108, maxBubbleH - 2)}px`);
  bubble.style.setProperty('--rows-max-h', `${Math.max(60, maxBubbleH - 52)}px`);
  const left = Math.min(Math.max(cx - bw * 0.78, 4), W - bw - 4);
  const tail = Math.min(Math.max(cx - left, 22), bw - 22);
  bubble.style.left = `${Math.round(left)}px`;
  if (below) {
    bubble.style.top = `${Math.round(dockBottom + gap)}px`;
    bubble.style.bottom = 'auto';
  } else {
    bubble.style.top = 'auto';
    bubble.style.bottom = `${Math.round(H - (petTop - gap))}px`;
  }
  bubble.style.setProperty('--tail-x', `${Math.round(tail)}px`);
  bubble.classList.toggle('below', below);
}
renderDockIdle();
window.pet.onLayout(applyLayout);
window.pet.layout().then(applyLayout);

function updateBadge() {
  const c = (snapshot && snapshot.counts) || {};
  const need = (c.waiting || 0) + (c['needs-reply'] || 0);
  const fail = c.failed || 0;
  const lim = c.limited || 0;
  if (need) { badge.textContent = need; badge.className = ''; }
  else if (fail) { badge.textContent = '!'; badge.className = 'failed'; }
  else if (lim) { badge.textContent = '!'; badge.className = ''; }
  else badge.className = 'hidden';
}

function setToast(event, extraCount, ms) {
  activeToast = {
    event,
    heading: EVENT_HEAD[event.kind] || 'Update',
    extraCount: extraCount || 0,
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    activeToast = null;
    syncBubble();
  }, ms);
}

let lastProblem = null;
function onTasks(p) {
  const prevAnim = mood.anim;
  // A set-up step that needs the user (not just "T3 is closed"): say so once, without waiting for a hover.
  const pr = p.snapshot && p.snapshot.problem;
  const code = pr && pr.code !== 'not-running' ? pr.code : null;
  const newProblem = code && code !== lastProblem;
  lastProblem = code;
  snapshot = p.snapshot;
  mood = p.mood;
  updateBadge();
  if (p.events && p.events.length) {
    const e = p.events[0];
    setToast(e, p.events.length - 1, 8000);
    if (e.kind === 'done') react('jumping', 1);
    else if (e.kind === 'waiting' || e.kind === 'needs-reply' || e.kind === 'limited') react('waving', 1);
    else if (e.kind === 'failed') react('failed', 1);
  } else if (newProblem) {
    showProblemToast = true;
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => { showProblemToast = false; syncBubble(); }, 12000);
    react('waving', 1);
  }
  syncBubble();
  if (!override && mood.anim !== prevAnim) restart();
}

// ---------- mouse: capture only over the pet, status bubble, and dock; drag; click ----------
function onEnterInteractive() {
  clearTimeout(hoverLeaveTimer);
  window.pet.mouse(true);
  if (hovering) return;
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = setTimeout(() => {
    hoverEnterTimer = null;
    if (drag || hovering) return;
    if (!sprite.matches(':hover') && !bubble.matches(':hover')) return;
    hovering = true;
    syncBubble();
  }, HOVER_ENTER_MS);
}
function onLeaveInteractive() {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  if (drag) return;
  if (sprite.matches(':hover') || bubble.matches(':hover') || (dock && dock.matches(':hover'))) return;
  window.pet.mouse(false);
  clearTimeout(hoverLeaveTimer);
  hoverLeaveTimer = setTimeout(() => {
    if (drag) return;
    if (sprite.matches(':hover') || bubble.matches(':hover')) return;
    hovering = false;
    syncBubble();
  }, HOVER_LEAVE_MS);
}
for (const el of [sprite, bubble]) {
  el.addEventListener('mouseenter', onEnterInteractive);
  el.addEventListener('mouseleave', onLeaveInteractive);
}
if (dock) {
  dock.addEventListener('mouseenter', () => {
    clearTimeout(hoverLeaveTimer);
    clearTimeout(hoverEnterTimer);
    hoverEnterTimer = null;
    window.pet.mouse(true);
  });
  dock.addEventListener('mouseleave', onLeaveInteractive);
  dock.addEventListener('click', e => {
    const idleBtn = e.target.closest('[data-dock]');
    if (idleBtn) {
      e.stopPropagation();
      const act = idleBtn.dataset.dock;
      if (act === 'new') openComposer();
      else if (act === 'voice') openVoicePill();
      else if (act === 'tasks') window.pet.click();
      return;
    }
    const vBtn = e.target.closest('[data-vact]');
    if (vBtn) {
      e.stopPropagation();
      const act = vBtn.dataset.vact;
      if (act === 'stop') stopVoiceDictation();
      else if (act === 'cancel' || act === 'dismiss') cancelVoiceDictation();
      else if (act === 'retry') {
        const standalone = dockMode === 'voice';
        voicePhase = 'idle';
        voiceError = null;
        startVoiceDictation({ standalone });
      }
      else if (act === 'mic-settings' && typeof window.pet.openMicSettings === 'function') window.pet.openMicSettings();
      else if (act === 'open-t3' && typeof window.pet.focusT3 === 'function') window.pet.focusT3();
      return;
    }
    const cBtn = e.target.closest('[data-cact]');
    if (cBtn) {
      e.stopPropagation();
      const act = cBtn.dataset.cact;
      if (act === 'voice') startVoiceDictation({ standalone: false });
      else if (act === 'open') submitComposer({ openInT3: true });
      else if (act === 'send') submitComposer({ openInT3: false });
    }
  });
}
window.addEventListener('keydown', e => {
  if (dockMode === 'idle') return;
  if (e.key === 'Escape') {
    e.preventDefault();
    if (isVoiceBusy() || voicePhase === 'error') cancelVoiceDictation();
    else closeDockInput({ keepDraft: true });
    return;
  }
  if (dockMode === 'voice' && voicePhase === 'recording' && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    stopVoiceDictation();
  }
});
window.addEventListener('blur', () => {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  if (drag) return;
  if (dockMode !== 'idle') {
    if (!composerSending && !composerEnabling && !isVoiceBusy()) closeDockInput({ keepDraft: true });
    return;
  }
  clearTimeout(hoverLeaveTimer);
  hovering = false;
  window.pet.mouse(false);
  syncBubble();
});

let drag = null;
sprite.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  sprite.setPointerCapture(e.pointerId);
  drag = { x: e.screenX, y: e.screenY, sx: e.screenX, sy: e.screenY, moved: false, lastDir: null };
});
sprite.addEventListener('pointermove', e => {
  if (!drag) return;
  const dx = e.screenX - drag.x;
  const dy = e.screenY - drag.y;
  if (!drag.moved && Math.hypot(e.screenX - drag.sx, e.screenY - drag.sy) > 4) {
    drag.moved = true;
    sprite.classList.add('dragging');
    if (dock) dock.classList.add('dragging');
  }
  if (drag.moved && (dx || dy)) {
    window.pet.drag(dx, dy);
    drag.x = e.screenX;
    drag.y = e.screenY;
    const dir = dx > 2 ? 'running-right' : dx < -2 ? 'running-left' : drag.lastDir;
    if (dir && dir !== drag.lastDir) {
      drag.lastDir = dir;
      override = { state: dir, loops: 1, sticky: true, speed: 1.2 };
      restart();
    }
  }
});
// Pointer capture lost (window hidden mid-drag, touch cancelled): end the drag so hover never moves the pet.
sprite.addEventListener('pointercancel', () => {
  if (!drag) return;
  const moved = drag.moved;
  drag = null;
  sprite.classList.remove('dragging');
  if (dock) dock.classList.remove('dragging');
  if (moved) { override = null; restart(); window.pet.dragEnd(); }
  if (!sprite.matches(':hover') && !bubble.matches(':hover') && !(dock && dock.matches(':hover'))) {
    clearTimeout(hoverLeaveTimer);
    hovering = false;
    window.pet.mouse(false);
    syncBubble();
  }
});
sprite.addEventListener('pointerup', e => {
  if (!drag) return;
  const moved = drag.moved;
  drag = null;
  sprite.classList.remove('dragging');
  if (dock) dock.classList.remove('dragging');
  try {
    if (typeof sprite.hasPointerCapture !== 'function' || sprite.hasPointerCapture(e.pointerId)) {
      sprite.releasePointerCapture(e.pointerId);
    }
  } catch {}
  if (moved) {
    override = null;
    restart();
    window.pet.dragEnd();
  } else if (dockMode !== 'idle') {
    closeDockInput({ keepDraft: true });
  } else {
    window.pet.click();
  }
});
sprite.addEventListener('contextmenu', e => { e.preventDefault(); window.pet.menu(); });

function clearNote() {
  clearTimeout(noteTimer);
  noteTimer = null;
  if (!activeNote) return;
  activeNote = null;
  syncBubble();
}

/** A short line at the bottom of the bubble (no native dialogs). */
function note(text, kind, opts = {}) {
  const actions = Array.isArray(opts.actions) ? opts.actions : [];
  const durationMs = Number.isFinite(opts.durationMs)
    ? opts.durationMs
    : (actions.length ? 12000 : (kind === 'error' ? 8000 : 4500));
  activeNote = { text, kind: kind || '', actions };
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    activeNote = null;
    syncBubble();
  }, durationMs);
  syncBubble();
}

bubble.addEventListener('click', async e => {
  const noteBtn = e.target.closest('[data-note-act]');
  if (noteBtn) {
    e.stopPropagation();
    const act = noteBtn.dataset.noteAct;
    const key = noteBtn.dataset.thread || '';
    if (act === 'open' && key) {
      clearNote();
      window.pet.openThread(key);
    } else if (act === 'dismiss' && key) {
      noteBtn.disabled = true;
      const r = await window.pet.threadAction(key, 'dismiss');
      if (r && r.ok) note('Hidden until it changes', 'ok');
      else note((r && r.error) || 'Could not hide thread.', 'error');
    } else if (act === 'close') {
      clearNote();
    }
    return;
  }
  if (e.target.closest('.note')) {
    e.stopPropagation();
    return;
  }
  const btn = e.target.closest('[data-act]');
  const row = e.target.closest('[data-thread]');
  if (btn && row) {
    e.stopPropagation();
    btn.disabled = true;
    const key = row.dataset.thread;
    const act = btn.dataset.act;
    const r = await window.pet.threadAction(key, act);
    btn.disabled = false;
    if (r.ok) {
      row.classList.add('gone');
      const runningRow = /\b(running|stale|waiting)\b/.test(row.className);
      note(act === 'settle' ? (runningRow ? 'Will settle when this turn ends' : 'Settled') : 'Hidden until it changes', 'ok');
    } else if (r.needsActions) {
      note('Turn on thread actions in the panel’s Settings to settle from here.', 'error');
    } else if (r.linkAccessLimited) {
      note(r.error || 'Linked machine access is too low for this thread.', 'error', {
        actions: [
          { act: 'open', label: 'Open in T3', threadKey: key },
          ...(act !== 'dismiss' ? [{ act: 'dismiss', label: 'Hide here', threadKey: key }] : []),
          { act: 'close', label: 'Dismiss' },
        ],
      });
    } else {
      note(r.error || 'That did not work.', 'error');
    }
    return;
  }
  if (row) window.pet.openThread(row.dataset.thread);
  else window.pet.click();
});
sprite.addEventListener('dblclick', () => react('waving', 1));

// ---------- boot ----------
window.pet.onConfig(applyConfig);
window.pet.onTasks(onTasks);
window.pet.config().then(applyConfig);
window.pet.tasks().then(p => { if (p && p.snapshot) onTasks({ ...p, events: [] }); });
