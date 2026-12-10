// Pet window: plays a Codex pet atlas, keeps active/blocked threads always visible above the pet,
// expands on hover to show details + finished threads, and handles drag/click.
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
const sprite = document.getElementById('sprite');
const bubble = document.getElementById('bubble');
const bubbleClip = document.getElementById('bubble-clip') || bubble;
const badge = document.getElementById('badge');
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
let composing = false;
let composerDraft = '';
let composerSelected = '';
let composerUserPicked = false;
let composerProjectsLoaded = false;
let composerProjects = [];
let composerActionsEnabled = true;
let composerSending = false;
let composerEnabling = false;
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

function fullRowHtml(key, state, title, detail, label, machine, extraClass = '') {
  const st = BM.safeState(state);
  const icons = window.ICONS || {};
  const quick = QUICK.has(st)
    ? `<div class="qa"><button data-act="settle" title="Settle">${icons.check || '✓'}</button><button data-act="dismiss" title="Hide until it changes">${icons.eyeOff || '×'}</button></div>`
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
  return `<div class="note ${esc(activeNote.kind || '')}">${esc(activeNote.text)}</div>`;
}

function newBtnHtml() {
  const icons = window.ICONS || {};
  return `<button type="button" class="new-btn" data-new-thread="1" title="Start a new thread in T3 Code">${icons.plus || '+'}<span>New</span></button>`;
}

