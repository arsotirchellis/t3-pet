// Builds the pet's task snapshot from T3's MCP tools: this machine plus every linked environment.
// Falls back to reading this machine's T3 database when the MCP route is unavailable.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const watcher = require('./watcher');
const { isSafeId } = require('./settings-util');

const ACTIVE = new Set(['preparing', 'queued', 'starting', 'running']);
const UNREAD_WINDOW_MS = 30 * 60e3; // T3 marks a finished thread read on its own 30 minutes after it completes
const READ_TTL_MS = 15e3;           // refresh a running thread's last message at most this often
const MAX_READS_PER_POLL = 6;
const REMOTE_STALE_MAX_MS = 5 * 60e3;
const TRANSIENT_MCP_CODES = new Set(['unreachable', 'rpc', 'bad_reply', 'session']);

const REQUEST_TYPES = new Set(['approval_request', 'user_input_request', 'secret_request', 'link_request']);
const ACCESS_RANK = {
  'read-only': 0,
  'approval-required': 1,
  'auto-accept-edits': 2,
  auto: 3,
  'full-access': 4,
};
const LAUNCHABLE_MODES = new Set(['approval-required', 'auto-accept-edits', 'auto', 'full-access']);
const ENV_LINK_APPROVED_RE = /environment link(?:'|\u2019)?s approved\s+([a-z-]+)\s+access/i;
const ENV_LINK_ACCESS_RE = /environment link(?:'|\u2019)?s approved(?:\s+[a-z-]+)?\s+access|above the environment link/i;
const THREAD_MODE_RE = /\bruns in\s+([a-z-]+)(?:\/[a-z-]+)?/i;

function normalizeAccessMode(mode) {
  if (typeof mode !== 'string') return null;
  const clean = mode.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ACCESS_RANK, clean) ? clean : null;
}

function accessRank(mode) {
  const norm = normalizeAccessMode(mode);
  return norm !== null ? ACCESS_RANK[norm] : -1;
}

function isLinkAccessLimited(envAccess, threadRuntimeMode) {
  const envRank = accessRank(envAccess);
  if (envRank < 0) return false;
  if (envRank === 0) return true;
  const threadRank = accessRank(threadRuntimeMode);
  return threadRank >= 0 && envRank < threadRank;
}

function parseEnvLinkAccessError(message, { envLabel = '', envAccess = null, threadRuntimeMode = null } = {}) {
  const msg = String(message || '');
  if (!ENV_LINK_ACCESS_RE.test(msg)) return null;
  const approvedMatch = ENV_LINK_APPROVED_RE.exec(msg);
  const modeMatch = THREAD_MODE_RE.exec(msg);
  const linkAccess = normalizeAccessMode(approvedMatch && approvedMatch[1]) || normalizeAccessMode(envAccess);
  const threadMode = normalizeAccessMode(modeMatch && modeMatch[1]) || normalizeAccessMode(threadRuntimeMode);
  return {
    envLabel: envLabel || 'that machine',
    linkAccess,
    threadMode,
  };
}

function isEnvHealthy(env) {
  return !!(env && (env.isLocal || (env.status === 'reachable' && !env.error)));
}

function isReadFresh(c, t, now = Date.now()) {
  if (!c || c.runId !== t.runId || c.status !== t.status) return false;
  if (t.status === 'waiting' || (c.pendingRequestCount || 0) > 0) {
    return c.updatedAt === t.updatedAt;
  }
  if (ACTIVE.has(t.status)) {
    return c.updatedAt === t.updatedAt && (now - c.at < READ_TTL_MS);
  }
  return true;
}

/**
 * Pure state rule, exported for tests.
 * @param {object} t   normalized thread (status, blocked, delegated, completedAt, runId, isLocal, id)
 * @param {object} x   extra: { pendingRequestCount, requestText, lastText, visitedAt, dismissedRunId, now }
 */
function deriveState(t, x = {}) {
  const now = x.now || Date.now();
  if (ACTIVE.has(t.status) || t.status === 'waiting') {
    if ((x.pendingRequestCount || 0) > 0) {
      return { state: 'waiting', detail: x.requestText || 'Needs your approval or answer' };
    }
    if (t.status === 'waiting') {
      if (t.blocked) return { state: 'running', detail: 'Waiting for a sub-task to finish' };
      return { state: 'running', detail: x.lastText ? watcher.clip(watcher.lastParagraph(x.lastText), 140) : 'Waiting' };
    }
    return { state: 'running', detail: x.lastText ? watcher.clip(watcher.lastParagraph(x.lastText), 140) : '' };
  }
  const finished = ['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'rolled_back'].includes(t.status);
  if (!finished) return { state: 'idle', detail: x.lastText ? watcher.needLine(x.lastText) : '' };
  const doneAt = t.completedAt || t.updatedAt;
  const doneAtTs = watcher.parseTs(doneAt);
  let unseen;
  if (x.dismissedRunId && x.dismissedRunId === t.runId) unseen = false;
  else if (x.visitedAt !== undefined) {
    const visitedTs = watcher.parseTs(x.visitedAt);
    unseen = doneAtTs > 0 && (visitedTs === 0 || visitedTs < doneAtTs);
  } else {
    unseen = doneAtTs > now - UNREAD_WINDOW_MS;
  }
  if (unseen && doneAtTs < now - 24 * 3600e3) unseen = false;
  const detail = x.lastText ? watcher.needLine(x.lastText) : '';
  if (!unseen) return { state: 'idle', detail };
  if (t.status === 'failed') {
    if (x.limited) return { state: 'limited', detail: x.errorText || 'Usage limit reached.' };
    return { state: 'failed', detail: x.errorText || detail || 'The run failed.' };
  }
  if (t.status !== 'completed') return { state: 'stopped', detail };
  if (x.lastText && watcher.looksLikeQuestion(x.lastText)) return { state: 'needs-reply', detail };
  return { state: 'done', detail };
}

/** Turn a T3 client error into a setup problem the panel can explain and offer a fix for. */
function problemFrom(e) {
  if (e && e.code === 'no_cli') return { code: 'no-cli', text: e.message };
  if (e && e.code === 'unreachable') return { code: 'unreachable', text: 'T3 Code does not answer right now.' };
  if (e && e.code === 'unauthorized') return { code: 'signin', text: 'T3 refused the pet\u2019s read-only sign-in.' };
  return { code: 'error', text: `T3 Pet can't read T3 (${(e && e.message) || 'unknown error'}).` };
}

/** Muted project and schedule keys ("<environmentId>/<id>") from settings. */
function mutedSets(s) {
  const m = (s && s.muted) || {};
  return { projects: new Set(m.projects || []), schedules: new Set(m.schedules || []) };
}

/** Counts per state, without muted threads: they don't move the pet, the badge or the chips. */
function countStates(threads) {
  const counts = {};
  for (const t of threads || []) if (!t.muted) counts[t.state] = (counts[t.state] || 0) + 1;
  return counts;
}

class TaskSource {
  /**
   * @param {object} o
   * @param {import('./t3client').T3Client} o.client
   * @param {() => object} o.getSettings
   * @param {(line: string) => void} [o.log]
   */
  constructor({ client, getSettings, log = () => {} }) {
    this.client = client;
    this.getSettings = getSettings;
    this.log = log;
    this.envs = null;
    this.envsAt = 0;
    this.remote = new Map();          // envId -> { at, fetchedAt, retryAfter, failCount, lastError, threads, gen }
    this.projects = new Map();        // envKey -> { at, names: Map }
    this.reads = new Map();           // thread key -> cached read
    this.dismissed = new Map();       // thread key -> 'runId|status' hidden in the pet until that changes
    this.last = null;
    this.firstSeen = new Map();       // envId -> when the pet first listed that machine's threads
    this.seenHealthyEnvs = new Set(); // envs that were healthy (or short-hiccup cached) on the previous MCP snapshot
    this.provisionalKeys = new Set(); // unread candidate keys from freshly-healthy envs
    this.transientMcpFails = 0;       // consecutive brief local MCP failures while recent MCP snapshot exists
    this.lastLocalVisits = null;      // last successful local visits Map (fallback on transient SQLITE_BUSY)
    this.remoteGen = 0;               // bumped on act() and refreshRemotes() to discard stale in-flight polls
    this.schedules = new Map();       // envKey -> { at, retryAfter, valid, tasks } (T3 scheduled tasks, for muting)
    this.scheduleOf = new Map();      // thread key -> { scheduleKey, scheduleTitle }: last match, for offline use
    this.recentProjectTs = new Map(); // "<envId>/<projectId>" -> latest thread updatedAt (including settled threads)
  }

  readLocalEnvId() {
    const dir = (this.client && this.client.userdata) || watcher.T3_DIR;
    try {
      const id = fs.readFileSync(path.join(dir, 'environment-id'), 'utf8').trim();
      if (id) return id;
    } catch {}
    return 'local';
  }

  async environments() {
    if (this.envs && Date.now() - this.envsAt < 60e3) return this.envs;
    try {
      const r = await this.client.call('t3_environment_links', {});
      this.envs = {
        localId: (r && r.environmentId) || this.readLocalEnvId(),
        links: (r && r.links || []).map(l => ({
          id: l.environmentId,
          label: l.label || l.environmentId.slice(0, 8),
          status: l.status,
          access: normalizeAccessMode(l.access),
          expiresAt: l.expiresAt || null,
          lastError: l.lastError,
        })),
      };
    } catch (e) {
      // When Linked Environments is turned off in T3 Code, t3_environment_links is not registered.
      // Keep using MCP for local threads instead of falling back to SQLite database mode.
      const msg = String((e && e.message) || '');
      const toolAbsent = (e && (e.code === 'tool' || e.code === 'rpc'))
        && /not found|unknown tool|unsupported|disabled/i.test(msg);
      if (!toolAbsent) throw e;
      this.envs = { localId: this.readLocalEnvId(), links: [] };
    }
    this.envsAt = Date.now();
    return this.envs;
  }

  async projectNames(envId, isLocal) {
    const k = isLocal ? 'local' : envId;
    const c = this.projects.get(k);
    if (c && Date.now() - c.at < 5 * 60e3) return c.names;
    const names = new Map();
    const items = [];
    try {
      const r = await this.client.call('t3_project_list', { ...(isLocal ? {} : { environmentId: envId }), limit: 200 });
      for (const p of r.projects || []) {
        const id = p.projectId || p.id;
        const title = p.title || p.name || '';
        if (!id) continue;
        names.set(id, title);
        if (p.deletedAt || p.archivedAt) continue;
        const isSyntheticScratch = title.toLowerCase() === 'no project' && !p.repositoryIdentity && /scratch/i.test(String(p.workspaceRoot || ''));
        if (isSyntheticScratch) continue;
        items.push({
          id,
          title: title || 'Untitled project',
          updatedAt: p.updatedAt || p.createdAt || '',
        });
      }
      this.projects.set(k, { at: Date.now(), names, items });
      return names;
    } catch (e) {
      if (c) return c.names;
      return names;
    }
  }

  /** Normalized array of environments ([local, ...links]) from `this.envs` (or `this.last.environments`). */
  envListFrom(envsObj) {
    if (envsObj && envsObj.localId) {
      return [
        { id: envsObj.localId, label: os.hostname(), isLocal: true, status: 'reachable', access: 'full-access' },
        ...(envsObj.links || []).map(l => ({ ...l, isLocal: false })),
      ];
    }
    return (this.last && Array.isArray(this.last.environments)) ? this.last.environments : [];
  }

  /** All non-archived projects across reachable machines for the quick-launch thread picker. */
  async listLaunchProjects() {
    let envsObj = this.envs;
    if (!envsObj || !envsObj.localId) {
      try { envsObj = await this.environments(); } catch { envsObj = null; }
    }
    const envs = this.envListFrom(envsObj);
    const recentByProject = new Map();
    if (this.last && Array.isArray(this.last.threads)) {
      for (const t of this.last.threads) {
        if (!t || !t.projectKey) continue;
        const ts = watcher.parseTs(t.updatedAt);
        if (ts > (recentByProject.get(t.projectKey) || 0)) recentByProject.set(t.projectKey, ts);
      }
    }
    const out = [];
    const seen = new Set();
    if (envs.length) {
      for (const env of envs) {
        if (!isEnvHealthy(env)) continue;
        await this.projectNames(env.id, env.isLocal);
        const entry = this.projects.get(env.isLocal ? 'local' : env.id);
        const list = (entry && Array.isArray(entry.items)) ? entry.items : [];
        for (const p of list) {
          const key = `${env.id}/${p.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            key,
            projectId: p.id,
            envId: env.id,
            envLabel: env.label,
            isLocal: !!env.isLocal,
            name: p.title,
            recentTs: Math.max(this.recentProjectTs.get(key) || 0, recentByProject.get(key) || 0, watcher.parseTs(p.updatedAt)),
          });
        }
      }
    }
    // Fallback to projects seen in the last snapshot (e.g., DB-only mode when MCP read isn't connected yet).
    if (!out.length && this.last && Array.isArray(this.last.projects)) {
      const localEnv = (this.last.environments || []).find(e => e.isLocal) || { id: 'local', label: os.hostname(), isLocal: true };
      for (const p of this.last.projects) {
        const slash = String(p.key || '').indexOf('/');
        if (slash === -1) continue;
        const envId = p.key.slice(0, slash);
        const projectId = p.key.slice(slash + 1);
        if (!projectId || seen.has(p.key)) continue;
        seen.add(p.key);
        out.push({
          key: p.key,
          projectId,
          envId,
          envLabel: p.envLabel || localEnv.label,
          isLocal: envId === localEnv.id,
          name: p.name || 'Untitled project',
          recentTs: recentByProject.get(p.key) || 0,
        });
      }
    }
    out.sort((a, b) => (b.recentTs - a.recentTs) || (Number(b.isLocal) - Number(a.isLocal)) || a.name.localeCompare(b.name));
    return out;
  }

  /** Kick off a brand-new top-level thread in T3 Code via `t3_thread_launch` (requires actions sign-in). */
  async launchThread({ projectId = '', envId = '', scratch = false, prompt = '' } = {}) {
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim().slice(0, 20000) : '';
    const useScratch = !!scratch || !projectId;
    if (!useScratch && !isSafeId(projectId)) {
      throw new Error('Selected project is invalid.');
    }
    if (envId && !isSafeId(envId)) {
      throw new Error('Selected machine is invalid.');
    }
    const envs = this.envListFrom(this.envs);
    const targetEnv = envId ? envs.find(e => e.id === envId) : envs.find(e => e.isLocal);
    const isRemote = !!(envId && targetEnv && !targetEnv.isLocal);

    if (isRemote && targetEnv.access === 'read-only') {
      const label = targetEnv.label || 'that machine';
      const err = new Error(`${label} is linked with read-only access. Re-link it with higher access in T3 Code to start threads there.`);
      err.code = 'link_access_denied';
      err.envLabel = label;
      err.linkAccess = 'read-only';
      throw err;
    }

    const firstLine = cleanPrompt.split(/\r?\n/).find(l => l.trim()) || '';
    const title = firstLine ? watcher.clip(firstLine, 64) : 'New thread';
    const args = {
      title,
      generateTitle: !!cleanPrompt,
      clientRequestId: crypto.randomUUID(),
    };
    if (isRemote) args.environmentId = envId;
    if (useScratch) args.scratch = true;
    else args.projectId = projectId;
    if (cleanPrompt) args.message = cleanPrompt;

    let r;
    try {
      r = await this.client.call('t3_thread_launch', args, 'actions');
    } catch (e) {
      if (!isRemote) throw e;
      const parsed = parseEnvLinkAccessError(e.message, {
        envLabel: targetEnv && targetEnv.label,
        envAccess: targetEnv && targetEnv.access,
      });
      const isLinkCeiling = !!parsed || (
        e.toolCode === 'runtime_mode_escalation_denied'
        && targetEnv && targetEnv.access && targetEnv.access !== 'full-access'
      );
      if (!isLinkCeiling) throw e;
      const approved = (parsed && parsed.linkAccess) || normalizeAccessMode(targetEnv && targetEnv.access);
      if (approved && LAUNCHABLE_MODES.has(approved) && approved !== 'full-access' && !args.runtimeMode) {
        try {
          r = await this.client.call('t3_thread_launch', {
            ...args,
            runtimeMode: approved,
            clientRequestId: crypto.randomUUID(),
          }, 'actions');
        } catch (retryErr) {
          this.envsAt = 0;
          const retryParsed = parseEnvLinkAccessError(retryErr.message, {
            envLabel: targetEnv && targetEnv.label,
            envAccess: approved,
          });
          if (retryParsed || retryErr.toolCode === 'runtime_mode_escalation_denied') {
            const label = (retryParsed && retryParsed.envLabel) || (targetEnv && targetEnv.label) || 'that machine';
            const linkAccess = (retryParsed && retryParsed.linkAccess) || approved;
            retryErr.code = 'link_access_denied';
            retryErr.envLabel = label;
            retryErr.linkAccess = linkAccess;
            retryErr.message = `${label} is linked with ${linkAccess} access. Re-link it with higher access in T3 Code to start threads there.`;
          }
          throw retryErr;
        }
      } else {
        this.envsAt = 0;
        const label = (parsed && parsed.envLabel) || (targetEnv && targetEnv.label) || 'that machine';
        e.code = 'link_access_denied';
        e.envLabel = label;
        e.linkAccess = approved || null;
        e.message = `${label} is linked with ${approved || 'limited'} access. Re-link it with higher access in T3 Code to start threads there.`;
        throw e;
      }
    }
    const threadId = (r && (r.threadId || (r.thread && (r.thread.threadId || r.thread.id)) || r.id)) || null;
    const resEnvId = (r && (r.environmentId || (r.thread && r.thread.environmentId))) || (targetEnv && targetEnv.id) || envId || null;

    this.remoteGen++;
    if (resEnvId && this.remote.has(resEnvId)) {
      this.remote.get(resEnvId).at = 0;
    }
    return {
      ok: true,
      threadId,
      envId: resEnvId,
      title: (r && (r.title || (r.thread && r.thread.title))) || title,
      link: (r && r.link) || null,
    };
  }

  /** T3's scheduled tasks on one machine (cached 5 minutes). Used to mute automation threads. */
  async scheduleList(envId, isLocal) {
    const k = isLocal ? 'local' : envId;
    const c = this.schedules.get(k);
    const now = Date.now();
    if (c && c.valid && now - c.at < 5 * 60e3) return { ok: true, tasks: c.tasks };
    if (c && c.retryAfter && now < c.retryAfter) return { ok: false, tasks: c.valid ? c.tasks : null };
    try {
      const r = await this.client.call('list_scheduled_tasks', isLocal ? {} : { environmentId: envId });
      const tasks = r.tasks || [];
      this.schedules.set(k, { at: Date.now(), retryAfter: 0, valid: true, tasks });
      return { ok: true, tasks };
    } catch (e) {
      this.log(`Could not list scheduled tasks: ${e.message}`);
      this.schedules.set(k, {
        at: c && c.valid ? c.at : 0,
        retryAfter: Date.now() + 30_000,
        valid: !!(c && c.valid),
        tasks: c && c.valid ? c.tasks : null,
      });
      return { ok: false, tasks: c && c.valid ? c.tasks : null };
    }
  }

  async listThreads(envId, isLocal) {
    const r = await this.client.call('t3_thread_list', { ...(isLocal ? {} : { environmentId: envId }), allProjects: true, includeSubagents: false, limit: 100 });
    return r.threads || [];
  }

  /** Latest assistant text (and pending request for waiting/running threads), cached and throttled. */
  async readThread(t) {
    if (!t || t.child || t.delegated || /^thread:(subagent|delegated-task)/.test(String(t.id || ''))) {
      return null;
    }
    const key = t.key;
    const c = this.reads.get(key);
    if (isReadFresh(c, t)) return c;
    const view = (t.status === 'waiting' || t.status === 'failed' || (c && (c.pendingRequestCount || 0) > 0)) ? 'activity' : 'messages';
    const r = await this.client.call('t3_thread_read', {
      ...(t.isLocal ? {} : { environmentId: t.envId }),
      threadId: t.id, view, beforePosition: 1e9, limit: view === 'activity' ? 8 : 4, maxCharsPerItem: 1500,
    });
    const items = r.items || [];
    const lastAssistant = [...items].reverse().find(i => i.type === 'assistant_message' && i.text);
    const pendingRequestCount = r.thread ? r.thread.pendingRequestCount || 0 : 0;
    let activityItems = view === 'activity' ? items : null;
    // T3 Code keeps status === 'running' while a tool approval is pending; fetch recent activity items to get the prompt.
    if (pendingRequestCount > 0 && !activityItems) {
      try {
        const act = await this.client.call('t3_thread_read', {
          ...(t.isLocal ? {} : { environmentId: t.envId }),
          threadId: t.id, view: 'activity', beforePosition: 1e9, limit: 6, maxCharsPerItem: 1500,
        });
        activityItems = (act && act.items) || [];
      } catch {
        activityItems = [];
      }
    }
    const reqList = activityItems || items;
    const doneReq = new Set(['completed', 'cancelled', 'canceled', 'failed', 'expired', 'resolved']);
    const request = [...reqList].reverse().find(i => REQUEST_TYPES.has(i.type) && !doneReq.has(String(i.status || '')));
    let rawReqText = request ? String(request.title || request.text || '').trim() : '';
    if ((!rawReqText || /^ran command$/i.test(rawReqText)) && pendingRequestCount > 0) {
      const pendingCmd = [...reqList].reverse().find(i => i.type === 'command_execution' && !doneReq.has(String(i.status || '')) && i.text);
      if (pendingCmd) {
        const cmdLine = String(pendingCmd.text).split(/\r?\n/)[0].replace(/^\$\s*/, '').trim();
        if (cmdLine) rawReqText = `Approve: ${cmdLine}`;
      }
    }
    let limited = false;
    let errorText = '';
    if (t.status === 'failed') {
      const errItem = [...reqList].reverse().find(i => i.type === 'error' && i.status === 'failed' && (!t.runId || !i.runId || i.runId === t.runId))
        || [...reqList].reverse().find(i => i.type === 'error' && i.status === 'failed');
      if (errItem) {
        const failure = errItem.failure && typeof errItem.failure === 'object' ? errItem.failure : {};
        limited = watcher.isUsageLimitError({
          failureClass: failure.class,
          failureCode: failure.code,
          title: errItem.title,
          text: errItem.text || failure.message,
        });
        errorText = watcher.clip(errItem.text || failure.message || errItem.title || '', 160);
      }
    }
    const run = (r.recentRuns || [])[0];
    const out = {
      runId: t.runId, status: t.status, updatedAt: t.updatedAt, at: Date.now(),
      lastText: lastAssistant ? lastAssistant.text : (c && c.lastText) || '',
      pendingRequestCount,
      requestText: rawReqText ? watcher.clip(rawReqText, 160) : '',
      limited,
      errorText,
      completedAt: run && run.completedAt,
    };
    this.reads.set(key, out);
    return out;
  }

  normalize(raw, env) {
    const isChild = watcher.isChildThread(raw.threadId, raw)
      || (!!raw.parentThreadId && raw.relationshipToParent !== 'fork');
    const isDelegated = !!raw.delegatedFrom || /^thread:delegated-task/.test(String(raw.threadId || ''));
    const runtimeMode = normalizeAccessMode(raw.runtimeMode);
    const envAccess = env.isLocal ? 'full-access' : normalizeAccessMode(env.access);
    return {
      key: `${env.id}/${raw.threadId}`,
      id: raw.threadId,
      envId: env.id,
      envLabel: env.label,
      isLocal: env.isLocal,
      title: raw.title || 'Untitled thread',
      projectId: raw.projectId,
      status: raw.status,
      runId: raw.latestRunId,
      updatedAt: raw.updatedAt,
      runtimeMode,
      envAccess,
      linkAccessLimited: !env.isLocal && isLinkAccessLimited(envAccess, runtimeMode),
      settled: !!raw.settled,
      snoozed: !!raw.snoozed,
      pinned: !!raw.pinned,
      blocked: !!raw.blockedOnThreadWait || (raw.pendingBackgroundTasks || []).length > 0,
      // A fork is a thread of its own that the user works in; only sub-tasks are children.
      child: isChild,
      delegated: isDelegated,
      byUser: raw.createdBy === 'user',
    };
  }

  pruneCaches(candidateKeys, envIds) {
    for (const id of [...this.remote.keys()]) if (!envIds.has(id)) this.remote.delete(id);
    for (const k of [...this.projects.keys()]) if (k !== 'local' && !envIds.has(k)) this.projects.delete(k);
    for (const k of [...this.schedules.keys()]) if (k !== 'local' && !envIds.has(k)) this.schedules.delete(k);
    for (const id of [...this.firstSeen.keys()]) if (!envIds.has(id)) this.firstSeen.delete(id);
    for (const k of [...this.recentProjectTs.keys()]) {
      const slash = k.indexOf('/');
      if (slash > 0 && !envIds.has(k.slice(0, slash))) this.recentProjectTs.delete(k);
    }
    for (const k of [...this.provisionalKeys]) if (!candidateKeys.has(k)) this.provisionalKeys.delete(k);

    if (this.reads.size > 200) {
      const removable = [];
      for (const [k, v] of this.reads.entries()) {
        if (!candidateKeys.has(k)) removable.push([k, (v && v.at) || 0]);
      }
      removable.sort((a, b) => a[1] - b[1]);
      let excess = this.reads.size - 200;
      for (const [k] of removable) {
        if (excess <= 0) break;
        this.reads.delete(k);
        excess--;
      }
    }

    for (const k of [...this.dismissed.keys()]) {
      if (!candidateKeys.has(k)) this.dismissed.delete(k);
    }
    while (this.dismissed.size > 200) {
      const oldest = this.dismissed.keys().next().value;
      if (oldest === undefined) break;
      this.dismissed.delete(oldest);
    }

    if (this.scheduleOf.size > 500) {
      let excess = this.scheduleOf.size - 500;
      for (const k of [...this.scheduleOf.keys()]) {
        if (excess <= 0) break;
        if (!candidateKeys.has(k)) {
          this.scheduleOf.delete(k);
          excess--;
        }
      }
      while (this.scheduleOf.size > 500) {
        const oldest = this.scheduleOf.keys().next().value;
        if (oldest === undefined) break;
        this.scheduleOf.delete(oldest);
      }
    }
  }

  async snapshot() {
    const s = this.getSettings();
    if (s.dataSource === 'database') return this.fallback(null);
    if (!this.client.serverRunning()) {
      const fs = require('fs');
      if (fs.existsSync(this.client.userdata)) return this.fallback({ code: 'not-running', text: 'T3 Code is not running, so linked machines are hidden.' });
      const app = this.getSettings().t3App;
      return app && fs.existsSync(app)
        ? this.fallback({ code: 'not-started', text: 'T3 Code is installed but has not run yet. Open it once; T3 Pet then connects by itself.' })
        : this.fallback({ code: 'not-installed', text: 'T3 Code is not set up on this computer yet. Install it and open it once; T3 Pet then connects by itself.' });
    }
    const handleLocalMcpError = (e) => {
      if (
        e && TRANSIENT_MCP_CODES.has(e.code) &&
        this.last && this.last.source === 'mcp' &&
        (Date.now() - watcher.parseTs(this.last.at)) < 15_000 &&
        this.transientMcpFails < 1
      ) {
        this.transientMcpFails++;
        this.log(`Transient MCP error (${e.code}); keeping last snapshot briefly: ${e.message}`);
        return { ...this.last, at: new Date().toISOString() };
      }
      this.transientMcpFails = 0;
      return this.fallback(problemFrom(e));
    };

    let envs;
    try {
      envs = await this.environments();
    } catch (e) {
      return handleLocalMcpError(e);
    }
    const local = { id: envs.localId, label: os.hostname(), isLocal: true, status: 'reachable', access: 'full-access' };
    const environments = [local, ...envs.links.map(l => ({ ...l, isLocal: false }))];
    const envById = new Map(environments.map(e => [e.id, e]));

    const lists = [];
    let localThreads;
    try {
      localThreads = await this.listThreads(local.id, true);
      lists.push({ env: local, threads: localThreads, stale: false });
    } catch (e) {
      return handleLocalMcpError(e);
    }
    this.transientMcpFails = 0;

    const remoteEvery = Math.max(5e3, s.remotePollMs || 10e3);
    // Record errors on the same objects that the snapshot publishes, so Settings and the notification
    // logic both see an unreachable machine as unreachable.
    await Promise.all(environments.slice(1).map(async env => {
      const link = env;
      const c = this.remote.get(link.id);
      const now = Date.now();
      const cacheAgeTs = c ? (c.at > 0 ? c.at : (c.fetchedAt || 0)) : 0;
      const cacheFreshEnough = !!(c && Array.isArray(c.threads) && cacheAgeTs > 0 && (now - cacheAgeTs <= REMOTE_STALE_MAX_MS));

      if (link.status !== 'reachable') {
        env.error = link.lastError || link.status;
        if (cacheFreshEnough) lists.push({ env, threads: c.threads, stale: true });
        return;
      }
      if (c && c.retryAfter && now < c.retryAfter) {
        env.error = c.lastError || 'unreachable';
        if (cacheFreshEnough) {
          env.cached = true;
          lists.push({ env, threads: c.threads, stale: true });
        }
        return;
      }
      if (c && c.at > 0 && now - c.at < remoteEvery && Array.isArray(c.threads)) {
        lists.push({ env, threads: c.threads, stale: false });
        return;
      }
      const startGen = this.remoteGen;
      try {
        const threads = await this.listThreads(link.id, false);
        const ts = Date.now();
        if (this.remoteGen === startGen) {
          this.remote.set(link.id, { at: ts, fetchedAt: ts, retryAfter: 0, failCount: 0, lastError: null, threads, gen: startGen });
        }
        lists.push({ env, threads, stale: false });
      } catch (e) {
        const failNow = Date.now();
        const failCount = ((c && c.failCount) || 0) + 1;
        const retryAfter = failNow + Math.min(60_000, 10_000 * failCount);
        const keepCache = !!(c && Array.isArray(c.threads) && cacheAgeTs > 0 && (failNow - cacheAgeTs <= REMOTE_STALE_MAX_MS));
        env.error = e.message;
        if (this.remoteGen === startGen) {
          this.remote.set(link.id, {
            at: keepCache ? cacheAgeTs : 0,
            fetchedAt: keepCache ? cacheAgeTs : 0,
            retryAfter,
            failCount,
            lastError: e.message,
            threads: keepCache ? c.threads : null,
            gen: startGen,
          });
        }
        // A failed request on a reachable link: keep its threads (if fresh enough) and count it as still seen,
        // so real changes after the hiccup still alert. (An expired link above does not count as seen.)
        if (keepCache) {
          env.cached = true;
          lists.push({ env, threads: c.threads, stale: true });
        }
      }
    }));

    const since = Date.now() - (s.lookbackHours || 72) * 3600e3;
    const localThreadIds = (localThreads || []).map(raw => raw && raw.threadId).filter(Boolean);
    let visits = null;
    if (s.preciseLocalUnread !== false) {
      const freshVisits = watcher.readLocalVisits(s.t3DbPath, localThreadIds);
      if (freshVisits !== null) {
        this.lastLocalVisits = freshVisits;
        visits = freshVisits;
      } else {
        visits = this.lastLocalVisits;
      }
    }

    const candidates = [];
    for (const { env, threads, stale } of lists) {
      if (!stale && !this.firstSeen.has(env.id)) this.firstSeen.set(env.id, Date.now());
      for (const raw of threads) {
        const t = this.normalize(raw, env);
        t.stale = !!stale;
        if (t.child || t.snoozed) continue;
        if (t.projectId) {
          const pk = `${env.id}/${t.projectId}`;
          const ts = watcher.parseTs(t.updatedAt);
          if (ts > (this.recentProjectTs.get(pk) || 0)) this.recentProjectTs.set(pk, ts);
        }
        const active = ACTIVE.has(t.status) || t.status === 'waiting';
        if (t.settled && !active) continue;
        if (!active && watcher.parseTs(t.updatedAt) < since) continue;
        candidates.push(t);
      }
    }

    // Schedules and mutes come first, so muted threads can't use up the detail reads below.
    // A machine that is down keeps its last known schedules while its cached threads still show.
    const scheds = new Map();
    for (const env of environments) {
      const k = env.isLocal ? 'local' : env.id;
      if (isEnvHealthy(env)) {
        const res = await this.scheduleList(env.id, env.isLocal);
        if (res && res.tasks !== null) scheds.set(env.id, res.tasks);
      } else {
        const c = this.schedules.get(k);
        if (c && c.valid && Array.isArray(c.tasks)) scheds.set(env.id, c.tasks);
      }
    }
    const muted = mutedSets(s);
    for (const t of candidates) {
      const list = scheds.get(t.envId) || [];
      // Its schedule: the schedule's own (bound) thread first; else, for a schedule that starts a new thread
      // per run, a thread an agent made in the schedule's project with the schedule's title (never one the
      // user started by hand).
      const sc = list.find(x => x.boundThreadId === t.id)
        || (!t.byUser ? list.find(x => !x.boundThreadId && x.projectId === t.projectId && x.title === t.title) : null);
      const known = sc ? { scheduleKey: `${t.envId}/${sc.scheduledTaskId}`, scheduleTitle: sc.title || 'Scheduled task' } : (scheds.has(t.envId) ? null : this.scheduleOf.get(t.key));
      if (known) { Object.assign(t, known); this.scheduleOf.set(t.key, known); } else if (scheds.has(t.envId)) this.scheduleOf.delete(t.key);
      t.projectKey = t.projectId ? `${t.envId}/${t.projectId}` : null;
      t.mutedBy = t.scheduleKey && muted.schedules.has(t.scheduleKey)
        ? 'schedule'
        : (t.projectKey && muted.projects.has(t.projectKey) ? 'project' : null);
      t.muted = !!t.mutedBy;
    }

    // Read the threads that matter, unmuted and newest first, a few per poll. Never read child or delegated
    // threads: T3 marks a child's final result as delivered when it is read.
    let budget = MAX_READS_PER_POLL;
    const ordered = [...candidates].sort((a, b) => (a.muted - b.muted) || (watcher.parseTs(b.updatedAt) - watcher.parseTs(a.updatedAt)));
    for (const t of ordered) {
      if (budget <= 0) break;
      if (t.stale || t.child || t.delegated || /^thread:(subagent|delegated-task)/.test(String(t.id || ''))) continue;
      const env = envById.get(t.envId);
      if (!isEnvHealthy(env)) continue;
      const c = this.reads.get(t.key);
      if (isReadFresh(c, t)) continue;
      let fetched = false;
      try {
        const res = await this.readThread(t);
        fetched = !!(res && res !== c);
      } catch (e) {
        fetched = true;
        this.log(`Could not read "${t.title}": ${e.message}`);
      }
      if (fetched) budget--;
    }

    const names = new Map();
    for (const env of environments) {
      const k = env.isLocal ? 'local' : env.id;
      if (isEnvHealthy(env)) {
        names.set(env.id, await this.projectNames(env.id, env.isLocal).catch(() => (this.projects.get(k) && this.projects.get(k).names) || new Map()));
      } else if (this.projects.has(k)) {
        names.set(env.id, this.projects.get(k).names);
      }
    }
    const out = [];
    for (const t of candidates) {
      const r = this.reads.get(t.key);
      const readData = r || {};
      if (readData.completedAt && readData.runId === t.runId) t.completedAt = readData.completedAt;
      // Not read yet on a freshly-healthy machine: its state (for example "waiting" or "needs a reply")
      // is still a guess, so the first read must not count as a change worth a notification.
      const hasRead = !!(r && r.runId === t.runId && r.status === t.status);
      if (!t.delegated && !hasRead && !this.seenHealthyEnvs.has(t.envId) && isEnvHealthy(envById.get(t.envId))) {
        this.provisionalKeys.add(t.key);
      } else if (hasRead) {
        this.provisionalKeys.delete(t.key);
      }
      t.provisional = !t.delegated && !hasRead && this.provisionalKeys.has(t.key);
      const visitedAt = t.isLocal && visits ? (visits.get(t.id) || '') : undefined;
      let { state, detail } = deriveState(t, { ...readData, visitedAt });
      // Hidden in the pet: stays quiet until the thread starts a new run or changes status.
      if (this.dismissed.get(t.key) === `${t.runId}|${t.status}`) state = 'idle';
      out.push({
        ...t,
        state,
        detail,
        project: (names.get(t.envId) || new Map()).get(t.projectId) || '',
        completedAt: t.completedAt || null,
      });
    }
    const rank = { waiting: 0, 'needs-reply': 1, failed: 2, limited: 3, running: 4, stale: 5, done: 6, stopped: 7, idle: 8 };
    out.sort((a, b) => (rank[a.state] - rank[b.state]) || (watcher.parseTs(b.updatedAt) - watcher.parseTs(a.updatedAt)));
    // Lists for Settings > Muted: every schedule, and every project that has recent threads or a schedule.
    const envLabel = id => (environments.find(e => e.id === id) || {}).label || id;
    const schedules = [];
    const projects = new Map();
    for (const [envId, list] of scheds) {
      for (const x of list) {
        const project = (names.get(envId) || new Map()).get(x.projectId) || '';
        schedules.push({ key: `${envId}/${x.scheduledTaskId}`, title: x.title || 'Scheduled task', everyMs: x.schedule && x.schedule.everyMs, enabled: x.enabled !== false, project, envLabel: envLabel(envId) });
        if (x.projectId) projects.set(`${envId}/${x.projectId}`, { key: `${envId}/${x.projectId}`, name: project || 'Untitled project', envLabel: envLabel(envId) });
      }
    }
    for (const t of out) if (t.projectId && t.projectKey) projects.set(t.projectKey, { key: t.projectKey, name: t.project || 'Untitled project', envLabel: t.envLabel });

    this.seenHealthyEnvs = new Set(environments.filter(e => isEnvHealthy(e) || e.cached).map(e => e.id));
    const candidateKeys = new Set(candidates.map(t => t.key));
    const envIds = new Set(environments.map(e => e.id));
    this.pruneCaches(candidateKeys, envIds);

    this.last = {
      ok: true, source: 'mcp', serverAlive: true, threads: out, counts: countStates(out), at: new Date().toISOString(),
      schedules, projects: [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)),
      environments: environments.map(e => ({
        id: e.id,
        label: e.label,
        isLocal: e.isLocal,
        status: e.error ? 'error' : e.status,
        access: e.isLocal ? 'full-access' : (e.access || null),
        error: e.error || null,
        cached: !!e.cached,
      })),
    };
    return this.last;
  }

  /** "Check again": ask every linked machine on the next poll instead of waiting for its interval. */
  refreshRemotes() {
    this.remoteGen++;
    for (const c of this.remote.values()) { c.at = 0; c.retryAfter = 0; }
    for (const c of this.schedules.values()) { c.at = 0; c.retryAfter = 0; }
    for (const c of this.projects.values()) c.at = 0;
    this.envsAt = 0; // also ask T3 again for its list of linked machines (new or recovered links)
    this.transientMcpFails = 0;
  }

  /** This computer's T3 database only. `problem` ({ code, text }) says why, or null when the user chose it. */
  fallback(problem) {
    this.seenHealthyEnvs.clear();
    this.provisionalKeys.clear();
    const s = this.getSettings();
    const snap = watcher.readSnapshot({ dbPath: s.t3DbPath, lookbackHours: s.lookbackHours });
    const envId = (() => { try { return require('fs').readFileSync(require('path').join(watcher.T3_DIR, 'environment-id'), 'utf8').trim(); } catch { return 'local'; } })();
    const host = os.hostname();
    const muted = mutedSets(s);
    const projects = new Map();
    for (const t of snap.threads || []) {
      Object.assign(t, { key: `${envId}/${t.id}`, envId, envLabel: host, isLocal: true });
      t.projectKey = t.projectId ? `${envId}/${t.projectId}` : null;
      Object.assign(t, this.scheduleOf.get(`${envId}/${t.id}`) || {}); // schedule matches seen while T3 ran
      t.mutedBy = t.scheduleKey && muted.schedules.has(t.scheduleKey)
        ? 'schedule'
        : (t.projectKey && muted.projects.has(t.projectKey) ? 'project' : null);
      t.muted = !!t.mutedBy;
      if (this.dismissed.get(t.key) === `${t.runId}|${t.status}`) t.state = 'idle';
      if (t.projectId && t.projectKey) {
        projects.set(t.projectKey, { key: t.projectKey, name: t.project || 'Untitled project', envLabel: host });
      }
    }
    if (snap.ok) {
      const rank = { waiting: 0, 'needs-reply': 1, failed: 2, limited: 3, running: 4, stale: 5, done: 6, stopped: 7, idle: 8 };
      snap.threads.sort((a, b) => (rank[a.state] - rank[b.state]) || (watcher.parseTs(b.updatedAt) - watcher.parseTs(a.updatedAt)));
      snap.counts = countStates(snap.threads);
    }
    snap.projects = [...projects.values()].sort((a, b) => a.name.localeCompare(b.name));
    snap.schedules = [];
    snap.source = 'database';
    snap.notice = problem ? `${problem.text} Showing this computer's threads only.` : 'Showing this computer only';
    snap.problem = problem || null;
    const quiet = problem && ['not-installed', 'not-started'].includes(problem.code); // no database yet is expected
    snap.environments = [{ id: envId, label: host, isLocal: true, ...(snap.ok || quiet ? { status: 'reachable' } : { status: 'error', error: snap.error }) }];
    this.last = snap;
    return snap;
  }

  /** Thread actions. Allowed: settle, unsettle, mark_unread, snooze, pin, unpin, dismiss. */
  async act(key, action) {
    const ALLOWED = ['settle', 'unsettle', 'mark_unread', 'snooze', 'pin', 'unpin', 'dismiss'];
    if (!ALLOWED.includes(action)) throw new Error('Unknown action');
    const t = this.last && this.last.threads.find(x => x.key === key);
    if (!t) throw new Error('That thread is no longer listed.');
    if (action === 'dismiss') {
      this.dismissed.set(key, `${t.runId}|${t.status}`);
      return { ok: true };
    }
    const args = { threadId: t.id, action, ...(t.isLocal ? {} : { environmentId: t.envId }) };
    if (action === 'snooze') args.snoozedUntil = new Date(Date.now() + 3600e3).toISOString();
    try {
      await this.client.call('t3_thread_organize', args, 'actions');
    } catch (e) {
      const linkErr = parseEnvLinkAccessError(e.message, {
        envLabel: t.envLabel,
        envAccess: t.envAccess,
        threadRuntimeMode: t.runtimeMode,
      });
      if (/no completed run/i.test(e.message)) {
        e.message = "This thread hasn't finished a run yet, so it can't be marked unread or settled.";
      } else if (linkErr || (!t.isLocal && t.linkAccessLimited && (e.toolCode === 'runtime_mode_escalation_denied' || /escalation|above/i.test(e.message)))) {
        this.envsAt = 0;
        const envLabel = (linkErr && linkErr.envLabel) || t.envLabel || 'that machine';
        const linkAccess = (linkErr && linkErr.linkAccess) || t.envAccess || 'limited';
        const threadMode = (linkErr && linkErr.threadMode) || t.runtimeMode || null;
        e.code = 'link_access_denied';
        e.envLabel = envLabel;
        e.linkAccess = linkAccess;
        e.threadMode = threadMode;
        e.message = threadMode
          ? `${envLabel} is linked with ${linkAccess} access, below this ${threadMode} thread. Re-link with Full access in T3 Code, or open it there.`
          : `${envLabel} is linked with ${linkAccess} access. Re-link with Full access in T3 Code, or open this thread there.`;
      } else if (/escalation|above this caller/i.test(e.message) || e.toolCode === 'runtime_mode_escalation_denied') {
        e.message = 'T3 refused: the pet’s sign-in has a lower access level than this thread. Turn thread actions off and on again in Settings.';
      }
      throw e;
    }
    if (action === 'mark_unread') this.dismissed.delete(key);
    this.remoteGen++;
    if (this.remote.has(t.envId)) {
      const rc = this.remote.get(t.envId);
      rc.at = 0; // refresh that machine on the next poll
      rc.retryAfter = 0;
    }
    return { ok: true };
  }
}

module.exports = {
  TaskSource,
  deriveState,
  accessRank,
  isLinkAccessLimited,
  parseEnvLinkAccessError,
};
