// Minimal client for `codex app-server` (JSON-RPC over stdio, one JSON message per line).
// The built-in image_gen tool is only offered to app-server clients (as T3 and the Codex app use),
// not to `codex exec`, so the pet builder drives Codex this way.
const { spawn } = require('child_process');
const readline = require('readline');
const { StringDecoder } = require('string_decoder');
const { IS_WIN, killTree, resolveCodexCommand } = require('./platform');

const ALLOWED_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const ALLOWED_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'TMP', 'TMPDIR', 'TEMP', 'CODEX_HOME', 'LANG', 'LC_ALL',
  'SystemRoot', 'COMSPEC', 'PATHEXT', 'WINDIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
];
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const MAX_AGENT_MESSAGES = 200;
const MAX_AGENT_MESSAGE_CHARS = 64 * 1024;
const MAX_OTHER_ITEMS = 200;

const ALLOWED_ENV_KEYS_UPPER = new Set(ALLOWED_ENV_KEYS.map(k => k.toUpperCase()));

function buildMinimalEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value !== undefined && ALLOWED_ENV_KEYS_UPPER.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

class CodexAppServer {
  constructor({ codexCmd = 'codex', onLog = () => {}, onEvent = () => {} } = {}) {
    this.codexCmd = codexCmd;
    this.onLog = onLog;
    this.onEvent = onEvent;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    this.closed = false;
    this.child = null;
    this.rl = null;
  }