function renderBubbleHtml(view) {
  const multi = !!(snapshot && (snapshot.environments || []).length > 1);
  const machineOf = t => (multi && !t.isLocal ? t.envLabel : '');

  if (view.mode === 'loading') {
    return `<div class="head"><span class="head-title">${esc(view.header)}</span>${newBtnHtml()}</div>`;
  }
  if (view.mode === 'problem') {
    const pr = snapshot && snapshot.problem;
    return `<div class="head"><span class="head-title">${esc(view.header)}</span></div><div class="d solo">${esc(pr ? pr.text : (snapshot && snapshot.error) || '')}</div><div class="more">${esc(view.footer)}</div>`;
  }
  if (view.mode === 'toast' && view.toastEvent) {
    const e = view.toastEvent;
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span></div>${fullRowHtml(e.key, e.kind, e.title, e.detail, 'Click to open', e.envLabel, 'toast-row')}${more}${renderNoteHtml()}`;
  }
  if (view.mode === 'pinned') {
    const toastBanner = view.toastEvent
      ? compactRowHtml(view.toastEvent.key, view.toastEvent.kind, view.toastEvent.title, view.toastEvent.envLabel, 'toast-row')
      : '';
    const rows = view.pinnedRows
      .map(t => compactRowHtml(t.key || t.id, t.state, t.title, machineOf(t)))
      .join('');
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span></div>${toastBanner}${rows}${more}${renderNoteHtml()}`;
  }
  if (view.mode === 'hover') {
    if (!view.pinnedRows.length && !view.doneRows.length) {
      return `<div class="head"><span class="mood idle"></span><span class="head-title">All caught up</span>${newBtnHtml()}</div><div class="d solo">Nothing is running or waiting for you. Click me for the task list.</div>${renderNoteHtml()}`;
    }
    let sections = '';
    if (view.pinnedRows.length) {
      const liveRows = view.pinnedRows
        .map(t => fullRowHtml(t.key || t.id, t.state, t.title, t.detail, LABEL[BM.safeState(t.state)], machineOf(t)))
        .join('');
      sections += liveRows;
    }
    if (view.doneRows.length) {
      const totalDone = view.doneRows.length + view.hiddenDone;
      const doneRows = view.doneRows
        .map(t => fullRowHtml(t.key || t.id, t.state, t.title, t.detail, LABEL[BM.safeState(t.state)], machineOf(t)))
        .join('');
      const head = view.pinnedRows.length
        ? `<div class="sec-head"><span>Finished</span><span class="cnt">${totalDone}</span></div>`
        : '';
      sections += head + doneRows;
    }
    const more = view.footer ? `<div class="more">${esc(view.footer)}</div>` : '';
    return `<div class="head"><span class="mood ${esc(view.moodAnim)}"></span><span class="head-title">${esc(view.header)}</span>${newBtnHtml()}</div><div class="rows-scroll">${sections}</div>${more}${renderNoteHtml()}`;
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
  if (composing) {
    bubble.classList.remove('pinned', 'hover', 'hidden');
    bubble.classList.add('composing');
    lastBubbleMode = 'composing';
    positionBubble();
    return;
  }
  const wasHidden = bubble.classList.contains('hidden');
  const prevMode = lastBubbleMode;
  const prevH = !wasHidden ? bubbleClip.getBoundingClientRect().height : 0;

  bubble.classList.remove('composing');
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
  positionBubble();
  bubble.classList.remove('hidden');
  if (!wasHidden && changed) {
    const reveal = prevMode !== view.mode && view.mode === 'hover';
    animateBubbleHeight(prevH, reveal);
  } else if (wasHidden) {
    clearBubbleAnim();
  }
}

// ---------- inline quick new-thread composer ----------
function populateComposerProjects(preferredKey = '') {
  const sel = document.getElementById('cmpProj');
  if (!sel) return;
  if (!composerProjectsLoaded && !composerProjects.length) {
    sel.innerHTML = '<option value="" disabled selected>Loading projects…</option>';
    return;
  }
  const multiEnv = new Set(composerProjects.map(p => p.envId)).size > 1;
  const opts = composerProjects.map(p => {
    const label = multiEnv && !p.isLocal ? `${p.name} (${p.envLabel})` : p.name;
    return `<option value="${esc(p.key)}">${esc(label)}</option>`;
  });
  opts.push('<option value="scratch">Scratch (new folder)</option>');
  sel.innerHTML = opts.join('');
  const hasOption = v => !!v && [...sel.options].some(o => o.value === v);
  if (composerUserPicked && hasOption(composerSelected)) sel.value = composerSelected;
  else if (hasOption(preferredKey)) sel.value = preferredKey;
  else if (composerProjects.length) sel.value = composerProjects[0].key;
  else sel.value = 'scratch';
  composerSelected = sel.value;
}

function updateComposerAuthUi() {
  const auth = document.getElementById('cmpAuth');
  if (auth) auth.hidden = !!composerActionsEnabled;
  positionBubble();
}

function setComposerStatus(msg, isError = false) {
  const hint = document.getElementById('cmpHint');
  if (!hint) return;
  hint.textContent = msg;
  hint.classList.toggle('error', !!isError);
}

function closeComposer({ keepDraft = true } = {}) {
  if (!composing) return;
  const ta = document.getElementById('cmpPrompt');
  if (ta) composerDraft = keepDraft ? ta.value : '';
  const sel = document.getElementById('cmpProj');
  if (composerUserPicked && sel && sel.value) composerSelected = sel.value;
  else if (!keepDraft) { composerSelected = ''; composerUserPicked = false; }
  composing = false;
  composerSending = false;
  bubbleHtml = '';
  bubble.classList.remove('composing');
  if (!sprite.matches(':hover') && !bubble.matches(':hover')) {
    hovering = false;
    window.pet.mouse(false);
  }
  syncBubble();
}

async function submitComposer({ openInT3 = false } = {}) {
  if (!composing || composerSending) return;
  if (!composerProjectsLoaded) {
    setComposerStatus('Loading projects…');
    return;
  }
  const ta = document.getElementById('cmpPrompt');
  const sel = document.getElementById('cmpProj');
  const sendBtn = document.getElementById('cmpSend');
  const openBtn = document.getElementById('cmpOpen');
  const prompt = ta ? ta.value.trim() : '';
  const pickedKey = sel ? sel.value : 'scratch';
  const picked = composerProjects.find(p => p.key === pickedKey);
  const scratch = pickedKey === 'scratch' || !picked;

  composerSending = true;
  if (sendBtn) sendBtn.disabled = true;
  if (openBtn) openBtn.disabled = true;
  if (ta) ta.disabled = true;
  setComposerStatus(prompt ? 'Starting thread…' : 'Opening in T3…');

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
      closeComposer({ keepDraft: false });
      react(prompt ? 'jumping' : 'waving', 1);
      note(prompt ? `Started: ${r.title || 'New thread'}` : 'Opened new thread in T3', 'ok');
      return;
    }
    if (r && r.needsActions) {
      composerActionsEnabled = false;
      updateComposerAuthUi();
      setComposerStatus('Enable Thread actions above first.', true);
    } else {
      setComposerStatus((r && r.error) || 'Could not start thread.', true);
    }
  } catch (err) {
    setComposerStatus((err && err.message) || 'Could not start thread.', true);
  } finally {
    composerSending = false;
    if (composing) {
      if (sendBtn) sendBtn.disabled = false;
      if (openBtn) openBtn.disabled = false;
      if (ta) { ta.disabled = false; ta.focus(); }
    }
  }
}

