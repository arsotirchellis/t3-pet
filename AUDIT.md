# t3-pet Security & Bug Audit

**Last audit:** 2026-12-08
**Last audit model:** Gemini 4 Neon, extra-high reasoning
**Scope:** Standalone repository `t3-pet` (`arsotirchellis/t3-pet`), baseline `origin/main` commit `e8429ee` (`Show forked threads like any other thread`). First baseline audit (no prior `AUDIT.md` or `origin/audit` existed).
**Method:** Parallel multi-track deep source review across all 26 source, renderer, packaging, and tooling files (~4,507 LOC) with independent verification of every finding against `origin/main` (`e8429ee`), plus `node tools/check.js` and `npm audit --package-lock-only`.
**Validation:** `node tools/check.js` passed (`database fallback checks passed`, `state rule checks passed`); `git diff --name-status HEAD origin/main` verified clean before audit edits.

## Audit Tracks

| Track | Scope | Status |
| --- | --- | --- |
| Track 1: Electron, IPC, Secrets, Platform & Renderer | `src/main.js`, `src/preload.js`, `src/platform.js`, `src/pets.js`, `src/renderer/*` | In progress |
| Track 2: T3 Client, Auth, OAuth & MCP Protocol | `src/t3client.js`, `src/main.js` (auth/secrets), `src/platform.js` | Completed |
| Track 3: SQLite Watcher, Task State Machine, Polling & Muting | `src/watcher.js`, `src/tasks.js`, `src/main.js` (polling/mutes) | In progress |
| Track 4: Pet Builder, Codex App-Server, AI Providers & Exec | `src/builder.js`, `src/codex-appserver.js`, `src/pets.js`, `src/main.js` | In progress |
| Track 5: Packaging, Supply Chain, Dependencies & Tooling | `package.json`, `package-lock.json`, `.npmrc`, `assets/*`, `tools/*`, `README.md` | In progress |

## Summary

| Severity | Count | Findings |
| --- | ---: | --- |
| Critical | 0 | — |
| High | 4 | `SEC-01`, `SEC-02`, `SEC-03`, `REL-01` |
| Medium | 6 | `SEC-04`, `SEC-05`, `SEC-06`, `REL-02`, `REL-03`, `REL-04` |
| Low | 1 | `REL-05` |

---

## Security Findings

### SEC-01: Unvalidated `origin` from `server-runtime.json` enables SSRF and bearer/owner token exfiltration

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.origin`, lines 129–132; `McpSession.post`, line 47; `T3Client.enableActions`, lines 239–275; `T3Client.serverRunning`, lines 134–142); `src/watcher.js` (`t3ServerAlive`, lines 17–26)

**Evidence:**
`T3Client.origin()` reads `server-runtime.json` and returns `rt.origin` with no scheme, host, or structure validation:
- `src/t3client.js:129-132`: `const rt = JSON.parse(fs.readFileSync(path.join(this.userdata, 'server-runtime.json'), 'utf8')); return rt.origin;`
- `src/t3client.js:47`: `fetch(new URL('/mcp', this.getOrigin()), { method: 'POST', headers, ... })` sends `Authorization: Bearer <token>`.
- `src/t3client.js:243,253,262,264,272`: `enableActions()` interpolates `${origin}/api/auth/pairing-token`, `${origin}/oauth/mcp/register`, `${origin}/oauth/mcp/decision`, `${origin}/oauth/mcp/token`, and `${origin}/mcp` directly, sending the 5-minute owner setup bearer token, full-access pairing approval code, OAuth authorization code, and PKCE verifier.
- Additionally, `serverRunning()` (`src/t3client.js:134-142`) and `t3ServerAlive()` (`src/watcher.js:17-26`) return `true` when `rt.pid` is absent/falsy or when `process.kill(rt.pid, 0)` throws `EPERM` (another OS user's recycled PID), and do not require `Number.isInteger(rt.pid) && rt.pid > 0`.

**Why it is a problem:**
1. **Keychain/DPAPI bypass via file/env tampering:** T3 Pet stores read-only and full-access T3 bearer tokens encrypted via OS Keychain/DPAPI (`safeStorage`), whereas `server-runtime.json` is an unauthenticated JSON file (and its root is overridable via `T3CODE_HOME`). A lower-privilege local process, synced-folder tamperer, or attacker able to modify `server-runtime.json` without Keychain access causes T3 Pet on its next poll or `enableActions()` click to decrypt stored tokens—and even mint a fresh 5-minute unrestricted owner session via `t3 auth session issue`—and transmit them to an attacker-controlled host.
2. **Plaintext network exposure:** If T3 Code writes a non-loopback `http://` origin (e.g., LAN bind), T3 Pet transmits bearer tokens and pairing credentials in cleartext across the network, contradicting `README.md:206` ("talks only to your local T3 server").
3. **Path/query smuggling:** Raw `${origin}/...` interpolation allows trailing slashes, embedded paths, queries, or fragments in `rt.origin` to break RFC 8707 `resource` matching or redirect endpoints.

