// Pure state, view-model, and placement logic for the pet window, thread bubbles, and dock:
// - Always-on compact bubble for active/blocked threads (waiting, needs-reply, failed, running, stale)
//   capped at 5 rows with clear truncation and done-count hint.
// - Expanded hover bubble revealing full details, quick actions, and finished/stopped threads.
// - Horizontal layout that keeps the pet centered under the thread bubbles by default and only
//   shifts the pet to the left or right of the bubbles when clamped against a screen edge.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BubbleModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const PINNED_STATES = new Set(['waiting', 'needs-reply', 'failed', 'limited', 'running', 'stale']);
  const DONE_STATES = new Set(['done', 'stopped']);
  const VALID_STATES = new Set(['waiting', 'needs-reply', 'failed', 'limited', 'running', 'stale', 'done', 'stopped', 'idle']);
  const STATE_RANK = { waiting: 0, 'needs-reply': 1, failed: 2, limited: 3, running: 4, stale: 5, done: 6, stopped: 7, idle: 8 };

  const MAX_PINNED_ROWS = 5;
  const MAX_HOVER_PINNED = 6;
  const MAX_HOVER_DONE = 5;

  const SHORT_TAG = {
    waiting: 'Approval',
    'needs-reply': 'Reply',
    failed: 'Failed',
    limited: 'Limited',
    running: 'Working',
    stale: 'Stalled',
    done: 'Done',
    stopped: 'Stopped',
    idle: 'Quiet',
  };

  function safeState(state) {
    return typeof state === 'string' && VALID_STATES.has(state) ? state : 'idle';
  }

  function partitionThreads(snapshot) {
    if (!snapshot || !snapshot.ok || !Array.isArray(snapshot.threads)) {
      return { pinned: [], done: [] };
    }
    const pinned = [];
    const done = [];
    for (const t of snapshot.threads) {
      if (!t || t.muted) continue;
      const st = safeState(t.state);
      if (PINNED_STATES.has(st)) pinned.push(t);
      else if (DONE_STATES.has(st)) done.push(t);
    }
    // Preserve snapshot order within each rank while guaranteeing urgent states stay above running.
    pinned.sort((a, b) => (STATE_RANK[safeState(a.state)] - STATE_RANK[safeState(b.state)]));
    done.sort((a, b) => (STATE_RANK[safeState(a.state)] - STATE_RANK[safeState(b.state)]));
    return { pinned, done };
  }

  function buildHeaderLabel(pinned, done, mood) {
    let need = 0;
    let fail = 0;
    let limited = 0;
    let working = 0;
    for (const t of pinned) {
      const st = safeState(t.state);
      if (st === 'waiting' || st === 'needs-reply') need++;
      else if (st === 'failed') fail++;
      else if (st === 'limited') limited++;
      else if (st === 'running' || st === 'stale') working++;
    }
    const parts = [];
    if (need) parts.push(`${need} need${need === 1 ? 's' : ''} you`);
    if (fail) parts.push(`${fail} failed`);
    if (limited) parts.push(`${limited} limited`);
    if (working) parts.push(`${working} working`);
    if (parts.length) return parts.join(' · ');
    if (done.length) return `${done.length} finished`;
    return (mood && mood.label) || 'All caught up';
  }

  function buildPinnedFooter(hiddenPinned, doneCount) {
    const bits = [];
    if (hiddenPinned > 0) bits.push(`+${hiddenPinned} more active`);
    if (doneCount > 0) bits.push(`${doneCount} done`);
    if (!bits.length) return '';
    return `${bits.join(' · ')} · hover for all`;
  }

  /**
   * Decide what the bubble should display given current snapshot, hover state, and optional transient toast.
   * Returns {
   *   visible: boolean,
   *   mode: 'hidden' | 'loading' | 'problem' | 'toast' | 'pinned' | 'hover',
   *   header: string,
   *   moodAnim: string,
   *   pinnedRows: array,
   *   hiddenPinned: number,
   *   doneRows: array,
   *   hiddenDone: number,
   *   footer: string,
   *   toastEvent?: object,
   *   extraToastCount?: number,
   * }
   */
  function computeBubbleView({ snapshot, mood, hovering = false, toast = null, showProblem = false }) {
    const anim = (mood && mood.anim) || 'idle';

    if (!snapshot) {
      return {
        visible: !!hovering,
        mode: hovering ? 'loading' : 'hidden',
        header: 'Looking for T3…',
        moodAnim: 'idle',
        pinnedRows: [],
        hiddenPinned: 0,
        doneRows: [],
        hiddenDone: 0,
        footer: '',
      };
    }

    if (!snapshot.ok) {
      const visible = !!(hovering || showProblem);
      return {
        visible,
        mode: visible ? 'problem' : 'hidden',
        header: (snapshot.problem && mood && mood.label) || "I can't read T3",
        moodAnim: anim,
        pinnedRows: [],
        hiddenPinned: 0,
        doneRows: [],
        hiddenDone: 0,
        footer: 'Click me to fix it',
      };
    }

    const { pinned, done } = partitionThreads(snapshot);
    const header = buildHeaderLabel(pinned, done, mood);

    // Hover always wins and reveals both live/blocked threads AND finished/stopped threads.
    if (hovering) {
      const pinnedRows = pinned.slice(0, MAX_HOVER_PINNED);
      const hiddenPinned = Math.max(0, pinned.length - pinnedRows.length);
      const doneRows = done.slice(0, MAX_HOVER_DONE);
      const hiddenDone = Math.max(0, done.length - doneRows.length);
      return {
        visible: true,
        mode: 'hover',
        header,
        moodAnim: anim,
        pinnedRows,
        hiddenPinned,
        doneRows,
        hiddenDone,
        footer: (hiddenPinned > 0 || hiddenDone > 0)
          ? `+${hiddenPinned + hiddenDone} more · click for all tasks`
          : '',
      };
    }

    // Not hovering: if there are active/blocked threads, keep the compact bubble always visible!
    // If a transient "done" toast just fired while active threads exist, surface it briefly at the top
    // without hiding the always-on live list.
    if (pinned.length > 0) {
      const pinnedRows = pinned.slice(0, MAX_PINNED_ROWS);
      const hiddenPinned = Math.max(0, pinned.length - pinnedRows.length);
      const doneToast = toast && toast.event && toast.event.kind === 'done' ? toast.event : null;
      return {
        visible: true,
        mode: 'pinned',
        header,
        moodAnim: anim,
        pinnedRows,
        hiddenPinned,
        doneRows: [],
        hiddenDone: 0,
        footer: buildPinnedFooter(hiddenPinned, done.length),
        toastEvent: doneToast,
      };
    }

    // No live/blocked threads: only show if a transient event toast (e.g. a task just finished) is active.
    if (toast && toast.event) {
      return {
        visible: true,
        mode: 'toast',
        header: toast.heading || 'Update',
        moodAnim: anim,
        pinnedRows: [],
        hiddenPinned: 0,
        doneRows: [],
        hiddenDone: 0,
        footer: toast.extraCount > 0 ? `+${toast.extraCount} more update(s)` : '',
        toastEvent: toast.event,
        extraToastCount: toast.extraCount || 0,
      };
    }

    return {
      visible: false,
      mode: 'hidden',
      header,
      moodAnim: anim,
      pinnedRows: [],
      hiddenPinned: 0,
      doneRows: [],
      hiddenDone: 0,
      footer: '',
    };
  }

  /**
   * Place the pet window horizontally centered on the pet by default, clamping to the display's
   * workArea so the pet only shifts to the left or right of the window near a screen edge.
   */
  function computePetWindowLayout({ pet, sprite, workArea, maxWinW = 356, maxWinH = 608, dockReserve = 64 }) {
    const winW = Math.min(maxWinW, workArea.width);
    const winH = Math.min(maxWinH, workArea.height);
    const rawWx = pet.x + sprite.w / 2 - winW / 2;
    const rawWy = pet.y - (winH - dockReserve - sprite.h);
    const wx = Math.min(Math.max(rawWx, workArea.x), workArea.x + workArea.width - winW);
    const wy = Math.min(Math.max(rawWy, workArea.y), workArea.y + workArea.height - winH);
    const winX = Math.round(wx);
    const winY = Math.round(wy);
    return {
      pet,
      win: { x: winX, y: winY, width: winW, height: winH },
      sprite: { x: Math.round(pet.x - winX), y: Math.round(pet.y - winY), w: sprite.w, h: sprite.h },
    };
  }

  /**
   * Horizontally center the thread bubble stack over the pet sprite (`cx`), clamping inside the
   * window only when the pet is pushed near the left or right edge of the screen.
   */
  function computeBubbleHorizontal({ cx, bubbleW, winW, margin = 2, tailInset = 32 }) {
    const maxLeft = Math.max(margin, winW - bubbleW - margin);
    const left = Math.round(Math.min(Math.max(cx - bubbleW / 2, margin), maxLeft));
    const inset = Math.min(tailInset, bubbleW / 2);
    const tail = Math.round(Math.min(Math.max(cx - left, inset), bubbleW - inset));
    return { left, tail };
  }

  /**
   * Horizontally center the dock pill / voice strip / composer under the pet sprite (`cx`),
   * clamping to the window edge margin near screen edges.
   */
  function computeDockHorizontal({ cx, dockW, winW, margin = 20 }) {
    const maxLeft = Math.max(margin, winW - dockW - margin);
    return Math.round(Math.min(Math.max(cx - dockW / 2, margin), maxLeft));
  }

  return {
    PINNED_STATES,
    DONE_STATES,
    VALID_STATES,
    SHORT_TAG,
    MAX_PINNED_ROWS,
    MAX_HOVER_PINNED,
    MAX_HOVER_DONE,
    safeState,
    partitionThreads,
    buildHeaderLabel,
    buildPinnedFooter,
    computeBubbleView,
    computePetWindowLayout,
    computeBubbleHorizontal,
    computeDockHorizontal,
  };
});