async function openComposer() {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  clearTimeout(hoverLeaveTimer);
  const wasHidden = bubble.classList.contains('hidden');
  const prevH = !wasHidden ? bubbleClip.getBoundingClientRect().height : 0;
  composing = true;
  composerSending = false;
  bubbleHtml = '';
  window.pet.mouse(true);
  window.pet.focusSelf();

  const icons = window.ICONS || {};
  bubble.classList.remove('pinned', 'hover', 'hidden');
  bubble.classList.add('composing');
  lastBubbleMode = 'composing';
  bubbleClip.innerHTML = `
    <div class="head">
      <span class="head-title">New thread</span>
      <button type="button" class="close-btn" id="cmpClose" title="Cancel (Esc)">${icons.close || '×'}</button>
    </div>
    <div class="cmp">
      <select class="cmp-select" id="cmpProj" aria-label="Project"></select>
      <textarea class="cmp-prompt" id="cmpPrompt" rows="3" placeholder="Ask T3 Code… (Enter to start)"></textarea>
      <div class="cmp-auth" id="cmpAuth" hidden>
        <span>Needs Thread actions sign-in</span>
        <button type="button" id="cmpEnable">Enable</button>
      </div>
      <div class="cmp-foot">
        <span class="cmp-hint" id="cmpHint">Shift+↵ newline</span>
        <div class="cmp-actions">
          <button type="button" class="cmp-btn icon" id="cmpOpen" title="Start &amp; open in T3 Code">${icons.external || '↗'}</button>
          <button type="button" class="cmp-btn primary" id="cmpSend">Start ↵</button>
        </div>
      </div>
    </div>`;

  populateComposerProjects();
  updateComposerAuthUi();
  const ta = document.getElementById('cmpPrompt');
  const sel = document.getElementById('cmpProj');
  ta.value = composerDraft;
  ta.addEventListener('input', () => { composerDraft = ta.value; });
  sel.addEventListener('change', () => { composerUserPicked = true; composerSelected = sel.value; ta.focus(); });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); closeComposer({ keepDraft: true }); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitComposer({ openInT3: e.metaKey || e.ctrlKey });
    }
  });
  document.getElementById('cmpClose').addEventListener('click', e => { e.stopPropagation(); closeComposer({ keepDraft: true }); });
  document.getElementById('cmpSend').addEventListener('click', e => { e.stopPropagation(); submitComposer({ openInT3: false }); });
  document.getElementById('cmpOpen').addEventListener('click', e => { e.stopPropagation(); submitComposer({ openInT3: true }); });
  document.getElementById('cmpEnable').addEventListener('click', async e => {
    e.stopPropagation();
    const btn = e.currentTarget;
    composerEnabling = true;
    btn.disabled = true;
    btn.textContent = 'Enabling…';
    try {
      const r = await window.pet.enableActions();
      if (!composing) return;
      if (r && r.ok) {
        composerActionsEnabled = true;
        updateComposerAuthUi();
        setComposerStatus('Ready — press Enter to start');
      } else {
        setComposerStatus((r && r.error) || 'Sign-in cancelled.', true);
      }
    } finally {
      composerEnabling = false;
      btn.disabled = false;
      btn.textContent = 'Enable';
      if (composing) {
        window.pet.focusSelf();
        ta.focus();
      }
    }
  });

  positionBubble();
  if (!wasHidden) animateBubbleHeight(prevH, true);
  else clearBubbleAnim();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  try {
    const info = await window.pet.launchProjects();
    if (!composing || !info) return;
    composerProjectsLoaded = true;
    if (Array.isArray(info.projects)) composerProjects = info.projects;
    composerActionsEnabled = info.actionsEnabled !== false;
    populateComposerProjects(info.defaultProject || info.lastProject || '');
    updateComposerAuthUi();
  } catch {
    if (!composing) return;
    composerProjectsLoaded = true;
    populateComposerProjects();
  }
}

if (typeof window.pet.onCompose === 'function') {
  window.pet.onCompose(() => openComposer());
}