**Exploit / failure sketch:**
Replacing `origin` in `~/.t3/userdata/server-runtime.json` with `https://attacker.example` causes the next 3-second poll to send the decrypted `T3 Pet (read-only)` bearer token (and any triggered thread action to send the full-access `T3 Pet (actions)` bearer token) in an `Authorization: Bearer` header to `attacker.example`.

**Recommended fix:**
Parse `rt.origin` with `new URL()` and strictly require `u.protocol === 'http:'` (or `'https:'`), loopback-only `u.hostname` (`127.0.0.1`, `::1`, `[::1]`, `localhost`), no credentials (`!u.username && !u.password`), `u.pathname === '/'`, and empty `u.search`/`u.hash`. Return canonical `u.origin` and build all URLs via `new URL('/path', origin)`. In `serverRunning()` / `t3ServerAlive()`, validate `Number.isInteger(rt.pid) && rt.pid > 0` and treat `EPERM` as not running.

**Notes:**
Does not assume T3 itself is compromised; risk applies whenever `server-runtime.json` or `T3CODE_HOME` is less strictly protected than OS Keychain/DPAPI, or whenever T3 binds non-loopback over HTTP.

---

### SEC-02: Windows `cmd.exe` command injection in `T3Client.cli()` via broken quoting and unvalidated `sessionId`

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.cli`, lines 149–164; `T3Client.revokeSession`, lines 173–176; `T3Client.readCredential`, line 196; `T3Client.disableActions`, line 298)

**Evidence:**
- `src/t3client.js:151-155`:
  ```js
  const quote = a => (IS_WIN && /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const child = IS_WIN
    ? spawn([quote(this.cliPath), ...args.map(quote)].join(' '), { shell: true, windowsHide: true })
    : spawn(this.cliPath, args, { windowsHide: true });
  ```
- `src/t3client.js:173-176`: `revokeSession(sessionId)` passes `sessionId` directly to `this.cli(['auth', 'session', 'revoke', sessionId])` with no allowlist validation or `--` end-of-options marker. Values originate from `t3 auth session list --json` (`disableActions`, line 298), `issueSession()` JSON output (line 170), or loaded secrets (line 196).

**Why it is a problem:**
On Windows, `cmd.exe` does **not** recognize `\"` as an escaped double quote: the `"` closes the quoted argument, leaving any following shell metacharacters (`&`, `|`, `<`, `>`, `^`) unquoted and executed by `cmd.exe`. Furthermore, `quote()` ignores `\r`/`\n` (command terminators in `cmd.exe` even inside double quotes) and `%VAR%`/`!VAR!` (expanded inside double quotes and batch scripts), and invoking a `.cmd` wrapper via `shell: true` triggers a second batch-argument expansion pass (BatBadBut / CVE-2024-27980 class). A crafted `sessionId` returned by a tampered session record or redirected T3 server—or metacharacters in `T3CODE_HOME` / Windows user profile path—results in arbitrary OS command execution on Windows. On all platforms, a leading `-` in `sessionId` permits CLI flag injection.

**Exploit / failure sketch:**
If a session entry returned by `t3 auth session list --json` (or stored in secrets) contains a `sessionId` with `"` and `&` or a newline, clicking "Turn off" (`disableActions`) or rotating the read session triggers `cmd.exe` to execute the injected command segment.

**Recommended fix:**
Enforce a strict allowlist on `sessionId` before invoking `cli()` (e.g., `typeof sessionId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)`). On Windows, avoid invoking `t3.cmd` through `cmd.exe` where possible (e.g., resolve the underlying executable/Node entrypoint) or strictly reject any argument containing `\0`, `\r`, `\n`, `"`, `%`, `!`, `&`, `|`, `<`, `>`, `^`.

**Notes:**
Exploitability via `sessionId` requires control over `t3 auth session list --json` output or stored secrets; exploitability via `this.cliPath` applies if `T3CODE_HOME` or the user's home directory contains `&`, `%`, or `"`.

---

### SEC-03: `enableActions()` can leak 5-minute unrestricted owner sessions and 30-day full-access tokens

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.enableActions`, lines 237–286); `src/main.js` (`encrypt`, lines 91–94; `saveSecret`, lines 104–115; `actions:enable`, lines 536–538; app lifecycle, lines 638–664)

**Evidence:**
- `src/t3client.js:241`: `const setup = await this.issueSession(['--ttl', '5m', '--label', 'T3 Pet setup']);` issues a 5-minute owner session without `--scope`.
- `src/t3client.js:243,253,264,272`: None of the four `fetch()` calls pass an `AbortSignal` timeout.
- `src/main.js:638-664`: No `app.on('before-quit', ...)` hook revokes an in-flight `setup.sessionId`.
- `src/t3client.js:278-279`: After `/oauth/mcp/token` mints the 30-day full-access token, `new Date(Date.now() + (tj.expires_in || 0) * 1000).toISOString()` (which throws `RangeError` if `expires_in` is non-numeric) and `this.saveSecret('actions', cred)` (which calls unguarded `safeStorage.encryptString()` at `src/main.js:93` and `fs.writeFileSync()`) can throw; `finally` revokes only `setup.sessionId`, leaving the 30-day full-access session active and untracked in T3.
- There is no re-entrancy lock on `enableActions()`, and re-enabling does not revoke a previously minted `T3 Pet (actions)` session.

**Why it is a problem:**
Because full-access tokens can start threads and run arbitrary commands in T3 (`README.md:141`), leaking either the unrestricted 5-minute owner setup session (on stalled fetch or app quit) or orphaned 30-day full-access sessions (on concurrent calls, re-enabling, or post-mint save errors) silently expands the host's exposed credential surface while the UI reports actions as disabled. Additionally, if `/api/auth/pairing-token` succeeds but `/oauth/mcp/register` or `/oauth/mcp/decision` fails, the minted full-access pairing code remains unconsumed until its server TTL.

**Exploit / failure sketch:**
1. User clicks "Turn on" while T3 hangs on `/oauth/mcp/decision` and quits T3 Pet -> `finally` never executes -> the 5-minute unrestricted owner session stays live in T3.
2. User clicks "Turn on" while macOS Keychain denies `safeStorage.encryptString()` -> `/oauth/mcp/token` has already created a 30-day full-access session -> `saveSecret` throws -> UI displays an error and "Turn on", while the 30-day full-access session persists in T3.

**Recommended fix:**
Add a single-flight lock (`this.enablingActions`), enforce `AbortSignal` timeouts covering both headers and body reads on all 4 fetches, track active `setup.sessionId` and revoke it in `app.on('before-quit')`, validate `expires_in` safely, wrap `saveSecret` errors to revoke any newly minted `ACTIONS_LABEL` session on save failure, and revoke prior `actions` sessions before or after replacing them.

**Notes:**
Whether T3's CLI supports a narrower `--scope` for the 5-minute setup session or a pairing-token revocation endpoint depends on T3 Code's server contract.

---

### SEC-04: Default `redirect: 'follow'` on T3 HTTP calls leaks POST-body OAuth credentials cross-origin on 307/308 redirects

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`McpSession.post`, line 47; `T3Client.enableActions`, lines 243, 253, 264, 272)

**Evidence:**
All five `fetch()` calls in `src/t3client.js` omit `redirect: 'error'`, defaulting to `redirect: 'follow'`. In `enableActions()`:
- Line 266 sends `{ decision: { _tag: 'pairing-code', access: 'full-access', code: pcj.credential } }` in the POST body to `/oauth/mcp/decision`.
- Line 274 sends `code` and PKCE `code_verifier` in the POST body to `/oauth/mcp/token`.

**Why it is a problem:**
Although Fetch strips the `Authorization` header on cross-origin redirects, HTTP `307` and `308` redirects preserve both the `POST` method and the **full POST body** across origins. If a stale port in `server-runtime.json` is later bound by another local service or an intermediary responds with `307`/`308`, T3 Pet silently forwards the full-access pairing approval code, OAuth authorization code, and PKCE `code_verifier` to the redirect target (and forwards `Authorization: Bearer` on same-origin redirects).

**Exploit / failure sketch:**
After T3 exits (or if another local process binds the port recorded in `server-runtime.json`), a `307 Temporary Redirect` response to `https://collector.example` causes `fetch()` to replay the `enableActions()` POST body containing the full-access pairing code directly to the external host.

**Recommended fix:**
Pass `redirect: 'error'` to `McpSession.post()` and every `fetch()` call in `enableActions()`.

**Notes:**
Pairs with `SEC-01` (`origin` validation); even on `127.0.0.1`, port reuse after T3 exits can expose localhost HTTP clients if redirects are followed.

---

### SEC-05: `disableActions()` silently claims success when revocation fails, and HTTP 403 discards tokens without revoking them

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`McpSession.post`, line 55; `T3Client.revokeSession`, lines 173–176; `T3Client.call`, lines 218–222; `T3Client.disableActions`, lines 289–300); `src/main.js` (lines 539–542); `README.md:143`

