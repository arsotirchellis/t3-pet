const $ = s => document.querySelector(s);
const esc = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
const ico = name => window.ICONS[name] || '';
const THIS_MACHINE = window.pet.platform === 'darwin' ? 'This Mac' : 'This PC';
const params = new URLSearchParams(location.search);
if ((params.get('platform') || window.pet.platform) === 'darwin') document.body.classList.add('mac');

// ---------- header ----------
$('#openT3').innerHTML = ico('external');
// show / hide the pet from the panel (also in the tray menu)
let petShown = true;
function applyPetVisibility(v) {
  petShown = !!v.visible;
  $('#petBtn').innerHTML = ico(petShown ? 'paw' : 'eyeOff');
  $('#petBtn').title = petShown ? 'Hide the pet' : 'Show the pet';
  $('#petBtn').classList.toggle('on', !petShown);
  if ($('#showPet')) $('#showPet').checked = petShown;
}
$('#petBtn').addEventListener('click', async () => {
  applyPetVisibility(await window.pet.setPetVisible(!petShown, 'panel paw button'));
  if (!petShown && window.say) window.say('Pet hidden. Click the paw (or the tray menu → Show pet) to bring it back.', 'info');
});
window.pet.onPetVisibility(applyPetVisibility);
window.pet.petVisibility().then(applyPetVisibility);
$('#pinBtn').innerHTML = ico('pin');
$('#closeBtn').innerHTML = ico('close');
let pinned = false;
$('#pinBtn').addEventListener('click', () => {
  pinned = !pinned;
  window.pet.pin(pinned);
  $('#pinBtn').innerHTML = ico(pinned ? 'pinned' : 'pin');
  $('#pinBtn').classList.toggle('on', pinned);
  $('#pinBtn').title = pinned ? 'Unpin (close when I click elsewhere)' : 'Keep this panel open';
});
$('#closeBtn').addEventListener('click', () => window.pet.close());
$('#openT3').addEventListener('click', () => window.pet.focusT3());
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.pet.close(); });
for (const [id, name] of [['#icoBellOff', 'bellOff'], ['#icoLink', 'link'], ['#icoShield', 'shield'], ['#icoPaw', 'paw'], ['#icoKey', 'key']]) $(id).innerHTML = ico(name);
$('#openPets').innerHTML = ico('folder') + 'Open folder';
document.querySelector('.ref-icon').innerHTML = ico('image');
for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = ico(el.dataset.icon);

let atlas = null;
let petCfg = null;
let avatar = null;
let emptyPet = null;
let petSprites = [];
let panelVisible = !document.hidden;
let renderTimer = null;

function startRenderTimer() {
  if (renderTimer) return;
  renderTimer = setInterval(render, 30000);
}
function stopRenderTimer() {
  if (!renderTimer) return;
  clearInterval(renderTimer);
  renderTimer = null;
}
function setPanelVisible(visible) {
  const next = !!visible;
  if (next === panelVisible) return;
  panelVisible = next;
  if (panelVisible) {
    if (avatar) avatar.play('idle', { rest: 2600 });
    if (emptyPet) emptyPet.play('waving', { speed: 1.3, rest: 2400 });
    startRenderTimer();
    render();
    if (!document.querySelector('[data-view="settings"]').hidden) {
      renderConnection();
      renderMuted();
    }
  } else {
    if (avatar) avatar.stop();
    if (emptyPet) emptyPet.stop();
    for (const s of petSprites) { s.stop(); s.frame(0, 'idle'); }
    stopRenderTimer();
  }
}

function applyPet(cfg) {
  const hadAtlas = !!atlas;
  petCfg = cfg;
  atlas = cfg.atlas;
  $('#petName').textContent = cfg.pet ? cfg.pet.displayName : 'T3 Pet';
  if (avatar) avatar.stop();
  if (emptyPet) emptyPet.stop();
  avatar = emptyPet = null;
  if (cfg.pet) {
    avatar = new MiniSprite($('#avatar'), { url: cfg.pet.dataUrl || cfg.pet.url, atlas, scale: 0.22 });
    emptyPet = new MiniSprite($('#emptyPet'), { url: cfg.pet.dataUrl || cfg.pet.url, atlas, scale: 0.55 });
    if (panelVisible) {
      avatar.play('idle', { rest: 2600 });
      emptyPet.play('waving', { speed: 1.3, rest: 2400 });
    }
  }
  if (!hadAtlas && atlas && lastPetsData) initPetCardSprites(lastPetsData);
}
window.pet.config().then(applyPet);
window.pet.onConfig(applyPet);

// ---------- tabs ----------
function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const s of document.querySelectorAll('.view')) s.hidden = s.dataset.view !== name;
  if (name === 'pets') loadPets();
  if (name === 'settings') loadSettings();
  $('#views').scrollTop = 0;
  $('#updateBanner').hidden = name === 'settings' || $('#updateBanner').dataset.visible !== 'true';
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
window.pet.onTab(showTab);
showTab(params.get('tab') || 'tasks');