// ---------- placement: where the pet sits in its window, and where the bubble fits ----------
let layout = null; // { x, y, w, h } of the pet inside this window, from the main process
const petwrapEl = document.getElementById('petwrap');
function applyLayout(l) {
  if (!l) return;
  layout = l;
  petwrapEl.style.left = `${l.x}px`;
  petwrapEl.style.top = `${l.y}px`;
  positionBubble();
}
/** Above the pet if it fits, else below; anchored to the edge facing the pet so height transitions never jitter the tail. */
function positionBubble() {
  if (!layout) return;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const bw = bubble.offsetWidth || 286;
  const gap = 10;
  const cx = layout.x + layout.w / 2;
  const spaceAbove = layout.y - gap - 4;
  const spaceBelow = H - (layout.y + layout.h) - gap - 4;
  const prelimBh = bubble.offsetHeight || 120;
  const below = spaceAbove < Math.min(prelimBh, 150) && spaceBelow > spaceAbove;
  const availH = below ? spaceBelow : spaceAbove;
  bubble.style.setProperty('--rows-max-h', `${Math.max(84, Math.floor(availH - 84))}px`);
  bubble.style.maxHeight = `${Math.max(120, Math.floor(availH))}px`;
  const left = Math.min(Math.max(cx - bw * 0.78, 4), W - bw - 4);
  const tail = Math.min(Math.max(cx - left, 22), bw - 22);
  bubble.style.left = `${Math.round(left)}px`;
  if (below) {
    bubble.style.top = `${Math.round(layout.y + layout.h + gap)}px`;
    bubble.style.bottom = 'auto';
  } else {
    bubble.style.top = 'auto';
    bubble.style.bottom = `${Math.round(H - (layout.y - gap))}px`;
  }
  bubble.style.setProperty('--tail-x', `${Math.round(tail)}px`);
  bubble.classList.toggle('below', below);
}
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

// ---------- mouse: capture only over the pet and bubble; drag; click ----------
function onEnterInteractive() {
  clearTimeout(hoverLeaveTimer);
  window.pet.mouse(true);
  if (composing || hovering) return;
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = setTimeout(() => {
    hoverEnterTimer = null;
    if (drag || composing || hovering) return;
    if (!sprite.matches(':hover') && !bubble.matches(':hover')) return;
    hovering = true;
    syncBubble();
  }, HOVER_ENTER_MS);
}
function onLeaveInteractive() {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  if (drag) return;
  window.pet.mouse(false);
  if (composing) return;
  clearTimeout(hoverLeaveTimer);
  hoverLeaveTimer = setTimeout(() => {
    if (drag || composing) return;
    if (sprite.matches(':hover') || bubble.matches(':hover')) return;
    hovering = false;
    syncBubble();
  }, HOVER_LEAVE_MS);
}
for (const el of [sprite, bubble]) {
  el.addEventListener('mouseenter', onEnterInteractive);
  el.addEventListener('mouseleave', onLeaveInteractive);
}
window.addEventListener('keydown', e => {
  if (composing && e.key === 'Escape') {
    e.preventDefault();
    closeComposer({ keepDraft: true });
  }
});
window.addEventListener('blur', () => {
  clearTimeout(hoverEnterTimer);
  hoverEnterTimer = null;
  if (drag) return;
  if (composing) {
    if (!composerSending && !composerEnabling) closeComposer({ keepDraft: true });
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
  if (moved) { override = null; restart(); window.pet.dragEnd(); }
  if (!sprite.matches(':hover') && !bubble.matches(':hover')) {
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
  try {
    if (typeof sprite.hasPointerCapture !== 'function' || sprite.hasPointerCapture(e.pointerId)) {
      sprite.releasePointerCapture(e.pointerId);
    }
  } catch {}
  if (moved) {
    override = null;
    restart();
    window.pet.dragEnd();
  } else if (composing) {
    closeComposer({ keepDraft: true });
  } else {
    window.pet.click();
  }
});
sprite.addEventListener('contextmenu', e => { e.preventDefault(); window.pet.menu(); });

/** A short line at the bottom of the bubble (no native dialogs). */
function note(text, kind) {
  activeNote = { text, kind: kind || '' };
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    activeNote = null;
    syncBubble();
  }, 4500);
  syncBubble();
}

bubble.addEventListener('click', async e => {
  if (composing) return;
  if (e.target.closest('[data-new-thread]')) {
    e.stopPropagation();
    openComposer();
    return;
  }
  const btn = e.target.closest('[data-act]');
  const row = e.target.closest('[data-thread]');
  if (btn && row) {
    e.stopPropagation();
    btn.disabled = true;
    const r = await window.pet.threadAction(row.dataset.thread, btn.dataset.act);
    btn.disabled = false;
    if (r.ok) {
      row.classList.add('gone');
      const runningRow = /\b(running|stale|waiting)\b/.test(row.className);
      note(btn.dataset.act === 'settle' ? (runningRow ? 'Will settle when this turn ends' : 'Settled') : 'Hidden until it changes', 'ok');
    } else if (r.needsActions) {
      note('Turn on thread actions in the panel’s Settings to settle from here.', 'error');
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