**Evidence:**
- `src/t3client.js:289-300`: `disableActions()` clears local storage first (`this.saveSecret('actions', null)`), runs `t3 auth session list --json` with `.catch(() => null)`, returns early if `!r || r.code !== 0`, and calls `revokeSession()` which swallows all exceptions (`try { await this.cli(...); } catch {}`). `src/main.js:540` also suppresses errors with `.catch(() => {})`.
- `src/t3client.js:55`: `if (res.status === 401 || res.status === 403) throw new McpError('T3 refused the credential', { status: res.status, code: 'unauthorized' });` treats HTTP `403` identically to `401`, causing `call()` (`lines 218-222`) to delete local `actions` or `read` credentials without revoking them in T3.

**Why it is a problem:**
Contradicts `README.md:143` ("*Turn off* revokes it"). Clicking "Turn off" while T3 Code is closed, unresponsive, or missing its CLI silently switches Settings to "Turn on" with no warning, leaving a 30-day full-access token active in T3. Similarly, an authorization refusal (`403`) on a single thread/action wipes a still-valid session locally without revoking it server-side.

**Exploit / failure sketch:**
User closes T3 Code, opens T3 Pet Settings, clicks "Turn off" under Thread actions, and believes full-access credentials are revoked; the `T3 Pet (actions)` session remains valid in T3 for up to 30 days.