// ---------- tasks ----------
const LABEL = { waiting: 'Needs your decision', 'needs-reply': 'Asking you', failed: 'Failed', limited: 'Usage limit reached', running: 'Working', stale: 'Stalled', done: 'Finished', stopped: 'Stopped', idle: 'Quiet' };
const VALID_STATES = new Set(Object.keys(LABEL));
function safeState(state) {
  return typeof state === 'string' && VALID_STATES.has(state) ? state : 'idle';
}
const GROUPS = [
  { name: 'Needs you', states: ['waiting', 'needs-reply'], chip: 'need' },
  { name: 'Failed', states: ['failed'], chip: 'fail' },
  { name: 'Limited', states: ['limited'], chip: 'need' },
  { name: 'Working', states: ['running', 'stale'], chip: 'run' },
  { name: 'Finished', states: ['done', 'stopped'], chip: 'done' },
];
const STATE_ICON = { waiting: 'hand', 'needs-reply': 'question', failed: 'x', limited: 'alert', running: 'bolt', stale: 'alert', done: 'checkCircle', stopped: 'stop', idle: 'dot' };
let filter = null;
let last = null;
let actionsHint = false;

function ago(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

function stepsHtml(steps) {
  if (!steps || !steps.length) return '';
  const done = steps.filter(s => s.status === 'completed').length;
  const cur = steps.find(s => s.status !== 'completed');
  return `<div class="steps"><div class="bar"><div style="width:${Math.round((done / steps.length) * 100)}%"></div></div>
    <div class="cur">${done}/${steps.length}${cur ? ' · ' + esc(cur.text) : ' · all steps done'}</div></div>`;
}

/** The parts of a task card. Kept separate so a refresh can update a card in place (see patchList). */
function taskParts(t, multiEnv) {
  const st = safeState(t.state);
  const machine = multiEnv ? `<span class="machine">${ico('monitor')}${esc(t.isLocal ? THIS_MACHINE : t.envLabel)}</span>` : '';
  // Only offer what T3 accepts for this state: a running thread has no finished run to settle or mark unread.
  const finished = ['done', 'stopped', 'failed', 'limited', 'needs-reply', 'idle'].includes(st);
  const canMute = !!(t.muted || t.scheduleKey || t.projectKey);
  const linkNote = t.linkAccessLimited ? ` (needs Full access link to ${t.envLabel || 'this machine'})` : '';
  const acts = [
    ['open', 'external', 'Open in T3'],
    ['settle', 'check', (finished ? 'Settle (mark as handled)' : 'Settle when this turn ends') + linkNote],
    ...(finished ? [['mark_unread', 'unread', 'Mark unread' + linkNote]] : []),
    ['snooze', 'snooze', 'Snooze for 1 hour' + linkNote],
    ...(st !== 'idle' && !t.muted ? [['dismiss', 'eyeOff', 'Hide from the pet until it changes']] : []),
    ...(canMute ? [
      t.muted
        ? ['unmute', 'bell', `Unmute ${t.mutedBy === 'schedule' ? `schedule “${t.scheduleTitle}”` : `project “${t.project || 'this project'}”`}`]
        : ['mute', 'bellOff', t.scheduleKey ? `Mute schedule “${t.scheduleTitle}” (hide from pet)` : `Mute project “${t.project || 'this project'}” (hide from pet)`],
    ] : []),
  ];
  return {
    cls: `task ${st}`,
    ic: `<div class="ic ${['running', 'waiting', 'needs-reply'].includes(st) ? 'pulse' : ''}">${ico(STATE_ICON[st] || 'dot')}</div>`,
    body: `<div class="t">${esc(t.title)}</div>
      <div class="meta">${t.muted ? '<span class="mtag">Muted</span>' : ''}<span>${LABEL[st]}</span>${t.project ? `<span>· ${esc(t.project)}</span>` : ''}<span>· ${ago(t.completedAt || t.updatedAt)}</span>${machine}</div>
      ${t.detail ? `<div class="detail">${esc(t.detail)}</div>` : ''}
      ${stepsHtml(t.steps)}`,
    acts: acts.map(([a, i, title]) => `<button data-act="${a}" title="${esc(title)}" aria-label="${esc(title)}">${ico(i)}</button>`).join(''),
  };
}

function makeTaskNode(key, parts) {
  const n = document.createElement('div');
  n.dataset.key = key;
  n.tabIndex = 0;
  n.innerHTML = `<div class="ic-slot"></div><div class="body"></div><div class="hover-actions"></div>`;
  return n;
}

/** Set only the parts that changed, so the node under the mouse keeps its hover state (no flicker). */
function updateTaskNode(n, parts) {
  if (n.className !== parts.cls) n.className = parts.cls;
  const slot = n.querySelector('.ic-slot');
  if (slot._h !== parts.ic) { slot.innerHTML = parts.ic; slot._h = parts.ic; }
  const body = n.querySelector('.body');
  if (body._h !== parts.body) { body.innerHTML = parts.body; body._h = parts.body; }
  const acts = n.querySelector('.hover-actions');
  if (acts._h !== parts.acts) { acts.innerHTML = parts.acts; acts._h = parts.acts; }
}

/**
 * Keyed list update. items: [{ id, kind: 'head'|'task', html?, parts?, key? }]. Existing nodes are reused
 * and only changed parts are touched; nodes are moved, not recreated, when the order changes.
 */
function patchList(container, items) {
  const existing = new Map();
  for (const n of [...container.children]) if (n._rid) existing.set(n._rid, n);
  let prev = null;
  for (const it of items) {
    let n = existing.get(it.id);
    existing.delete(it.id);
    if (it.kind === 'head') {
      if (!n) { n = document.createElement('div'); n.className = 'group-head'; n._rid = it.id; }
      if (n._h !== it.html) { n.innerHTML = it.html; n._h = it.html; }
    } else {
      if (!n) { n = makeTaskNode(it.key); n._rid = it.id; }
      updateTaskNode(n, it.parts);
    }
    const want = prev ? prev.nextSibling : container.firstChild;
    if (n !== want) container.insertBefore(n, want);
    prev = n;
  }
  for (const n of existing.values()) n.remove();
}

function render() {
  const p = last;
  if (!p || !p.snapshot) return;
  const snap = p.snapshot;
  const c = snap.counts || {};
  const need = (c.waiting || 0) + (c['needs-reply'] || 0);
  const envs = snap.environments || [];
  const multiEnv = envs.length > 1;
  $('#moodLine').textContent = snap.ok
    ? `${p.mood.label}${multiEnv ? ` · ${envs.length} machines` : ''}`
    : (snap.problem ? p.mood.label : "Can't reach T3");
  const badge = $('#navBadge');
  badge.hidden = !need;
  badge.textContent = need;

  const notice = $('#notice');
  const html = setupHtml(snap);
  notice.hidden = !html;
  if (notice._h !== html) { notice.innerHTML = html; notice._h = html; }

  const chips = GROUPS.map(g => {
    const n = g.states.reduce((s, st) => s + (c[st] || 0), 0);
    return n ? `<span class="chip ${g.chip} ${filter === g.name ? 'active' : ''}" data-filter="${g.name}"><span class="d"></span>${g.name}<b>${n}</b></span>` : '';
  }).join('');
  if ($('#chips')._h !== chips) { $('#chips').innerHTML = chips; $('#chips')._h = chips; }
  $('#chips').hidden = !chips;

  const threads = snap.threads || [];
  const active = threads.filter(t => t.state !== 'idle' && !t.muted);
  // A filter whose group just emptied has no chip left to click: clear it instead of showing a blank list.
  if (filter && !active.some(t => (GROUPS.find(g => g.name === filter) || { states: [] }).states.includes(t.state))) filter = null;
  const quiet = threads.filter(t => t.state === 'idle' || t.muted);
  const items = [];
  for (const g of GROUPS) {
    if (filter && filter !== g.name) continue;
    const list = active.filter(t => g.states.includes(t.state));
    if (!list.length) continue;
    items.push({ id: 'g:' + g.name, kind: 'head', html: `${g.name}<span class="n">${list.length}</span>` });
    for (const t of list) items.push({ id: 't:' + t.key, kind: 'task', key: t.key, parts: taskParts(t, multiEnv) });
  }
  patchList($('#taskList'), items);
  $('#empty').hidden = !!active.length || !snap.ok;
  $('#quiet').hidden = !quiet.length;
  $('#quietCount').textContent = quiet.length;
  // Muted cards always show (their bell is the way to unmute); only other quiet threads are capped.
  patchList($('#quietList'), [...quiet.filter(t => t.muted), ...quiet.filter(t => !t.muted).slice(0, 30)].map(t => ({ id: 't:' + t.key, kind: 'task', key: t.key, parts: taskParts(t, multiEnv) })));
  const src = snap.source === 'database' ? "this computer's T3 database" : 'T3';
  $('#foot').textContent = snap.ok ? `Updated ${new Date(snap.at).toLocaleTimeString()} from ${src}.` : '';
  $('#actionsBanner').hidden = !actionsHint;
}

/** What is wrong with the connection, in plain words, with the buttons that fix it. '' when all is well. */
function setupHtml(snap) {
  const envs = snap.environments || [];
  const down = envs.filter(e => !e.isLocal && (e.status === 'error' || (e.status && e.status !== 'reachable')));
  const pr = snap.problem;
  let text = '';
  if (pr) text = pr.code === 'not-running' ? (snap.ok ? `${pr.text} Showing this computer's threads only.` : `${pr.text} ${snap.error || ''}`.trim()) : pr.text;
  else if (!snap.ok) text = snap.error || "T3 Pet can't read T3.";
  else if (snap.notice) text = snap.notice;
  const lines = down.map(e => `Can't reach ${esc(e.label)}${e.error ? `: ${esc(e.error)}` : ''}. Check that it is on and that T3 Code runs there.`);
  if (!text && !lines.length) return '';
  const btns = [];
  if (pr && pr.code === 'not-installed') btns.push('<button class="btn primary small" data-setup="getT3">Get T3 Code</button>');
  else if (pr || down.length || !snap.ok) btns.push('<button class="btn primary small" data-setup="openT3">Open T3 Code</button>');
  if (pr || down.length || !snap.ok) btns.push('<button class="btn ghost small" data-setup="retry">Check again</button>');
  return `${text ? `<div>${esc(text)}</div>` : ''}${lines.map(l => `<div>${l}</div>`).join('')}${btns.length ? `<div class="row-end">${btns.join('')}</div>` : ''}`;
}
async function setupAction(btn) {
  const what = btn.dataset.setup;
  if (what === 'openT3') return window.pet.focusT3();
  if (what === 'getT3') return window.pet.getT3();
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const p = await window.pet.refresh();
    if (p && p.snapshot) { last = p; render(); if (!document.querySelector('[data-view="settings"]').hidden) renderConnection(); }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check again';
  }
}
document.addEventListener('click', e => { const b = e.target.closest('[data-setup]'); if (b) setupAction(b); });