  start() {
    this.closed = false;
    const { cmd, args, env: extraEnv } = resolveCodexCommand(this.codexCmd);
    this.child = spawn(cmd, args, {
      shell: false,
      detached: !IS_WIN,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...buildMinimalEnv(), ...(extraEnv || {}) },
    });
    this.child.on('error', e => this.failAll(e));
    this.child.on('close', code => this.failAll(new Error(`codex app-server exited (${code})`)));
    this.child.stdin.on('error', () => {});
    const stderrDecoder = new StringDecoder('utf8');
    const logStderr = chunk => {
      const s = chunk.trim();
      if (s) this.onLog('[codex] ' + s.slice(0, 400));
    };
    this.child.stderr.on('data', d => logStderr(stderrDecoder.write(d)));
    this.child.stderr.on('end', () => logStderr(stderrDecoder.end()));
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on('line', line => this.onLine(line));
  }

  failAll(err) {
    this.closed = true;
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const w of this.waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters = [];
  }

  onLine(line) {
    if (typeof line !== 'string') return;
    if (line.length > MAX_LINE_LENGTH) {
      this.onLog(`[codex] skipping oversized JSON-RPC line (${line.length} chars)`);
      return;
    }
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.id != null && (msg.result !== undefined || msg.error)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id != null && msg.method) {
      // Server-to-client request (approvals, user input). We run with approvalPolicy "never",
      // so these should not arrive; reply immediately so the turn cannot hang.
      const isApproval = typeof msg.method === 'string' && /approval/i.test(msg.method);
      this.onLog(`[codex] server request ${msg.method}: ${isApproval ? 'declining' : 'unsupported'}`);
      try {
        if (isApproval) {
          this.write({ id: msg.id, result: { decision: 'decline' } });
        } else {
          this.write({ id: msg.id, error: { code: -32601, message: 'Method not supported by non-interactive client' } });
        }
      } catch (e) {
        this.onLog(`[codex] failed to reply to server request ${msg.method}: ${e.message}`);
      }
      return;
    }
    if (msg.method) {
      this.onEvent(msg);
      for (const w of [...this.waiters]) {
        if (w.match(msg)) {
          const idx = this.waiters.indexOf(w);
          if (idx >= 0) this.waiters.splice(idx, 1);
          if (w.timer) { clearTimeout(w.timer); w.timer = null; }
          w.resolve(msg);
        }
      }
    }
  }

  write(obj) {
    if (this.closed || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('codex app-server is not running');
    }
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 60e3) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        reject(new Error(`Codex request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (e) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  notify(method, params) {
    this.write(params === undefined ? { method } : { method, params });
  }

  waitFor(match, timeoutMs) {
    if (this.closed) {
      const p = Promise.reject(new Error('codex app-server is not running'));
      p.cancel = () => {};
      return p;
    }
    let cancel = () => {};
    const promise = new Promise((resolve, reject) => {
      const w = { match, resolve, reject, timer: null };
      cancel = () => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        if (w.timer) { clearTimeout(w.timer); w.timer = null; }
      };
      if (timeoutMs) {
        w.timer = setTimeout(() => {
          const i = this.waiters.indexOf(w);
          if (i >= 0) {
            this.waiters.splice(i, 1);
            w.timer = null;
            reject(new Error('Timed out waiting for Codex'));
          }
        }, timeoutMs);
      }
      this.waiters.push(w);
    });
    promise.cancel = cancel;
    return promise;
  }

  async init() {
    this.start();
    await this.request('initialize', { clientInfo: { name: 't3-pet', title: 'T3 Pet', version: '0.1.0' } });
    this.notify('initialized');
  }

  /** Run one turn to completion. Returns { threadId, turn, items } where items are bounded completed thread items. */
  async runTurn({ cwd, model, text, timeoutMs = 60 * 60e3, sandbox = 'workspace-write', approvalPolicy = 'never' }) {
    const safeSandbox = ALLOWED_SANDBOXES.has(sandbox) ? sandbox : 'workspace-write';
    const params = { cwd, approvalPolicy: approvalPolicy || 'never', sandbox: safeSandbox };
    if (model) params.model = model;
    let started;
    try {
      started = await this.request('thread/start', params);
    } catch (e) {
      // The configured default model can be refused for some sign-ins: try the account's listed models.
      if (model) throw e;
      started = null;
      for (const m of await this.listModels()) {
        try {
          started = await this.request('thread/start', { ...params, model: m });
          this.onLog(`[codex] using model ${m}`);
          break;
        } catch {}
      }
      if (!started) throw e;
    }
    const threadId = (started.thread && started.thread.id) || started.threadId;
    if (!threadId) throw new Error('Codex thread/start did not return a threadId');

    const items = [];
    let agentMsgCount = 0;
    let otherItemCount = 0;
    const prevOnEvent = this.onEvent;
    let done = null;
    try {
      this.onEvent = msg => {
        if (msg.method === 'item/completed' && msg.params && msg.params.threadId === threadId) {
          const item = msg.params.item;
          if (item && typeof item === 'object') {
            if (item.type === 'agentMessage') {
              const boundedText = typeof item.text === 'string'
                ? item.text.slice(0, MAX_AGENT_MESSAGE_CHARS)
                : '';
              if (agentMsgCount >= MAX_AGENT_MESSAGES) {
                const idx = items.findIndex(i => i.type === 'agentMessage');
                if (idx >= 0) { items.splice(idx, 1); agentMsgCount--; }
              }
              items.push({ type: 'agentMessage', text: boundedText });
              agentMsgCount++;
            } else if (typeof item.type === 'string') {
              if (otherItemCount >= MAX_OTHER_ITEMS) {
                const idx = items.findIndex(i => i.type !== 'agentMessage');
                if (idx >= 0) { items.splice(idx, 1); otherItemCount--; }
              }
              items.push({ type: item.type });
              otherItemCount++;
            }
          }
        }
        prevOnEvent(msg);
      };
      done = this.waitFor(m => m.method === 'turn/completed' && m.params && m.params.threadId === threadId, timeoutMs);
      done.catch(() => {});
      await this.request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
      const fin = await done;
      return { threadId, turn: fin.params.turn, items };
    } finally {
      if (done && typeof done.cancel === 'function') done.cancel();
      this.onEvent = prevOnEvent;
    }
  }

  /** Model ids this account can use, default first (from `model/list`). */
  async listModels() {
    try {
      const r = await this.request('model/list', {});
      const arr = (r && (r.data || r.models || r.items)) || (Array.isArray(r) ? r : []);
      const usable = arr.filter(m => !m.hidden && m.visibility !== 'hide');
      usable.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
      return usable.map(m => m.model || m.id || m.slug).filter(Boolean);
    } catch {
      return [];
    }
  }

  stop() {
    this.closed = true;
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    if (this.child) {
      try { this.child.stdin.end(); } catch {}
      killTree(this.child);
    }
    this.failAll(new Error('Cancelled.'));
  }
}

module.exports = { CodexAppServer, buildMinimalEnv };