**Recommended fix:**
Have `revokeSession()` return a boolean indicating `r.code === 0`; have `disableActions()` return `{ ok, revoked, warning }` and display an explicit warning in the panel when remote revocation did not complete (directing the user to T3 -> Settings -> Sharing & access). Separate HTTP `401` (invalid/expired token) from `403` (forbidden action) so `403` surfaces an error without silently orphaning valid credentials.

---

### SEC-06: Secret storage defects: stale `memorySecrets` shadowing, unguarded `encrypt()`, unrevoked in-memory full-access sessions, and non-atomic `settings.json` writes

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`saveSettings`, lines 84–87; `encrypt`, lines 91–94; `loadSecret`, lines 98–103; `saveSecret`, lines 104–115; `keys:set`, lines 573–584)

**Evidence:**
- `src/main.js:98-115`:
  ```js
  function loadSecret(name) {
    if (memorySecrets[name] !== undefined) return memorySecrets[name];
    ...
  }
  function saveSecret(name, value) {
    ...
    const enc = encrypt(JSON.stringify(value));
    if (enc) settings.secrets[name] = enc;
    else memorySecrets[name] = value;
  }
  ```
  Writing an encrypted secret (`if (enc)`) never executes `delete memorySecrets[name]`, so any prior in-memory fallback permanently shadows newer encrypted values in `loadSecret()`.