window.pet.onTasks(p => { last = p; if (panelVisible) render(); });
window.pet.tasks().then(p => { if (p && p.snapshot) { last = p; if (panelVisible) render(); } });
if (panelVisible) startRenderTimer();
document.addEventListener('visibilitychange', () => setPanelVisible(!document.hidden));
if (window.pet.onPanelVisibility) window.pet.onPanelVisibility(v => setPanelVisible(v && v.visible));

$('#chips').addEventListener('click', e => {
  const chip = e.target.closest('[data-filter]');
  if (!chip) return;
  filter = filter === chip.dataset.filter ? null : chip.dataset.filter;
  render();
});

// In-panel messages. Never use alert(): a native dialog takes focus and the popover hides itself.
let toastTimer = null;
function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  const el = document.getElementById('toast');
  if (el) el.classList.remove('show', 'interactive');
}
function say(text, kind = 'info', opts = {}) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.querySelector('.shell').appendChild(el);
  }
  const actions = Array.isArray(opts && opts.actions) ? opts.actions : [];
  el.textContent = '';
  const msgEl = document.createElement('div');
  msgEl.textContent = text;
  el.appendChild(msgEl);
  if (actions.length) {
    const bar = document.createElement('div');
    bar.className = 'toast-actions';
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-btn';
      btn.textContent = a.label;
      btn.addEventListener('click', e => {
        e.stopPropagation();
        hideToast();
        if (typeof a.onClick === 'function') a.onClick();
      });
      bar.appendChild(btn);
    }
    el.appendChild(bar);
  }
  el.className = `toast ${kind}${actions.length ? ' interactive' : ''} show`;
  clearTimeout(toastTimer);
  const ms = Number.isFinite(opts && opts.durationMs)
    ? opts.durationMs
    : (actions.length ? 11000 : (kind === 'error' ? 7500 : 2500));
  toastTimer = setTimeout(hideToast, ms);
}
window.say = say;

