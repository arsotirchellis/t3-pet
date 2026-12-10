// Reads T3 Code's local state database (read-only) and turns it into a task snapshot.
// T3 does not document this database. Every query here is defensive: unknown values fall back to "idle".
const fs = require('fs');
const path = require('path');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');

const T3_DIR = path.join(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'userdata');
const DEFAULT_DB = path.join(T3_DIR, 'statev2.sqlite');
const RUNTIME_FILE = path.join(T3_DIR, 'server-runtime.json');

// Active run statuses, from T3's own index: runs_recovery_idx WHERE status IN ('queued','preparing','starting','running','waiting').
const RUN_ACTIVE = new Set(['queued', 'preparing', 'starting', 'running', 'waiting', 'pending', 'requested', 'in_progress']);
const REQUEST_DONE = new Set(['resolved', 'cancelled', 'canceled', 'expired', 'failed', 'declined', 'denied', 'superseded', 'timed_out', 'completed']);
const ITEM_DONE = new Set(['completed', 'cancelled', 'canceled', 'failed', 'expired', 'resolved']);
const UNREAD_CAP_MS = 24 * 3600e3;
const SQLITE_TIMEOUT_MS = 1500;

function parseTs(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
}

function safeJsonObject(raw) {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

function isSqliteBusy(e) {
  if (!e) return false;
  const code = String(e.errstr || e.code || '');
  const msg = String(e.message || '');
  return code === 'SQLITE_BUSY' || /SQLITE_BUSY|database is locked|busy/i.test(code + ' ' + msg);
}

function t3ServerAlive() {
  try {
    const rt = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (!rt || !Number.isInteger(rt.pid) || rt.pid <= 0) return false;
    process.kill(rt.pid, 0);
    return true;
  } catch {
    return false;
  }
}

const QUESTION_HINTS = /\b(should i|do you want|want me to|would you like|shall i|which (one|option)|can you confirm|please confirm|let me know|your call|approve)\b/i;

function lastParagraph(text) {
  const parts = String(text || '').trim().split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function stripMd(s) {
  return String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(s, n) {
  s = stripMd(s);
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

// Pick the sentence a user most needs to see: the last question, else the last paragraph's start.
// A real question: ends with "?" and has at least three words (ignores "??" in git output etc.).
function isQuestionSentence(s) {
  return /[A-Za-z0-9)"'\]]\?\s*$/.test(s) && (s.match(/[A-Za-z]{2,}/g) || []).length >= 3;
}

function sentencesOf(text) {
  return stripMd(text).split(/(?<=[.!?])\s+/).filter(Boolean);
}

function needLine(text) {
  const sentences = sentencesOf(text);
  for (let i = sentences.length - 1; i >= Math.max(0, sentences.length - 6); i--) {
    if (isQuestionSentence(sentences[i])) return clip(sentences[i], 160);
  }
  return clip(lastParagraph(text), 160);
}

function looksLikeQuestion(text) {
  const last = sentencesOf(lastParagraph(text));
  return last.slice(-3).some(isQuestionSentence) || QUESTION_HINTS.test(last.slice(-3).join(' '));
}

function isChildThread(id, payload) {
  if (/^thread:(subagent|delegated-task)/.test(String(id || ''))) return true;
  const lin = payload && payload.lineage;
  // A fork is a thread of its own that the user works in, so it is not a child.
  return !!(lin && lin.parentThreadId && lin.relationshipToParent !== 'fork');
}

const LIMIT_CLASSES = new Set(['usage_limit', 'rate_limit', 'quota_limit', 'quota_exceeded', 'plan_limit']);
const LIMIT_TEXT_RE = /\b(usage limit|rate limit|quota (?:exceeded|reached|limit)|limit reached|too many requests|credit balance|usage allowance|available allowance)\b/i;

/** True when a terminal run error is a provider usage/rate/quota limit (shown as amber "Limited" in T3 Code). */
function isUsageLimitError({ failureClass = '', failureCode = '', title = '', text = '' } = {}) {
  const cls = String(failureClass || '').trim().toLowerCase();
  if (cls && LIMIT_CLASSES.has(cls)) return true;
  const code = String(failureCode || '').trim();
  if (code && /usage_limit|rate_limit|quota/i.test(code)) return true;
  const combined = `${title || ''}\n${text || ''}`;
  return LIMIT_TEXT_RE.test(combined);
}

/**
 * Returns { ok, error?, busy?, serverAlive, threads: [...], counts }
 * Each thread: { id, title, project, state, detail, steps, updatedAt, runId, status, runStatus, completedAt }
 * state: waiting | needs-reply | failed | running | stale | done | stopped | idle
 */
function readSnapshot({ dbPath = DEFAULT_DB, lookbackHours = 72, serverAlive: serverAliveOverride } = {}) {
  const resolvedDb = dbPath || DEFAULT_DB;
  let db;
  try {
    db = new DatabaseSync(resolvedDb, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
  } catch (e) {
    if (isSqliteBusy(e)) return { ok: false, busy: true, error: 'T3 database is temporarily busy.', threads: [], counts: {} };
    return { ok: false, error: 'Cannot open T3 database: ' + e.message, threads: [], counts: {} };
  }
  try {
    const now = Date.now();
    const sinceTs = now - lookbackHours * 3600e3;
    const serverAlive = typeof serverAliveOverride === 'boolean' ? serverAliveOverride : t3ServerAlive();

    const projects = new Map();
    for (const p of db.prepare('select project_id, title from projection_projects where deleted_at is null').all()) {
      projects.set(p.project_id, p.title);
    }

    // Effective latest run per thread: an active run always beats a cancelled/finished queued run
    // with a higher ordinal; otherwise prefer the run that completed/acted most recently.
    const lastRuns = new Map();
    for (const r of db.prepare(`
      select run_id, thread_id, status, requested_at, completed_at
      from (
        select run_id, thread_id, ordinal, status, requested_at, completed_at,
               row_number() over (
                 partition by thread_id
                 order by
                   case when status in ('preparing','queued','starting','running','waiting') then 0 else 1 end asc,
                   coalesce(completed_at, requested_at) desc,
                   ordinal desc
               ) as rn
        from orchestration_v2_projection_runs
      )
      where rn = 1`).all()) {
      lastRuns.set(r.thread_id, r);
    }

    const activeThreadIds = new Set(
      [...lastRuns.values()].filter(r => RUN_ACTIVE.has(r.status)).map(r => r.thread_id)
    );

    // Unresolved requests (approvals, questions, secrets) from both tables.
    const pending = new Map();
    const addPending = (threadId, text, atTs) => {
      if (!pending.has(threadId)) pending.set(threadId, []);
      pending.get(threadId).push({ text, atTs });
    };
    for (const q of db.prepare('select thread_id, kind, status, created_at, payload_json from orchestration_v2_projection_runtime_requests where resolved_at is null').all()) {
      if (REQUEST_DONE.has(String(q.status))) continue;
      const p = safeJsonObject(q.payload_json);
      addPending(q.thread_id, clip(p.prompt || p.title || (q.kind === 'command' ? 'Approve a command' : 'Answer a question'), 160), parseTs(q.created_at));
    }
    for (const it of db.prepare(`select thread_id, type, status, updated_at, payload_json from orchestration_v2_projection_turn_items
        where type in ('approval_request','user_input_request','secret_request','link_request')
          and status not in ('completed','cancelled','canceled','failed','expired','resolved')`).all()) {
      if (ITEM_DONE.has(String(it.status))) continue;
      const p = safeJsonObject(it.payload_json);
      const fallback = it.type === 'approval_request' ? 'Approval needed' : it.type === 'secret_request' ? 'A secret or login is needed' : it.type === 'link_request' ? 'A link or connection needs you' : 'Answer needed';
      addPending(it.thread_id, clip(p.prompt || p.title || fallback, 160), parseTs(it.updated_at));
    }

    // Latest terminal error item per thread (used to distinguish provider usage limits from real failures).
    const lastErrors = new Map();
    for (const errRow of db.prepare(`
      select thread_id, payload_json
      from (
        select thread_id, payload_json,
               row_number() over (partition by thread_id order by updated_at desc) as rn
        from orchestration_v2_projection_turn_items
        where type = 'error' and status = 'failed'
      )
      where rn = 1`).all()) {
      const ep = safeJsonObject(errRow.payload_json);
      const failure = ep && typeof ep.failure === 'object' && ep.failure ? ep.failure : {};
      lastErrors.set(errRow.thread_id, {
        runId: ep.runId || null,
        title: typeof ep.title === 'string' ? ep.title : '',
        message: typeof failure.message === 'string' ? failure.message : (typeof ep.text === 'string' ? ep.text : ''),
        failureClass: typeof failure.class === 'string' ? failure.class : '',
        failureCode: typeof failure.code === 'string' ? failure.code : '',
      });
    }

    const threadRows = db.prepare(`select thread_id, title, project_id, updated_at, payload_json
      from orchestration_v2_projection_threads
      where deleted_at is null and archived_at is null`).all();

    const lastAssistant = db.prepare(`select
        case when json_valid(payload_json) = 1 and typeof(json_extract(payload_json, '$.text')) = 'text' then
          case when length(json_extract(payload_json, '$.text')) > 16000
            then substr(json_extract(payload_json, '$.text'), -16000)
            else json_extract(payload_json, '$.text')
          end
        else null end as t
      from orchestration_v2_projection_messages
      where thread_id = ? and role = 'assistant' and message_id not like '%thinking%'
      order by created_at desc limit 5`);
    const todo = db.prepare(`select payload_json from orchestration_v2_projection_turn_items
      where thread_id = ? and type = 'todo_list' order by updated_at desc limit 1`);

    const threads = [];
    for (const row of threadRows) {
      const p = safeJsonObject(row.payload_json);
      if (isChildThread(row.thread_id, p)) continue;
      if (p.snoozedUntil && parseTs(p.snoozedUntil) > now) continue;
      const run = lastRuns.get(row.thread_id);
      const rawPending = pending.get(row.thread_id);
      const runDoneTs = run ? parseTs(run.completed_at) : 0;
      const activePending = rawPending && rawPending.length
        ? ((!run || RUN_ACTIVE.has(run.status)) ? rawPending : rawPending.filter(x => x.atTs > runDoneTs))
        : [];
      const hasPending = activePending.length > 0;
      const recent = parseTs(row.updated_at) >= sinceTs;
      const isActive = activeThreadIds.has(row.thread_id) || hasPending;
      if (!recent && !isActive) continue;
      const settledTs = parseTs(p.settledAt);
      if (settledTs > 0 && !isActive && (!run || parseTs(run.requested_at) <= settledTs)) continue;

      // Ignore a visit time in the future (clock skew) so a finished run is not hidden as already seen.
      const rawVisitedTs = parseTs(p.lastVisitedAt);
      const visitedTs = rawVisitedTs > 0 && rawVisitedTs <= now ? rawVisitedTs : 0;
      const doneAt = (run && (run.completed_at || row.updated_at)) || '';
      const doneAtTs = parseTs(doneAt);
      const unseen = !!(run && doneAtTs > 0 && doneAtTs > visitedTs && (now - doneAtTs) <= UNREAD_CAP_MS);
      let state = 'idle';
      let detail = '';
      let steps = null;

      if (hasPending) {
        state = 'waiting';
        detail = activePending[0].text;
      } else if (run && RUN_ACTIVE.has(run.status)) {
        state = serverAlive ? 'running' : 'stale';
      } else if (run && run.status === 'failed' && unseen) {
        const err = lastErrors.get(row.thread_id);
        const matchesRun = !!(err && (!err.runId || err.runId === run.run_id));
        if (matchesRun && isUsageLimitError({ failureClass: err.failureClass, failureCode: err.failureCode, title: err.title, text: err.message })) {
          state = 'limited';
          detail = clip(err.message || err.title || 'Usage limit reached.', 140);
        } else {
          state = 'failed';
          if (matchesRun && (err.message || err.title)) detail = clip(err.message || err.title, 140);
        }
      } else if (run && run.status === 'completed' && unseen) {
        state = 'done';
      } else if (run && (run.status === 'interrupted' || run.status === 'cancelled' || run.status === 'canceled' || run.status === 'rolled_back') && unseen) {
        state = 'stopped';
      }

      if (state !== 'idle' || recent) {
        if (!detail || state === 'done') {
          const msgs = lastAssistant.all(row.thread_id);
          const found = msgs.find(m => typeof m.t === 'string' && m.t.trim());
          const text = found ? found.t : '';
          if (state === 'done' && text && looksLikeQuestion(text)) state = 'needs-reply';
          if (!detail && text) detail = state === 'running' ? clip(lastParagraph(text), 140) : needLine(text);
        }
        if (state === 'running') {
          const td = todo.get(row.thread_id);
          if (td) {
            const tp = safeJsonObject(td.payload_json);
            if (tp.runId === run.run_id && Array.isArray(tp.steps)) {
              steps = tp.steps.map(s => ({ text: clip(s.text, 90), status: s.status }));
            }
          }
        }
      }

      threads.push({
        id: row.thread_id,
        title: row.title || 'Untitled thread',
        project: projects.get(row.project_id) || '',
        projectId: row.project_id,
        state,
        detail,
        steps,
        updatedAt: row.updated_at,
        runId: run ? run.run_id : null,
        status: run ? run.status : null,
        runStatus: run ? run.status : null,
        completedAt: run ? run.completed_at : null,
      });
    }

    const rank = { waiting: 0, 'needs-reply': 1, failed: 2, limited: 3, running: 4, stale: 5, done: 6, stopped: 7, idle: 8 };
    threads.sort((a, b) => (rank[a.state] - rank[b.state]) || (parseTs(b.updatedAt) - parseTs(a.updatedAt)));
    const counts = {};
    for (const t of threads) counts[t.state] = (counts[t.state] || 0) + 1;
    return { ok: true, serverAlive, threads, counts, at: new Date().toISOString() };
  } catch (e) {
    if (isSqliteBusy(e)) return { ok: false, busy: true, error: 'T3 database is temporarily busy.', threads: [], counts: {} };
    return { ok: false, error: 'T3 database query failed (schema may have changed): ' + e.message, threads: [], counts: {} };
  } finally {
    try { db.close(); } catch {}
  }
}

/** This machine's per-thread "last visited" times from T3's local database (read-only), or null. */
function readLocalVisits(dbPath = DEFAULT_DB, threadIds = null) {
  let ids = null;
  if (Array.isArray(threadIds)) {
    ids = [...new Set(threadIds.filter(id => typeof id === 'string' && id))];
    if (ids.length === 0) return new Map();
  }
  const resolvedDb = dbPath || DEFAULT_DB;
  let db;
  try {
    db = new DatabaseSync(resolvedDb, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
    const out = new Map();
    const now = Date.now();
    const visitExpr = `case when json_valid(payload_json) = 1 and typeof(json_extract(payload_json, '$.lastVisitedAt')) = 'text' then json_extract(payload_json, '$.lastVisitedAt') else null end as v`;
    if (ids) {
      const CHUNK = 200;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const slice = ids.slice(i, i + CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const rows = db.prepare(`select thread_id, ${visitExpr}
          from orchestration_v2_projection_threads
          where deleted_at is null and thread_id in (${placeholders})`).all(...slice);
        for (const r of rows) {
          const ts = parseTs(r.v);
          if (ts > 0 && ts <= now) out.set(r.thread_id, r.v);
        }
      }
    } else {
      const rows = db.prepare(`select thread_id, ${visitExpr}
        from orchestration_v2_projection_threads
        where deleted_at is null and archived_at is null`).all();
      for (const r of rows) {
        const ts = parseTs(r.v);
        if (ts > 0 && ts <= now) out.set(r.thread_id, r.v);
      }
    }
    return out;
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch {}
  }
}

/** Compare two snapshots and return notification events (never on the first snapshot). */
function diffSnapshots(prev, next) {
  if (!prev || !prev.ok || !next.ok) return [];
  const keyOf = t => t.key || t.id;
  const before = new Map(prev.threads.map(t => [keyOf(t), t]));
  // A machine the previous snapshot could not see (T3 started after the pet, a link came back) is new
  // to the pet, not new to the user: take its threads as they are, without a notification burst.
  // A machine counts as seen when it was reachable, or when only a request to it failed while its
  // last list was still cached (even an empty one): changes on it are real news. An expired or
  // disconnected link is not seen, so its threads don't alert when it comes back.
  const seenEnvs = prev.environments
    ? new Set(prev.environments.filter(e => !e.status || e.status === 'reachable' || e.cached).map(e => e.id))
    : new Set(prev.threads.map(t => t.envId));
  const events = [];
  for (const t of next.threads) {
    if (t.muted) continue; // muted project or schedule: never a notification
    if (t.envId && !seenEnvs.has(t.envId)) continue;
    const b = before.get(keyOf(t));
    // The first read of an old thread sets its state; no alert, unless T3's list shows a real change.
    if (t.provisional || (b && b.provisional && b.status === t.status && b.runId === t.runId)) continue;
    const was = b ? b.state : 'idle';
    const newRun = !!(b && b.runId !== t.runId);
    if (t.state === was && !newRun) continue;
    if (t.state === 'waiting' && (was !== 'waiting' || newRun)) events.push({ kind: 'waiting', thread: t });
    else if (t.state === 'needs-reply' && (was !== 'needs-reply' || newRun)) events.push({ kind: 'needs-reply', thread: t });
    else if (t.state === 'failed' && (was !== 'failed' || newRun)) events.push({ kind: 'failed', thread: t });
    else if (t.state === 'limited' && (was !== 'limited' || newRun)) events.push({ kind: 'limited', thread: t });
    else if (t.state === 'done' && (was === 'running' || was === 'waiting' || was === 'stale' || newRun)) events.push({ kind: 'done', thread: t });
  }
  return events;
}

/** The pet's overall mood: the most urgent thread state, mapped to a Codex pet animation row. */
function petMood(snapshot) {
  if (snapshot && snapshot.problem && ['not-installed', 'not-started', 'not-running', 'no-cli'].includes(snapshot.problem.code) && !snapshot.ok) {
    return { anim: 'idle', label: 'Waiting for T3' }; // a set-up step, not a failure: keep the pet calm
  }
  if (!snapshot || !snapshot.ok) return { anim: 'failed', label: 'Cannot read T3' };
  const c = snapshot.counts || {};
  const need = (c.waiting || 0) + (c['needs-reply'] || 0);
  if (need) return { anim: 'waiting', label: `${need} need${need === 1 ? 's' : ''} you` };
  if (c.failed) return { anim: 'failed', label: `${c.failed} failed` };
  if (c.limited) return { anim: 'waiting', label: `${c.limited} limited` };
  if (c.running) return { anim: 'running', label: `${c.running} running` };
  if (c.done) return { anim: 'review', label: `${c.done} finished` };
  return { anim: 'idle', label: 'All quiet' };
}

module.exports = { isChildThread, isUsageLimitError, readSnapshot, readLocalVisits, diffSnapshots, petMood, needLine, looksLikeQuestion, clip, lastParagraph, parseTs, safeJsonObject, DEFAULT_DB, T3_DIR };