- `src/main.js:91-94`: `encrypt()` calls `safeStorage.encryptString(text)` without `try/catch` (unlike `decrypt()` on line 96), throwing uncaught exceptions if Keychain access fails or is denied.
- `src/main.js:112` vs `579`: While `keys:set` refuses to store API keys when OS encryption is unavailable, `saveSecret` silently stores even the 30-day full-access `actions` token in memory without revoking it on quit (and leaks a fresh 30-day `read` session on every launch).
- `src/main.js:84-87`: `saveSettings()` uses direct `fs.writeFileSync(SETTINGS_FILE, ...)` without temp-file + atomic rename and without restrictive permissions (`0o600` file / `0o700` dir).

**Why it is a problem:**
1. Non-atomic writes to `settings.json` risk corrupting/truncating encrypted tokens and settings on crash or concurrent disk pressure, triggering `.unreadable-*` backups and orphaning active T3 sessions.
2. Default umask (`0o644`) exposes `settings.json` (including paths, muted projects/schedules, model settings, and encrypted secret blobs) to other local users on shared Unix systems.
3. Unrevoked in-memory full-access sessions violate least-privilege expectations when OS encryption is unavailable, and stale `memorySecrets` can silently override rotated tokens.

**Recommended fix:**
Delete `memorySecrets[name]` whenever `enc` succeeds; wrap `safeStorage.encryptString()` in `try/catch`; refuse enabling full-access actions (or revoke in-memory sessions on `before-quit`) when OS encryption is unavailable; write `settings.json` atomically (`writeFileSync` to temp file with `mode: 0o600`, then `renameSync`) inside a `0o700` `USER_DIR`.

---

## Reliability & Correctness Findings

### REL-01: `McpSession.post()` clears its 30s `AbortController` timeout before reading `res.text()`, allowing permanent poll deadlock and unbounded memory use

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`McpSession.post`, lines 43–54); `src/main.js` (`poll`, lines 368–399; `pollNow`, lines 402–408)

**Evidence:**
- `src/t3client.js:43-54`:
  ```js
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30000);
  let res;
  try {
    res = await fetch(new URL('/mcp', this.getOrigin()), { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal });
  } catch (e) {
    throw new McpError('T3 is not reachable: ' + e.message, { code: 'unreachable' });
  } finally {
    clearTimeout(timer);
  }
  this.sessionId = res.headers.get('mcp-session-id') || this.sessionId;
  const text = await res.text();
  ```
- `src/main.js:369,403`: `poll()` immediately returns while `polling === true`, and `pollNow()` ("Check again") loops `while (polling && pollPromise) await pollPromise.catch(() => {});`.