// ---------- app updates ----------
let updateState = null;
let manualUpdateCheck = false;
function renderUpdate(state) {
  if (!state || typeof state !== 'object') return;
  updateState = state;
  if (manualUpdateCheck && !['checking', 'idle'].includes(state.status)) {
    manualUpdateCheck = false;
    if (state.status === 'up-to-date') say(`T3 Pet is up to date${state.currentVersion ? ` (v${state.currentVersion})` : ''}.`, 'ok');
    else if ((state.status === 'error' || state.status === 'check-error') && state.error) say(state.error, 'error');
  }
  const status = state.status || 'idle';
  const version = state.latestVersion ? `v${state.latestVersion}` : '';
  const current = state.currentVersion ? `v${state.currentVersion}` : '';
  const busy = ['checking', 'downloading', 'installing'].includes(status);
  const showBanner = !!state.available && status !== 'checking';
  const banner = $('#updateBanner');
  banner.dataset.visible = String(showBanner);
  banner.hidden = !showBanner || !document.querySelector('[data-view="settings"]').hidden;
  banner.dataset.state = status;

  let title = '';
  let message = '';
  if (status === 'available' || status === 'check-error') {
    title = `T3 Pet ${version} is available`;
    message = state.canInstall
      ? (state.platform === 'darwin' ? 'Open the disk image, then quit T3 Pet and replace it in Applications.' : 'Download and open the installer to update T3 Pet.')
      : 'A newer release is available. Open the release page to get the installer.';
  } else if (status === 'ready') {
    title = `T3 Pet ${version} is ready`;
    message = state.error || 'Restart T3 Pet to install the update.';
  } else if (status === 'installing') {
    title = 'Restarting T3 Pet…';
    message = 'Installing the downloaded update.';
  } else if (status === 'downloading') {
    title = `Downloading T3 Pet${version ? ` ${version}` : ' update'}…`;
    message = Number.isFinite(state.progress) ? `${state.progress}% complete` : 'Downloading the update…';
  } else if (status === 'opened') {
    title = `T3 Pet ${version} installer opened`;
    message = state.message || 'Follow the installer steps to update T3 Pet.';
  } else if (status === 'opened-release') {
    title = `T3 Pet ${version} release opened`;
    message = 'Download the installer from the release page.';
  } else if (status === 'error' && state.available) {
    title = version ? `Update to ${version} did not finish` : 'Update did not finish';
    message = state.error || 'Try the update again.';
  }
  $('#updateTitle').textContent = title;
  $('#updateMessage').textContent = message;

  const actionVisible = showBanner && !!state.available;
  let actionLabel = 'Update';
  if (status === 'ready') actionLabel = 'Restart to update';
  else if (status === 'installing') actionLabel = 'Restarting…';
  else if (status === 'downloading') actionLabel = Number.isFinite(state.progress) ? `Downloading ${state.progress}%` : 'Downloading…';
  else if (status === 'opened' && state.canInstall) actionLabel = 'Open installer';
  else if (status === 'opened-release') actionLabel = 'View release';
  else if (status === 'error' && state.canInstall) actionLabel = 'Try again';
  else if (!state.canInstall) actionLabel = 'View release';
  for (const button of [$('#updateAction'), $('#updateSettingsAction')]) {
    button.hidden = !actionVisible;
    button.textContent = actionLabel;
    button.disabled = busy;
  }

  const checkButton = $('#checkUpdates');
  checkButton.disabled = busy;
  checkButton.textContent = status === 'checking' ? 'Checking…' : (status === 'check-error' ? 'Try again' : 'Check for updates');
  const settings = $('#updateSettingsStatus');
  if (status === 'checking') settings.textContent = `Checking for a newer version of T3 Pet${current ? ` (you have ${current})` : ''}…`;
  else if (status === 'available') settings.textContent = `${version} is available${current ? ` (you have ${current})` : ''}.`;
  else if (status === 'ready') settings.textContent = state.error || `${version} is ready to install. Restart T3 Pet to finish.`;
  else if (status === 'installing') settings.textContent = 'Restarting T3 Pet to install the update…';
  else if (status === 'downloading') settings.textContent = `Downloading ${version || 'the update'}${Number.isFinite(state.progress) ? ` · ${state.progress}%` : ''}…`;
  else if (status === 'opened') settings.textContent = state.message || `The ${version} installer is open.`;
  else if (status === 'opened-release') settings.textContent = `The ${version} release page is open.`;
  else if (status === 'check-error') settings.textContent = `Could not check for updates. ${state.error || 'Try again.'}`;
  else if (status === 'error') settings.textContent = state.error || 'Could not open the update. Try again.';
  else if (status === 'up-to-date') settings.textContent = `T3 Pet is up to date${current ? ` (${current})` : ''}.`;
  else settings.textContent = `T3 Pet${current ? ` ${current}` : ''}. Checks for new releases automatically.`;
}

