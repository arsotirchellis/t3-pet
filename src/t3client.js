// Talks to the running T3 Code server through its official MCP endpoint (the same tools T3's own
// `t3 thread` CLI uses). Two credentials, both visible and revocable in T3 → Settings → Sharing & access:
//   - read:    a read-only MCP client session issued by the owner CLI (`t3 auth session issue`).
//   - actions: an optional full-access MCP sign-in (OAuth), approved with a one-time approval code that
//              the owner CLI can mint. Needed for settle / mark unread / snooze, because T3 only lets a
//              caller organize threads that run at or below the caller's own access level.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { IS_WIN, killTree } = require('./platform');

const VERSION = require('../package.json').version;
const READ_LABEL = 'T3 Pet (read-only)';
const ACTIONS_LABEL = 'T3 Pet (actions)';
const VOICE_LABEL = 'T3 Pet (voice)';
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const WIN_SHELL_UNSAFE_RE = /["\r\n\0%&|<>^!]/;
const MAX_CLI_BYTES = 2 * 1024 * 1024;
const MAX_HTTP_BYTES = 8 * 1024 * 1024;

function t3Home() {
  return process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
}

class McpError extends Error {
  constructor(message, { status, code, toolCode } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    if (toolCode !== undefined) this.toolCode = toolCode;
  }
}

function validateLocalOrigin(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('?') || raw.includes('#')) {
    throw new McpError('T3 server origin is not a valid local address', { code: 'bad_origin' });
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new McpError('T3 server origin is not a valid local address', { code: 'bad_origin' });
  }
  const valid = (u.protocol === 'http:' || u.protocol === 'https:')
    && LOCAL_HOSTS.has(u.hostname.toLowerCase())
    && !u.username
    && !u.password
    && u.pathname === '/'
    && !u.search
    && !u.hash;
  if (!valid) {
    throw new McpError('T3 server origin is not a valid local address', { code: 'bad_origin' });
  }
  return u.origin;
}

function isExpired(cred) {
  if (!cred || !cred.expiresAt) return false;
  const ts = Date.parse(cred.expiresAt);
  return Number.isFinite(ts) && ts <= Date.now();
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseSseJsonRpc(text, expectedId) {
  let fallbackError = null;
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const rest = line.slice(5);
        dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
      }
    }
    if (!dataLines.length) continue;
    const obj = parseJsonObject(dataLines.join('\n'));
    if (!obj) continue;
    if (obj.id === expectedId) return obj;
    if (!fallbackError && obj.error) fallbackError = obj;
  }
  return fallbackError;
}