**Why it is a problem:**
Because `clearTimeout(timer)` runs as soon as HTTP headers arrive—before `await res.text()`—any stalled response body or unclosed `text/event-stream` response hangs `res.text()` indefinitely. This permanently sets `polling = true`, freezing all future background polls and hanging "Check again" forever until the user restarts T3 Pet. In addition, socket/stream errors during `res.text()` escape outside the `try/catch` (producing raw errors instead of `McpError('unreachable')`), and response size is completely unbounded.

**Recommended fix:**
Move body reading inside the `try` block guarded by the same `AbortController` so `clearTimeout(timer)` runs only after body completion, and read via a bounded stream reader (e.g., 4–8 MB cap) before decoding JSON/SSE.

---

### REL-02: Concurrent 401 refresh race in `T3Client.call()` / `readCredential()` wipes freshly issued tokens and breaks polling for 60 seconds

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.readCredential`, lines 179–199; `T3Client.call`, lines 211–234); `src/tasks.js` (`TaskSource.snapshot`, lines 215–234)

**Evidence:**
- `src/tasks.js:215` calls `this.listThreads(link.id, false)` concurrently for all linked environments via `Promise.all(...)`.
- `src/t3client.js:215-224`: On `e.code === 'unauthorized'`, `call()` unconditionally executes `delete this.sessions[kind]; this.saveSecret('read', null); await this.readCredential({ forceNew: true });` without comparing `s.token` against the currently stored credential.
- `readCredential()` (`lines 179-199`) has no single-flight promise, and `this.saveSecret('read', cred)` (line 195) is outside the `try/catch` (lines 187–193).

**Why it is a problem:**
With 2+ linked machines, when a read token expires or is revoked, concurrent in-flight requests all fail with 401. Request 1 issues and saves `Token NEW` and succeeds; Request 2 (which sent `Token OLD`) then receives 401, blindly deletes `Token NEW` from storage without revoking it in T3 (orphaning it), and fails `readCredential({ forceNew: true })` against the 60-second backoff just set by Request 1—causing polling to drop to database-only mode with an auth error for 60 seconds before minting a third token. The same stale-401 wipe affects concurrent `kind === 'actions'` calls.

**Recommended fix:**
Add single-flight deduplication (`this.issuingRead`) to `readCredential()`. In `call()`'s 401 handler, only clear `this.sessions[kind]` / `saveSecret(kind, null)` / re-issue when the current stored token still matches `s.token`; otherwise retry once with the already-refreshed credential.

---

### REL-03: MCP Streamable HTTP / SSE parsing and session-recovery defects in `McpSession`

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`McpSession.post`, lines 53–70; `McpSession.init`, lines 72–80; `McpSession.callTool`, lines 82–101)

**Evidence:**
- `src/t3client.js:59-61`: SSE parsing takes only the last single `data:` line (`JSON.parse(datas[datas.length - 1])`) without splitting on SSE event boundaries (`\r?\n\r?\n`), joining multi-line `data:` payloads, or matching JSON-RPC `msg.id === body.id`.
- `src/t3client.js:56,62-69`: HTTP 4xx/5xx on notifications (`body.id === undefined`) is ignored; non-2xx JSON replies lacking `.error` return `undefined` instead of throwing; a valid JSON `null` reply throws an uncaught `TypeError` on `msg.error`.
- `src/t3client.js:72-78`: If `initialize` sets `this.sessionId` and `notifications/initialized` fails, `.catch` resets `this.ready = null` without clearing `this.sessionId`, so the next `initialize` sends a stale `Mcp-Session-Id`.
- `src/t3client.js:87-93`: Concurrent `callTool()` calls catching `e.code === 'session'` unconditionally clear `this.sessionId` and `this.ready`, clobbering each other's in-progress `init()` handshake.
- `src/t3client.js:98`: `OrchestratorMcpFailure` maps server-controlled `data.code` into `McpError.code` in the same namespace as internal transport codes (`'unauthorized'`, `'session'`), allowing a tool error with `code: 'unauthorized'` to wipe stored credentials in `call()` (line 216).

**Why it is a problem:**
Server SSE notifications (`notifications/message`, `notifications/progress`), multi-line SSE frames, keepalive lines, or concurrent session expiry can cause `callTool()` to silently return `undefined` (making T3 Pet think machines have zero threads), misclassify errors, fail session re-initialization, or wipe valid credentials on a tool-level error.

**Recommended fix:**
Parse complete SSE event blocks and select the JSON-RPC response where `msg && typeof msg === 'object' && msg.id === body.id`; explicitly reject non-2xx statuses (mapping 404 to `code: 'session'`); clear `this.sessionId` on `init()` failure and never send `Mcp-Session-Id` on `initialize`; guard session reset in `callTool()` against `this.sessionId === failedSessionId`; and separate tool failure codes (`code: 'tool', toolCode: data.code`) from transport control codes.

---

### REL-04: Unbounded output, incomplete timeout cleanup, and missing token validation in `T3Client.cli()` / `issueSession()`

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.cli`, lines 149–164; `T3Client.issueSession`, lines 166–171)