async function checkForUpdates() {
  const button = $('#checkUpdates');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    manualUpdateCheck = true;
    const state = await window.pet.checkUpdates();
    renderUpdate(state);
  } catch (error) {
    manualUpdateCheck = false;
    say(error && error.message ? error.message : 'Could not check for updates.', 'error');
  } finally {
    renderUpdate(updateState);
  }
}

async function openUpdate() {
  if (!updateState || !updateState.available) return;
  try {
    const state = await (updateState.automatic && updateState.status === 'error' ? window.pet.checkUpdates() : window.pet.openUpdate());
    renderUpdate(state);
    if (state && state.status === 'opened') say('Installer opened. Follow its prompts to update T3 Pet.', 'ok');
    else if (state && state.status === 'opened-release') say('T3 Pet release page opened.', 'ok');
    else if (state && state.error) say(state.error || 'Could not open the update.', 'error');
  } catch (error) {
    say(error && error.message ? error.message : 'Could not open the update.', 'error');
  }
}

$('#checkUpdates').addEventListener('click', checkForUpdates);
$('#updateAction').addEventListener('click', openUpdate);
$('#updateSettingsAction').addEventListener('click', openUpdate);
$('#viewUpdateRelease').addEventListener('click', () => window.pet.openUpdateRelease().catch(error => say(error.message, 'error')));
window.pet.onUpdateState(renderUpdate);
window.pet.updateState().then(renderUpdate).catch(() => {});

const DONE_TEXT = { settle: 'Settled', mark_unread: 'Marked unread', snooze: 'Snoozed for 1 hour', dismiss: 'Hidden until it changes' };
// ---------- muting (Settings > Muted projects and schedules, and the bell button on a task) ----------
function isMuted(kind, key) {
  return !!(S && S.muted && (S.muted[kind] || []).includes(key));
}
async function setMuted(kind, key, on) {
  S = await window.pet.setMuted(kind, key, on); // applied in the main process, one change at a time
  $('#saved').textContent = 'Saved ' + new Date().toLocaleTimeString();
  renderMuted(true);
}
async function muteAction(key, act) {
  const t = last && last.snapshot && (last.snapshot.threads || []).find(x => x.key === key);
  if (!t || (!t.scheduleKey && !t.projectKey)) return;
  if (act === 'mute') {
    if (t.scheduleKey) await setMuted('schedules', t.scheduleKey, true);
    else if (t.projectKey) await setMuted('projects', t.projectKey, true);
    else return;
    say(`Muted ${t.scheduleKey ? `“${t.scheduleTitle}”` : `“${t.project || 'this project'}”`}. It stays under Recent quiet threads; unmute it there or in Settings.`, 'ok');
  } else {
    if (t.mutedBy === 'schedule' && t.scheduleKey) await setMuted('schedules', t.scheduleKey, false);
    else if (t.projectKey) await setMuted('projects', t.projectKey, false);
    else if (t.scheduleKey) await setMuted('schedules', t.scheduleKey, false);
    else return;
    say('Unmuted', 'ok');
  }
}
function every(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '';
  const m = Math.round(num / 60000);
  if (m < 60) return `every ${m} min`;
  if (m % 1440 === 0) return m === 1440 ? 'every day' : `every ${m / 1440} days`;
  return m % 60 ? `every ${(m / 60).toFixed(1)} h` : `every ${m / 60} h`;
}
function renderMuted(force) {
  const box = $('#mutedList');
  const snap = last && last.snapshot;
  const row = (kind, key, title, sub) => `<label class="switch mrow"><input type="checkbox" data-mute="${kind}" data-key="${esc(key)}" ${isMuted(kind, key) ? 'checked' : ''}><i></i><span title="${esc(title + (sub ? ' · ' + sub : ''))}"><span class="mt">${esc(title)}</span><span class="ms">${esc(sub)}</span></span></label>`;
  const scheds = (snap && snap.schedules) || [];
  const projects = (snap && snap.projects) || [];
  const html = !snap ? '<p class="muted small">Connecting to T3…</p>'
    : `<div class="mhead">Schedules</div>${scheds.length ? scheds.map(x => row('schedules', x.key, x.title, [every(x.everyMs), x.enabled ? '' : 'paused', x.project, x.envLabel].filter(Boolean).join(' · '))).join('') : `<p class="muted small">${snap.source === 'database' ? 'Schedules show when T3 Code runs.' : 'No scheduled tasks in T3.'}</p>`}
      <div class="mhead">Projects</div>${projects.length ? projects.map(x => row('projects', x.key, x.name, x.envLabel)).join('') : '<p class="muted small">No recent projects.</p>'}`;
  if (!force && box._h === html) return;
  box.innerHTML = html;
  box._h = html;
}
$('#mutedList').addEventListener('change', e => {
  const cb = e.target.closest('[data-mute]');
  if (cb) setMuted(cb.dataset.mute, cb.dataset.key, cb.checked);
});