async function fetchBoundedText(url, opts = {}, { timeoutMs = 30000, maxBytes = MAX_HTTP_BYTES, signal = null } = {}) {
  const ctl = new AbortController();
  const onExternalAbort = () => ctl.abort(signal && signal.reason);
  if (signal) {
    if (signal.aborted) {
      throw new McpError('Request cancelled', { code: 'aborted' });
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, redirect: 'error', signal: ctl.signal });
    const contentLength = res.headers && typeof res.headers.get === 'function'
      ? Number(res.headers.get('content-length'))
      : NaN;
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      ctl.abort();
      if (res.body && typeof res.body.cancel === 'function') {
        try { await res.body.cancel(); } catch {}
      }
      throw new McpError(`T3 reply exceeded ${maxBytes} bytes`, { status: res.status, code: 'bad_reply' });
    }
    let text = '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            ctl.abort();
            try { await reader.cancel(); } catch {}
            throw new McpError(`T3 reply exceeded ${maxBytes} bytes`, { status: res.status, code: 'bad_reply' });
          }
          text += decoder.decode(chunk, { stream: true });
        }
        text += decoder.decode();
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new McpError(`T3 reply exceeded ${maxBytes} bytes`, { status: res.status, code: 'bad_reply' });
      }
    }
    return { res, text };
  } catch (e) {
    if (e instanceof McpError) throw e;
    if (signal && signal.aborted) throw new McpError('Request cancelled', { code: 'aborted' });
    throw new McpError('T3 is not reachable: ' + (e && e.message ? e.message : String(e)), { code: 'unreachable' });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

function isExistingFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function findNodeExe(preferDir) {
  if (preferDir) {
    const sibling = path.join(preferDir, 'node.exe');
    if (isExistingFile(sibling)) return { cmd: sibling, env: null };
  }
  const pathDirs = String(process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map(d => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'node.exe');
    if (isExistingFile(candidate)) return { cmd: candidate, env: null };
  }
  // Packaged Electron builds disable the runAsNode fuse (ELECTRON_RUN_AS_NODE=1 is ignored),
  // so never fall back to process.execPath when running inside a packaged Electron binary.
  if (process.versions && process.versions.electron && !process.defaultApp) return null;
  return {
    cmd: process.execPath,
    env: process.versions && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : null,
  };
}

function unwrapWindowsCmd(cmdPath, args) {
  if (typeof cmdPath !== 'string' || !cmdPath.toLowerCase().endsWith('.cmd')) return null;
  let body;
  try { body = fs.readFileSync(cmdPath, 'utf8'); } catch { return null; }
  const dir = path.dirname(cmdPath);

  const jsMatch = body.match(/"(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:[cm]?js))"/i)
    || body.match(/(?:%dp0%|%~dp0)[\\/]?([^\s"\r\n]+\.(?:[cm]?js))/i);
  if (jsMatch) {
    const scriptPath = path.resolve(dir, jsMatch[1]);
    if (!/[\x00-\x1F\x7F]/.test(scriptPath) && isExistingFile(scriptPath)) {
      const node = findNodeExe(dir);
      if (node) {
        return {
          cmd: node.cmd,
          args: [scriptPath, ...args],
          ...(node.env ? { env: { ...process.env, ...node.env } } : {}),
        };
      }
    }
  }

  const exeMatch = body.match(/"(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.exe)"\s+%\*/i)
    || body.match(/(?:%dp0%|%~dp0)[\\/]?([^\s"\r\n]+\.exe)\s+%\*/i);
  if (exeMatch) {
    const exePath = path.resolve(dir, exeMatch[1]);
    if (!/[\x00-\x1F\x7F]/.test(exePath) && isExistingFile(exePath)) {
      return { cmd: exePath, args: [...args] };
    }
  }

  return null;
}

function buildWindowsCmdLine(cmdPath, args) {
  if (typeof cmdPath !== 'string' || !cmdPath || WIN_SHELL_UNSAFE_RE.test(cmdPath)) {
    throw new Error('Refusing to invoke unsafe Windows CLI path');
  }
  for (const a of args) {
    if (WIN_SHELL_UNSAFE_RE.test(a)) {
      throw new Error('Refusing to pass unsafe character to Windows shell');
    }
  }
  const quote = a => (a === '' || /[\s()]/.test(a) ? `"${a}"` : a);
  return [quote(cmdPath), ...args.map(quote)].join(' ');
}

/** One MCP (streamable HTTP) session for one bearer token. */
class McpSession {
  constructor(getOrigin, token) {
    this.getOrigin = getOrigin;
    this.token = token;
    this.sessionId = null;
    this.nextId = 1;
    this.ready = null;
  }

  async post(body, { omitSessionId = false } = {}) {
    let url;
    try {
      const origin = validateLocalOrigin(this.getOrigin());
      url = new URL('/mcp', origin);
    } catch (e) {
      if (e instanceof McpError) throw e;
      throw new McpError('T3 is not reachable: ' + (e && e.message ? e.message : String(e)), { code: 'unreachable' });
    }
    const headers = { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (!omitSessionId && this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const { res, text } = await fetchBoundedText(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status === 401) throw new McpError('T3 refused the credential', { status: 401, code: 'unauthorized' });
    if (res.status === 403) throw new McpError('T3 refused permission for this request', { status: 403, code: 'forbidden' });
    const nextSessionId = res.headers && typeof res.headers.get === 'function' ? res.headers.get('mcp-session-id') : null;
    if (res.ok && nextSessionId) this.sessionId = nextSessionId;
    if (body.id === undefined) {
      if (!res.ok) throw new McpError(`Unexpected reply from T3 (${res.status})`, { status: res.status, code: res.status === 404 ? 'session' : 'bad_reply' });
      return null;
    }
    const contentType = ((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').toLowerCase();
    const msg = contentType.includes('text/event-stream')
      ? parseSseJsonRpc(text, body.id)
      : parseJsonObject(text);
    if (!msg) {
      throw new McpError(`Unexpected reply from T3 (${res.status})`, { status: res.status, code: res.status === 404 ? 'session' : 'bad_reply' });
    }
    if (!res.ok && !msg.error) {
      throw new McpError(`Unexpected reply from T3 (${res.status})`, { status: res.status, code: res.status === 404 ? 'session' : 'bad_reply' });
    }
    if (msg.error) {
      throw new McpError((msg.error && msg.error.message) || 'MCP error', { status: res.status, code: res.status === 404 ? 'session' : 'rpc' });
    }
    return msg.result;
  }

  async init() {
    if (!this.ready) {
      this.ready = (async () => {
        await this.post(
          { jsonrpc: '2.0', id: this.nextId++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't3-pet', version: VERSION } } },
          { omitSessionId: true }
        );
        await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      })().catch(e => {
        this.ready = null;
        this.sessionId = null;
        throw e;
      });
    }
    return this.ready;
  }

  async callTool(name, args) {
    await this.init();
    const usedSessionId = this.sessionId;
    let result;
    try {
      result = await this.post({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/call', params: { name, arguments: args } });
    } catch (e) {
      if (e.code === 'session') { // session expired on the server: start a new one once
        if (this.sessionId === usedSessionId) {
          this.sessionId = null;
          this.ready = null;
        }
        await this.init();
        result = await this.post({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/call', params: { name, arguments: args } });
      } else throw e;
    }
    const text = (result && Array.isArray(result.content) ? result.content : []).map(c => (c && c.text) || '').join('');
    let data;
    try { data = JSON.parse(text); } catch { data = { text }; }
    if (data && data._tag === 'OrchestratorMcpFailure') {
      throw new McpError(data.message || data.code || 'tool error', { code: 'tool', toolCode: data.code });
    }
    if (result && result.isError) throw new McpError(text.slice(0, 300) || 'tool error', { code: 'tool' });
    return data;
  }
}

class T3Client {
  /**
   * @param {object} o
   * @param {(name: string) => object|null} o.loadSecret   returns a stored credential object or null
   * @param {(name: string, value: object|null) => void} o.saveSecret
   * @param {(line: string) => void} [o.log]
   * @param {string} [o.readTtl]
   * @param {string} [o.readLabel]
   * @param {string} [o.actionsLabel]
   * @param {string} [o.voiceLabel]
   */
  constructor({ loadSecret, saveSecret, log = () => {}, readTtl = '30d', readLabel = READ_LABEL, actionsLabel = ACTIONS_LABEL, voiceLabel = VOICE_LABEL }) {
    if (typeof readTtl !== 'string' || !readTtl.trim() || /[\0\r\n]/.test(readTtl)) {
      throw new Error('Invalid T3Client readTtl');
    }
    if (typeof readLabel !== 'string' || !readLabel.trim() || /[\0\r\n]/.test(readLabel)) {
      throw new Error('Invalid T3Client readLabel');
    }
    if (typeof actionsLabel !== 'string' || !actionsLabel.trim() || /[\0\r\n]/.test(actionsLabel)) {
      throw new Error('Invalid T3Client actionsLabel');
    }
    if (typeof voiceLabel !== 'string' || !voiceLabel.trim() || /[\0\r\n]/.test(voiceLabel)) {
      throw new Error('Invalid T3Client voiceLabel');
    }
    this.loadSecret = loadSecret;
    this.saveSecret = saveSecret;
    this.log = log;
    this.readTtl = readTtl.trim();
    this.readLabel = readLabel.trim();
    this.actionsLabel = actionsLabel.trim();
    this.voiceLabel = voiceLabel.trim();
    this.home = t3Home();
    this.sessions = {};
    this.lastIssueAttempt = 0;
    this.lastIssueError = null;
    this.issuingRead = null;
    this.enablingActions = null;
    this.activeSetupSessionId = null;
    this.voiceCred = null;
    this.issuingVoice = null;
  }

  get activeVoiceSessionId() {
    return (this.voiceCred && this.voiceCred.sessionId) || null;
  }

  /** Forget the 60-second wait between token requests (the user clicked "Check again"). */
  resetBackoff() {
    this.lastIssueAttempt = 0;
  }

  get userdata() { return path.join(this.home, 'userdata'); }
  get cliPath() { return path.join(this.home, 'bin', IS_WIN ? 't3.cmd' : 't3'); }

  origin() {
    const rt = JSON.parse(fs.readFileSync(path.join(this.userdata, 'server-runtime.json'), 'utf8'));
    return validateLocalOrigin(rt && rt.origin);
  }

  serverRunning() {
    try {
      const rt = JSON.parse(fs.readFileSync(path.join(this.userdata, 'server-runtime.json'), 'utf8'));
      if (!rt || !Number.isInteger(rt.pid) || rt.pid <= 0) return false;
      process.kill(rt.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  cliAvailable() {
    return fs.existsSync(this.cliPath);
  }

  /** Run the owner CLI (`t3 ...`). Resolves { code, stdout, stderr }. */
  cli(args, timeoutMs = 60000) {
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || /[\0\r\n]/.test(a))) {
      return Promise.reject(new Error('Invalid CLI arguments'));
    }
    let child;
    try {
      if (IS_WIN) {
        const direct = unwrapWindowsCmd(this.cliPath, args);
        if (direct) {
          child = spawn(direct.cmd, direct.args, {
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            ...(direct.env ? { env: direct.env } : {}),
          });
        } else {
          const cmdLine = buildWindowsCmdLine(this.cliPath, args);
          child = spawn(cmdLine, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        }
      } else {
        child = spawn(this.cliPath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    } catch (e) {
      return Promise.reject(e);
    }

    return new Promise((resolve, reject) => {
      const outChunks = [];
      const errChunks = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const killChild = () => {
        killTree(child);
        if (!IS_WIN && child.pid && child.exitCode === null && child.signalCode === null) {
          const forceKill = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch {}
          }, 2000);
          if (typeof forceKill.unref === 'function') forceKill.unref();
        }
      };

      const fail = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const timer = setTimeout(() => {
        killChild();
        fail(new Error('t3 CLI timed out'));
      }, timeoutMs);

      child.stdout.on('data', d => {
        if (settled) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        outBytes += buf.byteLength;
        if (outBytes > MAX_CLI_BYTES) {
          killChild();
          fail(new Error('t3 CLI stdout exceeded size limit'));
          return;
        }
        outChunks.push(buf);
      });

      child.stderr.on('data', d => {
        if (settled) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        errBytes += buf.byteLength;
        if (errBytes > MAX_CLI_BYTES) {
          killChild();
          fail(new Error('t3 CLI stderr exceeded size limit'));
          return;
        }
        errChunks.push(buf);
      });

      child.on('error', e => fail(e));
      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });
  }

  async issueSession(args) {
    const r = await this.cli(['auth', 'session', 'issue', ...args, '--json']);
    if (r.code !== 0) {
      const detail = (r.stderr || '').trim().slice(0, 200);
      throw new Error(`t3 auth session issue failed: ${detail || `exit ${r.code}`}`);
    }
    const j = parseJsonObject(r.stdout);
    if (!j || typeof j.token !== 'string' || j.token.length === 0) {
      throw new Error('t3 auth session issue returned an invalid session payload');
    }
    return { token: j.token, sessionId: j.sessionId || null, expiresAt: j.expiresAt || null };
  }

  async revokeSession(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return false;
    try {
      const r = await this.cli(['auth', 'session', 'revoke', sessionId]);
      return r.code === 0;
    } catch {
      return false;
    }
  }

  async listActionSessionIds() {
    const r = await this.cli(['auth', 'session', 'list', '--json']);
    if (!r || r.code !== 0) return null;
    let list;
    try {
      const j = JSON.parse(r.stdout);
      list = Array.isArray(j) ? j : (j && Array.isArray(j.sessions) ? j.sessions : null);
    } catch {
      return null;
    }
    if (!list) return null;
    const ids = [];
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const label = (s.client && s.client.label) || s.label;
      if (label === this.actionsLabel) ids.push(s.sessionId);
    }
    return ids;
  }

  cleanup() {
    const sid = this.activeSetupSessionId;
    this.activeSetupSessionId = null;
    const vsid = this.voiceCred && this.voiceCred.sessionId;
    this.voiceCred = null;
    const revokes = [];
    if (sid) revokes.push(this.revokeSession(sid));
    if (vsid && vsid !== sid) revokes.push(this.revokeSession(vsid));
    if (!revokes.length) return Promise.resolve(false);
    return Promise.allSettled(revokes).then(rs => rs.some(r => r.status === 'fulfilled' && r.value));
  }

  /**
   * Short-lived in-memory T3 session with `orchestration:operate` scope for T3's voice API
   * (`/api/voice/*` and `/ws/voice`). Issued lazily on first voice use and revoked on quit.
   */
  async voiceCredential({ forceNew = false } = {}) {
    if (!forceNew && this.voiceCred && this.voiceCred.token) {
      const exp = this.voiceCred.expiresAt ? Date.parse(this.voiceCred.expiresAt) : NaN;
      if (!Number.isFinite(exp) || exp > Date.now() + 5 * 60e3) {
        return this.voiceCred;
      }
    }
    if (this.issuingVoice) return this.issuingVoice;
    const p = (async () => {
      if (!this.cliAvailable()) {
        throw new McpError(`T3's command-line tool was not found at ${this.cliPath}. Restart or update T3 Code, then try again.`, { code: 'no_cli' });
      }
      const prev = this.voiceCred;
      const cred = await this.issueSession(['--scope', 'orchestration:operate', '--ttl', '4h', '--label', this.voiceLabel]);
      this.voiceCred = cred;
      if (prev && prev.sessionId && prev.sessionId !== cred.sessionId) {
        this.revokeSession(prev.sessionId).catch(() => {});
      }
      this.log('Issued a temporary voice transcription session for T3 Pet.');
      return cred;
    })().finally(() => {
      if (this.issuingVoice === p) this.issuingVoice = null;
    });
    this.issuingVoice = p;
    return p;
  }

  /** Call a local T3 Code HTTP endpoint under `/api/` using the voice session (retries once on 401). */
  async voiceFetch(pathname, { method = 'GET', headers = {}, body, timeoutMs = 30000, maxBytes = MAX_HTTP_BYTES, signal = null } = {}) {
    if (typeof pathname !== 'string' || !pathname.startsWith('/api/') || pathname.startsWith('//')) {
      throw new McpError('Invalid T3 voice endpoint path', { code: 'bad_request' });
    }
    let origin;
    try {
      origin = this.origin();
    } catch (e) {
      if (e instanceof McpError) throw e;
      throw new McpError('T3 Code is not running. Open T3 Code first.', { code: 'unreachable' });
    }
    const url = new URL(pathname, origin);
    if (url.origin !== origin) {
      throw new McpError('Invalid T3 voice endpoint URL', { code: 'bad_origin' });
    }

    const runOnce = async cred => {
      const reqHeaders = { ...headers, Authorization: `Bearer ${cred.token}` };
      const opts = { method, headers: reqHeaders };
      if (body !== undefined) opts.body = body;
      return fetchBoundedText(url, opts, { timeoutMs, maxBytes, signal });
    };

    let cred = await this.voiceCredential();
    let { res, text } = await runOnce(cred);
    if (res.status === 401) {
      if (this.voiceCred && this.voiceCred.token === cred.token) this.voiceCred = null;
      cred = await this.voiceCredential({ forceNew: true });
      ({ res, text } = await runOnce(cred));
    }
    if (res.status === 401) throw new McpError('T3 refused the voice session credential', { status: 401, code: 'unauthorized' });
    if (res.status === 403) throw new McpError('T3 refused permission for voice transcription', { status: 403, code: 'forbidden' });
    return { res, text, json: parseJsonObject(text) };
  }

  /** Request a one-time media WebSocket ticket and build the local `/ws/voice` WebSocket URL. */
  async voiceWebSocketUrl({ signal = null } = {}) {
    const { res, json, text } = await this.voiceFetch('/api/auth/websocket-ticket/media', {
      method: 'POST',
      timeoutMs: 15000,
      signal,
    });
    if (!res.ok || !json || typeof json.ticket !== 'string' || !json.ticket) {
      const msg = (json && json.message) || text.slice(0, 200) || `HTTP ${res.status}`;
      throw new McpError(`Could not open live transcription socket (${msg})`, { status: res.status, code: 'bad_reply' });
    }
    const origin = this.origin();
    const u = new URL('/ws/voice', origin);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.searchParams.set('wsTicket', json.ticket);
    return { url: u.toString(), origin };
  }

  /** Read-only MCP client session (subject "mcp-client" is what T3's MCP endpoint accepts). */
  async readCredential({ forceNew = false } = {}) {
    if (!forceNew) {
      let cred = this.loadSecret('read');
      const marginMs = /^[0-9]+(s|m)$/i.test(this.readTtl) ? 30e3 : 3600e3;
      if (cred && cred.expiresAt && Number.isFinite(Date.parse(cred.expiresAt)) && Date.parse(cred.expiresAt) < Date.now() + marginMs) cred = null;
      if (cred) return cred;
    }
    if (this.issuingRead) return this.issuingRead;
    // During the wait, repeat the last real reason (for example "CLI not found"), not a generic one.
    if (Date.now() - this.lastIssueAttempt < 60e3) throw this.lastIssueError || new McpError('Waiting before asking T3 for a new sign-in', { code: 'backoff' });
    const p = (async () => {
      this.lastIssueAttempt = Date.now();
      this.lastIssueError = null;
      let cred;
      try {
        if (!this.cliAvailable()) throw new McpError(`T3's command-line tool was not found at ${this.cliPath}. Restart or update T3 Code so it installs it, then click Check again.`, { code: 'no_cli' });
        cred = await this.issueSession(['--subject', 'mcp-client', '--scope', 'orchestration:read', '--ttl', this.readTtl, '--label', this.readLabel]);
      } catch (e) {
        this.lastIssueError = e;
        throw e;
      }
      const old = this.loadSecret('read');
      try {
        this.saveSecret('read', cred);
      } catch (e) {
        this.lastIssueError = e;
        await this.revokeSession(cred.sessionId);
        throw e;
      }
      if (old && old.sessionId && old.sessionId !== cred.sessionId) this.revokeSession(old.sessionId);
      this.log('Issued a read-only T3 session for T3 Pet.');
      return cred;
    })().finally(() => {
      if (this.issuingRead === p) this.issuingRead = null;
    });
    this.issuingRead = p;
    return p;
  }

  async session(kind) {
    const cred = kind === 'actions' ? this.loadSecret('actions') : await this.readCredential();
    if (!cred || (kind === 'actions' && isExpired(cred))) {
      throw new McpError('Thread actions are not enabled. Turn them on in Settings.', { code: 'actions_off' });
    }
    const s = this.sessions[kind];
    if (s && s.token === cred.token) return s;
    this.sessions[kind] = new McpSession(() => this.origin(), cred.token);
    return this.sessions[kind];
  }

  /** Call an MCP tool. kind 'read' (default) or 'actions'. Retries once with a fresh read token on 401. */
  async call(tool, args = {}, kind = 'read') {
    const s = await this.session(kind);
    const failedToken = s.token;
    try {
      return await s.callTool(tool, args);
    } catch (e) {
      if (e.code !== 'unauthorized') throw e;
      const cur = this.loadSecret(kind);
      if (kind === 'actions') {
        if (this.sessions.actions === s) delete this.sessions.actions;
        if (cur && cur.token !== failedToken) {
          return await (await this.session('actions')).callTool(tool, args);
        }
        if (!cur || cur.token === failedToken) this.saveSecret('actions', null);
        throw new McpError('T3 no longer accepts the actions sign-in (expired or revoked). Enable actions again in Settings.', { code: 'actions_off' });
      }
      if (cur && cur.token !== failedToken) {
        if (this.sessions.read === s) delete this.sessions.read;
        try {
          const r = await (await this.session('read')).callTool(tool, args);
          this.lastIssueError = null;
          return r;
        } catch (e2) {
          if (e2.code === 'unauthorized') this.lastIssueError = e2;
          throw e2;
        }
      }
      if (this.sessions.read === s) delete this.sessions.read;
      if (!cur || cur.token === failedToken) this.saveSecret('read', null); // rejected: never reuse it
      if (!this.lastIssueError) this.lastIssueError = new McpError('T3 refused the pet\u2019s read-only sign-in.', { code: 'unauthorized' });
      await this.readCredential({ forceNew: true });
      try {
        const r = await (await this.session('read')).callTool(tool, args);
        this.lastIssueError = null;
        return r;
      } catch (e2) {
        if (e2.code === 'unauthorized') this.lastIssueError = e2;
        throw e2;
      }
    }
  }

  // ---------- actions sign-in (OAuth, approved by an owner-issued one-time code) ----------
  enableActions() {
    if (this.enablingActions) return this.enablingActions;
    const p = this._enableActions().finally(() => {
      if (this.enablingActions === p) this.enablingActions = null;
    });
    this.enablingActions = p;
    return p;
  }

  async _enableActions() {
    if (!this.cliAvailable()) throw new Error(`T3's command-line tool was not found at ${this.cliPath}.`);
    const origin = this.origin();
    const priorActionIds = new Set((await this.listActionSessionIds().catch(() => null)) || []);
    // A 5-minute owner session that may mint an approval code. Revoked as soon as we are done.
    const setup = await this.issueSession(['--ttl', '5m', '--label', 'T3 Pet setup']);
    this.activeSetupSessionId = setup.sessionId;
    try {
      const { res: pc, text: pcText } = await fetchBoundedText(new URL('/api/auth/pairing-token', origin), {
        method: 'POST',
        headers: { Authorization: `Bearer ${setup.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ access: 'full-access', label: this.actionsLabel }),
      }, { timeoutMs: 30000 });
      const pcj = parseJsonObject(pcText) || {};
      if (!pc.ok || typeof pcj.credential !== 'string' || !pcj.credential) {
        throw new Error(`T3 did not issue an approval code (${pc.status} ${pcj.code || ''})`.trim());
      }

      const b64url = b => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const redirectUri = 'http://127.0.0.1:9/t3-pet-callback'; // never opened: the decision API returns the redirect
      const { res: reg, text: regText } = await fetchBoundedText(new URL('/oauth/mcp/register', origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: this.actionsLabel, redirect_uris: [redirectUri], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
      }, { timeoutMs: 30000 });
      const client = parseJsonObject(regText) || {};
      if (!reg.ok || typeof client.client_id !== 'string' || !client.client_id) {
        throw new Error(`T3 refused the client registration (${reg.status})`);
      }

      const verifier = b64url(crypto.randomBytes(32));
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      const state = b64url(crypto.randomBytes(16));
      const resource = new URL('/mcp', origin).href;
      const authorization = { response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state, resource };
      const { res: dec, text: decText } = await fetchBoundedText(new URL('/oauth/mcp/decision', origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authorization, decision: { _tag: 'pairing-code', access: 'full-access', code: pcj.credential } }),
      }, { timeoutMs: 30000 });
      const decj = parseJsonObject(decText) || {};
      if (!dec.ok || typeof decj.redirectTo !== 'string' || !decj.redirectTo) {
        throw new Error(`T3 did not approve the sign-in (${dec.status})`);
      }
      let back;
      try { back = new URL(decj.redirectTo); } catch {
        throw new Error('T3 returned an invalid sign-in redirect');
      }
      if (back.origin + back.pathname !== redirectUri) throw new Error('Sign-in redirect mismatch');
      if (back.searchParams.get('state') !== state) throw new Error('Sign-in state mismatch');
      const authError = back.searchParams.get('error');
      if (authError) {
        const desc = back.searchParams.get('error_description');
        throw new Error(`T3 refused the sign-in (${authError}${desc ? ': ' + desc : ''})`);
      }
      const authCode = back.searchParams.get('code');
      if (!authCode) throw new Error('T3 did not return an authorization code');

      const { res: tok, text: tokText } = await fetchBoundedText(new URL('/oauth/mcp/token', origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: authCode, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource }).toString(),
      }, { timeoutMs: 30000 });
      const tj = parseJsonObject(tokText) || {};
      if (!tok.ok || typeof tj.access_token !== 'string' || !tj.access_token) {
        throw new Error(`T3 did not issue the token (${tok.status})`);
      }
      const expSec = Number(tj.expires_in);
      const expiresAt = Number.isFinite(expSec) && expSec > 0 ? new Date(Date.now() + expSec * 1000).toISOString() : null;
      const cred = { token: tj.access_token, expiresAt };
      try {
        this.saveSecret('actions', cred);
      } catch (e) {
        const currentIds = await this.listActionSessionIds().catch(() => null);
        if (currentIds) {
          for (const id of currentIds) {
            if (!priorActionIds.has(id)) await this.revokeSession(id);
          }
        }
        throw e;
      }
      delete this.sessions.actions;
      for (const id of priorActionIds) {
        await this.revokeSession(id);
      }
      this.log('Thread actions enabled.');
      return cred;
    } finally {
      if (this.activeSetupSessionId === setup.sessionId) this.activeSetupSessionId = null;
      if (setup.sessionId) await this.revokeSession(setup.sessionId);
    }
  }

  /** Revoke every T3 Pet actions session (found by label) and forget the token. */
  async disableActions() {
    this.saveSecret('actions', null);
    delete this.sessions.actions;
    const warningMsg = `Turned off locally, but T3 Pet could not revoke the sign-in in T3. Please revoke "${this.actionsLabel}" in T3 → Settings → Sharing & access.`;
    const ids = await this.listActionSessionIds().catch(() => null);
    if (!ids) return { ok: true, revoked: false, warning: warningMsg };
    let allRevoked = true;
    for (const id of ids) {
      const ok = await this.revokeSession(id);
      if (!ok) allRevoked = false;
    }
    return { ok: true, revoked: allRevoked, warning: allRevoked ? null : warningMsg };
  }
}

module.exports = {
  T3Client,
  McpSession,
  McpError,
  READ_LABEL,
  ACTIONS_LABEL,
  VOICE_LABEL,
  SESSION_ID_RE,
  t3Home,
  validateLocalOrigin,
  fetchBoundedText,
  parseSseJsonRpc,
  isExpired,
  unwrapWindowsCmd,
  buildWindowsCmdLine,
};