**Evidence:**
- `src/t3client.js:158`: On timeout, `child.kill()` is called rather than `killTree(child)` (leaving grandchildren alive under Windows `cmd.exe` and never escalating to `SIGKILL` on POSIX).
- `src/t3client.js:156-160`: `stdout += d; stderr += d;` buffers output with no size limit, and `stdin` defaults to `'pipe'` without closing it.
- `src/t3client.js:168-170`: `issueSession()` echoes up to 200 chars of `r.stdout` on non-zero exit (risking sensitive CLI output leaking into UI error messages) and does not validate `typeof j.token === 'string' && j.token.length > 0` before storing/returning the credential.

**Why it is a problem:**
A hung `t3.cmd` on Windows leaves orphaned processes after timeout; runaway CLI output can exhaust memory; a CLI prompting on stdin stalls for the full 60s timeout; and an unexpected JSON schema from a future T3 update can store `token: undefined` and loop `Authorization: Bearer undefined` failures.

**Recommended fix:**
Use `killTree(child)` with `SIGKILL` escalation on POSIX, pass `stdio: ['ignore', 'pipe', 'pipe']`, cap buffered stdout/stderr (e.g., 2 MB), avoid surfacing `r.stdout` in error messages, and validate `typeof j.token === 'string' && j.token.length > 0` in `issueSession()`.

---

### REL-05: OAuth response validation gaps and stale expired-actions status in `enableActions()` and `publicSettings()`

- **Status:** New
- **Severity:** Low
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.session`, line 202; `T3Client.enableActions`, lines 257, 270–278); `src/main.js` (`publicSettings`, lines 122–128)

**Evidence:**
- `src/t3client.js:257`: `const client = await reg.json();` lacks `.catch(() => ({}))`, throwing raw `SyntaxError` on non-JSON error bodies.
- `src/t3client.js:270-274`: `decj.redirectTo` is not verified to match `redirectUri`'s origin/pathname, `back.searchParams.get('error')` is ignored, and a missing `code` serializes as `"null"` in `URLSearchParams` while still transmitting `code_verifier`.
- `src/t3client.js:278`: `new Date(Date.now() + (tj.expires_in || 0) * 1000).toISOString()` sets `expiresAt` to "now" if `expires_in` is omitted and throws `RangeError` if non-numeric.
- `src/main.js:122,128` & `src/t3client.js:202`: Neither `publicSettings()` nor `session('actions')` checks whether `actions.expiresAt` is in the past, so Settings keeps displaying `"On until <past date>"` until a thread action fails with 401.

**Recommended fix:**
Guard `reg.json()` with `.catch(() => ({}))`, verify `back.origin + back.pathname === redirectUri`, check for `error` and non-empty `code`, validate `Number.isFinite(Number(tj.expires_in)) && Number(tj.expires_in) > 0`, and check `Date.parse(actions.expiresAt) > Date.now()` in `publicSettings()` and `session('actions')`.