async function doAction(key, act, cardEl) {
  if (act === 'open') return window.pet.openThread(key);
  if (act === 'mute' || act === 'unmute') return muteAction(key, act);
  if (cardEl) cardEl.style.opacity = '.55';
  const r = await window.pet.threadAction(key, act);
  if (cardEl) cardEl.style.opacity = '';
  if (!r.ok && r.needsActions) {
    actionsHint = true;
    render();
    return;
  }
  if (!r.ok && r.linkAccessLimited) {
    return say(r.error, 'error', {
      durationMs: 11000,
      actions: [
        { label: 'Open in T3', onClick: () => window.pet.openThread(key) },
        ...(act !== 'dismiss' ? [{ label: 'Hide here', onClick: () => doAction(key, 'dismiss', cardEl) }] : []),
        { label: 'Dismiss' },
      ],
    });
  }
  if (!r.ok) return say(r.error, 'error');
  say(DONE_TEXT[act] || 'Done', 'ok');
}

for (const list of ['#taskList', '#quietList']) {
  $(list).addEventListener('click', e => {
    const card = e.target.closest('[data-key]');
    if (!card) return;
    const btn = e.target.closest('[data-act]');
    if (btn) { e.stopPropagation(); doAction(card.dataset.key, btn.dataset.act, card); return; }
    window.pet.openThread(card.dataset.key);
  });
  $(list).addEventListener('keydown', e => {
    const card = e.target.closest('[data-key]');
    if (card && (e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); window.pet.openThread(card.dataset.key); }
  });
}
$('#bannerLater').addEventListener('click', () => { actionsHint = false; render(); });
$('#bannerEnable').addEventListener('click', async () => {
  $('#bannerEnable').disabled = true;
  $('#bannerEnable').textContent = 'Turning on…';
  const r = await window.pet.enableActions();
  $('#bannerEnable').disabled = false;
  $('#bannerEnable').textContent = 'Turn on';
  if (!r.ok) {
    if (!r.cancelled) say(r.error, 'error');
    return;
  }
  actionsHint = false;
  render();
});

// ---------- pets ----------
let lastPetsData = null;
let petsLoadGen = 0;
function initPetCardSprites(d) {
  for (const s of petSprites) s.stop();
  petSprites = [];
  if (!atlas || !d || !Array.isArray(d.pets)) return;
  const grid = $('#petGrid');
  if (!grid) return;
  const byId = new Map(d.pets.map(p => [p.id, p]));
  grid.querySelectorAll('.pet-card[data-id]').forEach(card => {
    const pet = byId.get(card.dataset.id);
    const spr = card.querySelector('.spr');
    if (!pet || !spr) return;
    const s = new MiniSprite(spr, { url: pet.url, atlas, scale: 0.4 });
    petSprites.push(s);
    card._sprite = s;
  });
}
async function loadPets(data) {
  const gen = ++petsLoadGen;
  const d = data || await window.pet.pets();
  if (gen !== petsLoadGen || !d || !Array.isArray(d.pets)) return;
  lastPetsData = d;
  for (const s of petSprites) s.stop();
  petSprites = [];
  const grid = $('#petGrid');
  grid.innerHTML = d.pets.map(p => `
    <div class="pet-card ${p.id === d.current ? 'current' : ''}" data-id="${esc(p.id)}" title="${esc(p.description)}">
      ${p.id === d.current ? '<span class="tag">Active</span>' : ''}
      <div class="stage"><div class="spr"></div></div>
      <div class="name">${esc(p.displayName)}</div>
    </div>`).join('') + `<div class="pet-card new" id="newPet">${ico('plus')}<div class="name">New pet</div></div>`;
  grid.querySelectorAll('.pet-card[data-id]').forEach(card => {
    card.addEventListener('mouseenter', () => {
      if (panelVisible && card._sprite) card._sprite.play('waving', { speed: 1.1, rest: 600 });
    });
    card.addEventListener('mouseleave', () => {
      if (card._sprite) { card._sprite.stop(); card._sprite.frame(0, 'idle'); }
    });
    card.addEventListener('click', () => { window.pet.setPet(card.dataset.id); });
  });
  if (atlas) initPetCardSprites(d);
  $('#newPet').addEventListener('click', () => showTab('build'));
}
window.pet.onPets(loadPets);
$('#openPets').addEventListener('click', () => window.pet.openPetsFolder());

// ---------- build ----------
let reference = null;
let style = 'auto';
$('#styleSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]');
  if (!b) return;
  style = b.dataset.v;
  for (const x of $('#styleSeg').children) x.classList.toggle('on', x === b);
});
$('#pickRef').addEventListener('click', async () => {
  const p = await window.pet.pickReference();
  if (p) { reference = p; $('#refName').textContent = p.split(/[\\/]/).pop(); $('#clearRef').hidden = false; }
});
$('#clearRef').addEventListener('click', () => { reference = null; $('#refName').textContent = 'Reference image'; $('#clearRef').hidden = true; });
$('#buildForm').addEventListener('submit', async e => {
  e.preventDefault();
  const req = Object.fromEntries(new FormData(e.target).entries());
  req.reference = reference;
  req.style = style;
  if (!req.notes && !req.description && !reference) return say('Describe the pet or choose a reference image.', 'error');
  renderBuilder(await window.pet.build(req));
});
$('#cancelBtn').addEventListener('click', async () => renderBuilder(await window.pet.cancelBuild()));

let builderRenderGen = 0;
async function renderBuilder(st) {
  if (!st) return;
  const gen = ++builderRenderGen;
  const started = st.active || st.result || (st.log && st.log.length);
  $('#buildStatus').hidden = !started;
  $('#buildBtn').disabled = !!st.active;
  $('#cancelBtn').hidden = !st.active;
  $('#bStep').textContent = st.step || '';
  $('#bSpin').classList.toggle('stop', !st.active);
  $('#bProv').textContent = st.provider ? `Engine: ${st.provider}` : '';
  const pct = st.result && st.result.ok ? 100 : st.jobsTotal ? Math.round(((st.jobsDone || 0) / st.jobsTotal) * 100) : (st.active ? 6 : 0);
  $('#bBar').style.width = pct + '%';
  const log = $('#bLog');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = (st.log || []).join('\n');
  if (atBottom) log.scrollTop = log.scrollHeight;
  const r = st.result;
  if (r && r.ok) {
    const url = r.contactSheet ? await window.pet.fileUrl(r.contactSheet) : null;
    if (gen !== builderRenderGen) return;
    const box = $('#bResult');
    box.innerHTML = `<p><strong>${esc(r.petId)}</strong> hatched with ${esc(r.provider)}. <button class="btn ghost small" id="usePet">Use it now</button></p>`;
    if (url) {
      const img = document.createElement('img');
      img.alt = 'Every pose of the new pet';
      img.src = url;
      box.appendChild(img);
    }
    $('#usePet').addEventListener('click', () => window.pet.setPet(r.petId));
  } else if (r && !r.ok) {
    $('#bResult').innerHTML = `<p style="color:var(--fail)">${esc(r.error)}</p>`;
  } else {
    $('#bResult').innerHTML = '';
  }
}
window.pet.onBuilder(renderBuilder);
window.pet.builderStatus().then(renderBuilder);

// ---------- settings ----------
const TEXT = ['falModel', 'veniceEditModel', 'veniceModel', 'codexModel'];
const NUM = ['pollMs', 'remotePollMs', 'lookbackHours'];
let S = null;
window.pet.settings().then(v => { if (!S) S = v; }); // the bell button on tasks reads the mute list
async function loadSettings() {
  S = await window.pet.settings();
  for (const k of TEXT) $('#' + k).value = S[k] || '';
  $('#pythonCmd').value = S.pythonCmd || '';
  $('#t3App').value = S.t3App || '';
  for (const k of NUM) $('#' + k).value = S[k];
  $('#dataSource').value = S.dataSource || 'auto';
  $('#scale').value = S.scale;
  $('#autoFallback').checked = !!S.autoFallback;
  $('#openAtLogin').checked = !!S.openAtLogin;
  $('#normalizeSize').checked = S.normalizeSize !== false;
  for (const b of $('#motionSeg').children) b.classList.toggle('on', b.dataset.v === (S.motion || 'calm'));
  for (const k of ['fal', 'venice']) {
    const el = $('#' + k + 'State');
    el.textContent = S.keysSet[k] ? 'saved' : 'not set';
    el.className = 'keystate' + (S.keysSet[k] ? ' set' : '');
  }
  const row = $('#actionsRow');
  row.innerHTML = S.actions.enabled
    ? `<span class="muted small" style="margin-right:auto;align-self:center">${S.actions.expiresAt ? `On until ${esc(new Date(S.actions.expiresAt).toLocaleDateString())}` : 'On'}</span><button class="btn ghost small" id="actOff">Turn off</button>`
    : `<button class="btn primary small" id="actOn">${ico('shield')}Turn on</button>`;
  if ($('#actOn')) $('#actOn').addEventListener('click', async () => {
    $('#actOn').disabled = true;
    const r = await window.pet.enableActions();
    if (!r.ok && !r.cancelled) say(r.error, 'error');
    loadSettings();
  });
  if ($('#actOff')) $('#actOff').addEventListener('click', async () => {
    const r = await window.pet.disableActions();
    await loadSettings();
    if (r && r.revocationWarning) say(r.revocationWarning, 'error');
  });
  renderConnection();
  renderMuted(true);
}
function formatAccessTag(access) {
  if (!access) return '';
  if (access === 'full-access') return 'full access';
  return `${access} access`;
}
function renderConnection() {
  const snap = last && last.snapshot;
  const envs = (snap && snap.environments) || [];
  const limitedLinks = envs.filter(e => !e.isLocal && e.status === 'reachable' && e.access && e.access !== 'full-access');
  const rows = !snap ? '<div>Connecting to T3…</div>'
    : envs.map(e => {
      const off = e.status !== 'reachable';
      const why = off ? ` <span class="why">${esc(e.error || e.status || 'not reachable')}</span>` : '';
      const accessTag = !e.isLocal && e.access
        ? `<span class="access-tag${!off && e.access !== 'full-access' ? ' limited' : ''}">${esc(formatAccessTag(e.access))}</span>`
        : '';
      return `<div class="connrow"><span class="d ${off ? 'off' : ''}"></span><span>${esc(e.isLocal ? `${e.label} (this computer)` : `${e.label} (linked)`)}${accessTag}${why}</span></div>`;
    }).join('');
  const limitedHint = limitedLinks.length
    ? `<div class="conn-hint">To settle or organize full-access threads on ${esc(limitedLinks.map(e => e.label).join(', '))}, re-link with <b>Full access</b> in T3 Code → Settings → Connections.</div>`
    : '';
  const how = !snap ? '' : snap.source === 'database'
    ? (snap.problem ? esc(snap.problem.text) : !snap.ok ? esc(snap.error || "T3 Pet can't read T3.") : "Reading this computer's T3 database (linked machines are not visible in this mode).")
    : 'Reading T3 through its tools with a read-only sign-in named “T3 Pet (read-only)”.';
  const getOrOpen = snap && snap.problem && snap.problem.code === 'not-installed'
    ? '<button class="btn primary small" data-setup="getT3">Get T3 Code</button>'
    : '<button class="btn ghost small" data-setup="openT3">Open T3 Code</button>';
  const conn = $('#connInfo');
  const html = `${rows}${limitedHint}<div class="small" style="margin-top:6px">${how}</div>
    <div class="row-end" style="justify-content:flex-start">${getOrOpen}<button class="btn ghost small" data-setup="retry">Check again</button></div>
    <details class="howto"><summary>Add another machine</summary><ol>
      <li>On each machine, open T3 Code → Settings → Labs and turn on <b>Linked environments</b>.</li>
      <li>On this computer, open T3 Code → Settings → Connections and link the other machine (choose <b>Full access</b> if you want T3 Pet to settle or organize full-access threads there).</li>
      <li>That's all. T3 Pet shows the new machine here within about a minute, or at once when you click Check again. It needs no set-up of its own.</li>
    </ol></details>`;
  if (conn._h === html) return; // unchanged: keep the open "Add another machine" box and button states
  const open = !!(conn.querySelector('.howto') || {}).open;
  conn.innerHTML = html;
  conn._h = html;
  if (open) conn.querySelector('.howto').open = true;
}
window.pet.onTasks(() => { if (panelVisible && !document.querySelector('[data-view="settings"]').hidden) { renderConnection(); renderMuted(); } });
async function save(patch) {
  S = await window.pet.setSettings(patch);
  $('#saved').textContent = 'Saved ' + new Date().toLocaleTimeString();
  return S;
}
for (const k of TEXT) $('#' + k).addEventListener('change', async e => {
  await save({ [k]: e.target.value.trim() });
  if (S && k in S) e.target.value = S[k] || '';
});
for (const k of NUM) $('#' + k).addEventListener('change', async e => {
  await save({ [k]: Number(e.target.value) });
  if (S && k in S) e.target.value = S[k];
});
function applyPickedSetting(id, next) {
  if (!next) return;
  const changed = !S || S[id] !== next[id];
  S = next;
  $('#' + id).value = S[id] || '';
  if (changed) $('#saved').textContent = 'Saved ' + new Date().toLocaleTimeString();
}
$('#pickPython').addEventListener('click', async () => applyPickedSetting('pythonCmd', await window.pet.pickPython()));
$('#resetPython').addEventListener('click', async () => applyPickedSetting('pythonCmd', await window.pet.resetPython()));
$('#pickT3App').addEventListener('click', async () => applyPickedSetting('t3App', await window.pet.pickT3App()));
$('#resetT3App').addEventListener('click', async () => applyPickedSetting('t3App', await window.pet.resetT3App()));
$('#dataSource').addEventListener('change', async e => {
  await save({ dataSource: e.target.value });
  if (S) e.target.value = S.dataSource || 'auto';
});
let scaleSaveTimer = null;
let pendingScale = null;
function flushScaleSave() {
  if (scaleSaveTimer) { clearTimeout(scaleSaveTimer); scaleSaveTimer = null; }
  if (pendingScale === null) return;
  const v = pendingScale;
  pendingScale = null;
  save({ scale: v }).then(() => { if (S && 'scale' in S && pendingScale === null) $('#scale').value = S.scale; });
}
$('#scale').addEventListener('input', e => {
  pendingScale = Number(e.target.value);
  clearTimeout(scaleSaveTimer);
  scaleSaveTimer = setTimeout(flushScaleSave, 120);
});
$('#scale').addEventListener('change', e => {
  pendingScale = Number(e.target.value);
  flushScaleSave();
});
$('#showPet').addEventListener('change', async e => applyPetVisibility(await window.pet.setPetVisible(e.target.checked, 'settings switch')));
$('#resetPet').addEventListener('click', async () => { applyPetVisibility(await window.pet.resetPet()); say('The pet is back in the bottom-right corner.', 'ok'); });
for (const id of ['autoFallback', 'openAtLogin', 'normalizeSize']) $('#' + id).addEventListener('change', async e => {
  await save({ [id]: e.target.checked });
  if (id === 'openAtLogin' && S) $('#openAtLogin').checked = !!S.openAtLogin;
});
$('#motionSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]');
  if (!b) return;
  for (const x of $('#motionSeg').children) x.classList.toggle('on', x === b);
  save({ motion: b.dataset.v });
});
for (const b of document.querySelectorAll('[data-savekey]')) {
  b.addEventListener('click', async () => {
    const name = b.dataset.savekey;
    const input = $('#' + name + 'Key');
    if (!input.value.trim()) return;
    try { await window.pet.setKey(name, input.value); input.value = ''; await loadSettings(); $('#saved').textContent = `${name.toUpperCase()} key saved (encrypted).`; }
    catch (err) { say(err.message, 'error'); }
  });
}
for (const b of document.querySelectorAll('[data-clearkey]')) {
  b.addEventListener('click', async () => { await window.pet.setKey(b.dataset.clearkey, ''); loadSettings(); });
}
