# t3-pet Security & Bug Audit

**Last audit:** 2026-12-08
**Last audit model:** Gemini 4 Neon, extra-high reasoning
**Scope:** Standalone repository `t3-pet` (`arsotirchellis/t3-pet`), baseline `origin/main` commit `e8429ee` (`Show forked threads like any other thread`). First baseline audit (no prior `AUDIT.md` or `origin/audit` existed).
**Method:** Parallel 5-track deep source review across all 26 source, renderer, packaging, and tooling files (~4,507 LOC) with main-agent verification of every finding against `origin/main` (`e8429ee`), plus `node tools/check.js`, `npm audit --package-lock-only --json`, `npm view electron@45 version`, and live `node:sqlite` / `package-lock.json` verification.
**Validation:** `node tools/check.js` passed (`database fallback checks passed`, `state rule checks passed`); `npm audit --package-lock-only` reported 13 dev-only vulnerabilities (1 critical, 1 high, 11 moderate); `git diff --name-status HEAD origin/main` verified clean (only `AUDIT.md` differs from `origin/main`); `git diff --check "$(git merge-base origin/main HEAD)"` passed. Packaging builds (`dist:win`, `dist:mac`), `snapshot`, and `test:pipeline` were intentionally skipped because this audit is documentation-only and no `node_modules` or `~/.codex/skills/hatch-pet` checkout is installed here.

## Audit Tracks

| Track | Scope | Status |
| --- | --- | --- |
| Track 1: Electron, IPC, Secrets, Platform & Renderer | `src/main.js`, `src/preload.js`, `src/platform.js`, `src/pets.js`, `src/renderer/*` | Completed |
| Track 2: T3 Client, Auth, OAuth & MCP Protocol | `src/t3client.js`, `src/main.js` (auth/secrets), `src/platform.js` | Completed |
| Track 3: SQLite Watcher, Task State Machine, Polling & Muting | `src/watcher.js`, `src/tasks.js`, `src/main.js` (polling/mutes) | Completed |
| Track 4: Pet Builder, Codex App-Server, AI Providers & Exec | `src/builder.js`, `src/codex-appserver.js`, `src/pets.js`, `src/main.js` | Completed |
| Track 5: Packaging, Supply Chain, Dependencies & Tooling | `package.json`, `package-lock.json`, `.npmrc`, `assets/*`, `tools/*`, `README.md` | Completed |

## Summary

| Severity | Count | Findings |
| --- | ---: | --- |
| Critical | 2 | `SEC-07`, `SEC-08` |
| High | 15 | `SEC-01`, `SEC-02`, `SEC-03`, `SEC-09`, `SEC-10`, `SEC-11`, `SEC-12`, `REL-01`, `REL-06`, `REL-07`, `REL-08`, `REL-09`, `REL-10`, `REL-11`, `REL-12` |
| Medium | 21 | `SEC-04`, `SEC-05`, `SEC-06`, `SEC-13`, `SEC-14`, `SEC-15`, `REL-02`, `REL-03`, `REL-04`, `REL-13`, `REL-14`, `REL-15`, `REL-16`, `REL-17`, `REL-18`, `REL-19`, `REL-20`, `REL-21`, `REL-22`, `REL-23`, `REL-24` |
| Low | 4 | `SEC-16`, `REL-05`, `REL-25`, `REL-26` |
| **Total** | **42** | 16 Security (`SEC-01`–`SEC-16`), 26 Reliability & Correctness (`REL-01`–`REL-26`) |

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

### SEC-12: Electron Fuses left at insecure defaults, macOS `hardenedRuntime: false` + ad-hoc signing, and unsigned user-writable Windows installs undermine main-process credential isolation

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `package.json` (`build`, lines 43–102); `package-lock.json` (`@electron/fuses@1.8.0`, line 78); `README.md:33-38, 62-67, 141-143`

**Evidence:**
- `package.json:43-102`: Sets `"asar": true` (line 56), but configures neither `"electronFuses"` (natively supported by `electron-builder@26.18.0`, which already bundles `@electron/fuses@1.8.0`) nor an `"afterPack"` hook. Packaged binaries inherit stock Electron defaults: `RunAsNode=true`, `EnableNodeOptionsEnvironmentVariable=true`, `EnableNodeCliInspectArguments=true`, `OnlyLoadAppFromAsar=false`, `EnableEmbeddedAsarIntegrityValidation=false`, and `EnableCookieEncryption=false`.
- `package.json:93-94`: macOS build explicitly sets `"identity": "-"` and `"hardenedRuntime": false`, with no entitlements plist or notarization.
- `package.json:57-80`: Windows NSIS build has no Authenticode signing and sets `"perMachine": false` (line 71), installing into user-writable `%LOCALAPPDATA%\Programs\`.

**Why it is a problem:**
T3 Pet's main process holds a decrypted **30-day full-access T3 OAuth token** (capable of starting threads and running arbitrary commands in T3) plus decrypted FAL/Venice API keys, yet the packaged binary lacks OS and Electron hardening to defend main-process isolation (`README.md:141-142`):
1. **Unfused Electron binary:** Any local script/process launching T3 Pet with `NODE_OPTIONS=--require=...`, `--inspect`, or `ELECTRON_RUN_AS_NODE=1`—or placing loose files in `resources/app/`—executes arbitrary Node code inside T3 Pet's process and extracts decrypted tokens.
2. **macOS `hardenedRuntime: false` + ad-hoc signing:** Disables library validation, DYLD env stripping (`DYLD_INSERT_LIBRARIES`), and debugger restrictions, allowing unprivileged local dylib injection/debugging against the process holding Keychain ACLs for `"T3 Pet Safe Storage"`. Ad-hoc signing also changes CDHash on every update, training users to click **Always Allow** on an un-hardened binary (`README.md:62-65`).
3. **Unsigned user-writable Windows install:** Any non-elevated process can silently modify `T3 Pet.exe` or `resources/app.asar` with no UAC prompt, hijacking auto-start (`openAtLogin`) and DPAPI-protected credentials.

**Recommended fix:**
Add `"electronFuses"` under `package.json` `build` (`runAsNode: false`, `enableNodeOptionsEnvironmentVariable: false`, `enableNodeCliInspectArguments: false`, `onlyLoadAppFromAsar: true`, `enableEmbeddedAsarIntegrityValidation: true`, `enableCookieEncryption: true`, `loadBrowserProcessSpecificV8Snapshot: false` — note this modifies only packaged output in `dist/`, so `tools/electron-node.js` keeps working). Enable `"hardenedRuntime": true` with minimal entitlements on macOS immediately, and adopt Developer ID signing + notarization and Windows Authenticode signing (or per-machine install + published SHA-256 release checksums).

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

### SEC-13: Unrevoked 30-day full-access tokens and orphaned DPAPI-encrypted secrets persist after uninstall (`deleteAppDataOnUninstall: false`)

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `package.json` (`build.nsis.deleteAppDataOnUninstall`, line 77); `src/main.js` (lines 23–24, 84–87, 104–115, 606–612); `src/t3client.js` (lines 189, 278–282); `README.md:34-35`

**Evidence:**
- `package.json:77`: `"deleteAppDataOnUninstall": false` preserves `%APPDATA%\T3 Pet\settings.json` (containing DPAPI-encrypted `secrets.read`, `secrets.actions`, `keys.fal`, `keys.venice`, plus `pet-events.log` and `pet-runs/`) on uninstall.
- Neither the Windows NSIS uninstaller nor macOS app removal revokes active 30-day `T3 Pet (read-only)` / full-access `T3 Pet (actions)` sessions in T3 or clears login-item persistence.

**Why it is a problem:**
Users who uninstall T3 Pet expect its access to T3 to end. Instead, both 30-day tokens remain active on T3, and on Windows DPAPI (`CryptUnprotectData`) is scoped to the **Windows user account** (not the app binary), so any other process running as that user can still decrypt leftover `settings.json` blobs and invoke full-access T3 MCP commands.

**Recommended fix:**
Offer app-data removal and T3 session revocation (`t3 auth session revoke`) via a custom NSIS uninstall hook on Windows, and document explicit session-revocation and cleanup steps (including Keychain / `userData` / LaunchAgent removal) in `README.md`.

---

### SEC-14: Vulnerable transitive dev/build dependencies (`cross-spawn`, `tar`, `glob`, `minimatch`), outdated Electron (`45.4.1`), and missing CI/release provenance

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `package.json` (lines 17–20, 40–42); `package-lock.json` (lines 268, 1175, 1451, 1467, 1527, 1908, 2447, 3254); `.npmrc`; repository root (no `.github/workflows`)

**Evidence:**
- `package.json` has **zero runtime `dependencies`** (all 283 locked packages in `package-lock.json` are `dev: true`, and `node_modules` is excluded from `app.asar`). However, `npm audit --package-lock-only --json` reports **13 dev/build-time vulnerabilities (1 critical, 1 high, 11 moderate)**:
  - `cross-spawn@7.0.6` (`package-lock.json:1175`, via `electron-builder` -> `builder-util` & `@malept/cross-spawn-promise`): **Critical** `GHSA-ghv9-86vm-4v8m` (`<7.1.0`, Windows batch command injection), **High** `GHSA-m6qr-m48x-3xhh` (`<7.1.0`, Windows backslash-before-quote argument injection), **High** `GHSA-w3gc-668g-rf8f` (`<7.1.1`, Windows command injection). Directly fixable (`npm audit fix` -> `>=7.1.1`).
  - `tar@7.5.23` (`package-lock.json:3254`, via `app-builder-lib` & `node-gyp`): **High** (23 advisories affecting `<=8.0.1`, including symlink containment bypasses `GHSA-mhqm-9wj8-w7r4`/`GHSA-4pf9-5fpx-xmr6`, PAX forgery `GHSA-mpg7-vg3p-wc3m`, and OOM DoS `GHSA-7c32-79xj-j3jp`).
  - `glob@7.2.3` (`package-lock.json:1908`, deprecated, via `@electron/asar@3.4.1` & `rimraf@2.6.3`): **Moderate** `GHSA-c6wh-w8c3-cv3g`.
  - `minimatch@10.2.6` (`package-lock.json:2447`) and `9.0.9` (`package-lock.json:268`): **Moderate** `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`.
- `package.json:18` uses floating `"electron": "^45.4.1"` (`package-lock.json:1451` locked at `45.4.1`), trailing `electron@45.6.1` (verified via `npm view electron@45 version`), missing upstream Chromium/Node security patches. `package.json:41` (`node >=20`) also mismatches `electron@45.4.1`'s actual requirement (`node >=22.12.0`, `package-lock.json:1467`).
- No `.github/workflows` CI, automated test/audit gating, Dependabot config, or reproducible CI release builds / SHA-256 checksums exist; GitHub releases are built manually on developer workstations.

**Why it is a problem:**
End users ship with an older Electron patch level (`45.4.1`) and receive manually built unsigned installers without verifiable checksums or provenance; meanwhile Windows developer/release hosts running `electron-builder` are exposed to `cross-spawn@7.0.6` and `tar@7.5.23` advisories, and caret ranges allow `npm install` to drift silently.

**Recommended fix:**
Update `cross-spawn` to `>=7.1.1` immediately, pin exact `"electron": "45.6.1"` (or latest `45.x`) and `"electron-builder": "26.18.0"`, update `engines.node` to `>=22.12.0`, add `engine-strict=true` / `save-exact=true` to `.npmrc` and recommend `npm ci`, and add `.github/workflows/ci.yml` (`npm ci`, `npm run check`, `npm audit`), `.github/dependabot.yml`, and CI-built releases with SHA-256 checksums.

---

### SEC-15: Helper scripts leak 30-day T3 sessions (`tools/snapshot.js`), run unsandboxed Codex with broken arg parsing (`tools/codex-probe.js`), and encourage un-gitignored plaintext API key files (`tools/provider-test.js`)

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `tools/snapshot.js` (lines 8–16); `tools/codex-probe.js` (lines 7–39); `tools/provider-test.js` (lines 2, 7–12, 18, 22–24); `.gitignore` (lines 1–6)

**Evidence:**
- `tools/snapshot.js:8-16`: Calls `await src.snapshot()` without `try/finally` and without `SIGINT`/`SIGTERM` handlers; `T3Client.readCredential()` mints a **30-day** session (`--ttl 30d`, `src/t3client.js:189`), and `revokeSession` silently ignores failures (`src/t3client.js:173-176`). Any error or `Ctrl+C` during polling leaves an active 30-day read-only session in T3, contradicting `README.md:186` ("temporary read-only session, then revokes it").
- `tools/codex-probe.js:7-39`: Invokes `CodexAppServer.runTurn` (`sandbox: 'danger-full-access'`, `approvalPolicy: 'never'`) in `.` by default; running `node tools/codex-probe.js --generate` treats `--generate` as `cwd` and runs `fs.mkdirSync('./--generate')`; `finally` unconditionally executes `process.exit(0)` (masking failures); and no `SIGINT` handler stops `cs`.
- `tools/provider-test.js:2,8,12,22`: Instructs developers to store FAL/Venice API keys in plaintext files (while `.gitignore:1-6` omits `.env*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `__pycache__/`), hardcodes `pythonCmd: 'py'` (broken on macOS/Linux), skips checking `job` existence, and writes `path.join(runDir, job.output_path)` without containment validation.

**Recommended fix:**
Wrap `tools/snapshot.js` in `try/finally` with `SIGINT`/`SIGTERM` cleanup, use a short TTL (e.g., `5m`) and loud failure logging on revocation errors; default `codex-probe.js` probes to `sandbox: 'read-only'` with proper flag parsing and non-zero failure exit; update `provider-test.js` to use `defaultPython()` and env vars (`FAL_KEY`/`VENICE_API_KEY`) with `runDir` containment checks; and add secret/cert/Python-cache patterns to `.gitignore`.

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

### REL-06: Broken `readThread()` cache-freshness tautology permanently blocks re-reading `waiting` threads and starves the 6-read poll budget

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (`TaskSource.readThread`, lines 139–142; `TaskSource.snapshot`, lines 276–285)

**Evidence:**
- `src/tasks.js:139-142`:
  ```js
  const fresh = c && c.runId === t.runId && c.status === t.status && (
    ACTIVE.has(t.status) ? Date.now() - c.at < READ_TTL_MS : c.updatedAt === t.updatedAt || !ACTIVE.has(t.status)
  );
  if (fresh) return c;
  ```
- `src/tasks.js:281-284`:
  ```js
  const needs = !c || c.runId !== t.runId || c.status !== t.status || (ACTIVE.has(t.status) && Date.now() - c.at > READ_TTL_MS) || (t.status === 'waiting' && c.updatedAt !== t.updatedAt);
  if (!needs) continue;
  budget--;
  try { await this.readThread(t); } catch (e) { ... }
  ```

**Why it is a problem:**
`ACTIVE` (`src/tasks.js:6`) does not contain `'waiting'`. In the ternary's else-branch, `ACTIVE.has(t.status)` is already guaranteed `false`, making `!ACTIVE.has(t.status)` tautologically `true` and rendering `c.updatedAt === t.updatedAt` dead code.
1. **Lost approval prompts:** If a `waiting` thread is read once at `updatedAt = T1` (e.g., while `pendingRequestCount === 0` or on an earlier approval within the same run) and later updates to `T2` with a new approval/input request while staying `status: 'waiting'`, line 281 sees `c.updatedAt !== t.updatedAt` and calls `readThread(t)`—which returns the stale cached entry without querying T3 or updating `c.updatedAt`. The user never sees the new prompt or notification.
2. **Permanent read-budget starvation:** Because `c.updatedAt` never updates, every such `waiting` thread consumes 1 of `MAX_READS_PER_POLL = 6` slots on every subsequent poll forever. Since `ordered` sorts newest `updatedAt` first (line 277), 6 updated waiting threads completely starve all other threads of detail reads.

**Recommended fix:**
Replace the else-branch on line 140 with `t.status === 'waiting' ? c.updatedAt === t.updatedAt : true` (or `c.updatedAt === t.updatedAt`), and decrement `budget` only when `readThread` actually issues a remote/local MCP read.

---

### REL-07: Unresponsive or offline linked machines stall the global poll loop for 30s–4+ minutes and still receive follow-up MCP RPCs

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (`TaskSource.snapshot`, lines 89, 215–234, 239, 254–258, 276–290); `src/t3client.js` (line 44); `src/main.js` (lines 368–370)

**Evidence:**
- `src/tasks.js:218-233`: On `listThreads` failure for a link whose cached `this.envs` status is still `'reachable'` (cached 60s, line 89), line 229 sets `env.error = e.message` without changing `env.status` or updating `c.at`, and pushes `{ env, threads: c.threads, stale: true }`.
- `src/tasks.js:239`: `for (const { env, threads } of lists)` silently discards `stale`.
- `src/tasks.js:256,289`: `scheduleList` and `projectNames` gate on `env.status === 'reachable'`, ignoring `env.error`.
- `src/tasks.js:278-285`: The read loop calls `readThread(t)` on stale cached threads from both failed (`env.error`) and offline/expired (`link.status !== 'reachable'`) machines every 15s (`READ_TTL_MS`).

**Why it is a problem:**
1. **30s–4+ minute global freeze:** When a linked machine stops responding, `listThreads` blocks for 30s, then `snapshot()` sequentially calls `scheduleList` (+30s), up to 6 `readThread` calls on its stale cached threads (+180s), and `projectNames` (+30s)—all inside `main.js`'s single global `polling` mutex—freezing local and healthy-machine updates for minutes and repeating immediately on the next 3s tick because `c.at` was never updated.
2. **Stale frozen mood & missing project names:** Even when a link is explicitly `expired`/offline, cached `this.remote` threads never expire (freezing the pet in `running`/`waiting` mood indefinitely and continuing to hit `t3_thread_read`), while line 289 drops `this.projects` cache for unreachable links (unlike `this.schedules` on line 257), blanking out project names.

**Recommended fix:**
Skip `scheduleList`, `readThread`, and `projectNames` whenever `env.error` is set or `env.status !== 'reachable'` (and exclude `stale` candidates from the read loop); record per-remote failure backoff timestamps; isolate remote polling from local polling (or use tighter remote timeouts); retain cached `this.projects` while offline; and expire/downgrade long-stale cached remote threads.

---

### REL-08: `JSON.parse(null)` on SQL `NULL` `payload_json` crashes `readSnapshot()`, and a single corrupt JSON row breaks `readLocalVisits()`

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/watcher.js` (`readSnapshot`, lines 123–124, 129–131, 138–140, 147–157; `readLocalVisits`, lines 227–233)

**Evidence:**
- `src/watcher.js:123-124` (and identical patterns at lines 129–131 and 147–157):
  ```js
  let p = {}; try { p = JSON.parse(q.payload_json); } catch {}
  addPending(q.thread_id, clip(p.prompt || p.title || ..., 160));
  ```
- `src/watcher.js:227-228`: `select thread_id, json_extract(payload_json,'$.lastVisitedAt') v from orchestration_v2_projection_threads where deleted_at is null` (and `json_extract(payload_json,'$.text')` at line 138).

**Why it is a problem:**
In JavaScript, `JSON.parse(null)` returns `null` without throwing, overwriting `p = {}`. The immediately following `p.prompt`, `p.snoozedUntil`, `p.settledAt`, or `p.lastVisitedAt` throws `TypeError: Cannot read properties of null`, aborting `readSnapshot()` with `{ ok: false, error: 'T3 database query failed (schema may have changed): ...' }`. Because `watcher.js:134-153` reads and parses every non-deleted/non-archived thread **before** applying `updated_at >= since`, a single historical row with `payload_json IS NULL` permanently breaks DB fallback mode. Likewise, a single row (including archived threads) with malformed JSON causes SQLite `json_extract(...)` in `readLocalVisits()` to throw `SQLITE_ERROR: malformed JSON`, returning `null` for **all** threads (triggering `REL-09`'s duplicate-notification loop).

**Recommended fix:**
Introduce a `safeJsonObject(raw)` helper returning `{}` unless parsed value is a non-null plain object, and guard SQL `json_extract` queries with `WHERE json_valid(payload_json)` (or parse per-row in JS with `try/catch`).

---

### REL-09: Zero SQLite `busy_timeout` triggers duplicate OS notifications in MCP mode and silently drops alerts in DB mode

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/watcher.js` (`readSnapshot`, lines 88, 214–215; `readLocalVisits`, lines 225, 232–233; `diffSnapshots`, line 241); `src/tasks.js` (`deriveState`, lines 33–34; `snapshot`, lines 237, 299); `src/main.js` (`poll`, lines 374–376)

**Evidence:**
- `src/watcher.js:88,225`: `db = new DatabaseSync(dbPath, { readOnly: true });` omits `timeout` (verified directly on Node's `node:sqlite`: `PRAGMA busy_timeout` defaults to `0`).
- `src/tasks.js:237,299`: `const visits = s.preciseLocalUnread === false ? null : watcher.readLocalVisits();` (also ignores custom `s.t3DbPath`!) -> `const visitedAt = t.isLocal && visits ? (visits.get(t.id) || '') : undefined;`.
- `src/main.js:375-376` & `src/watcher.js:241`: `snapshot = next;` overwrites `snapshot` even when `next.ok === false`, and `diffSnapshots` returns `[]` whenever `!prev.ok`.

**Why it is a problem:**
T3 Pet opens T3 Code's live SQLite DB every 3 seconds with zero busy wait. Whenever T3 performs a WAL checkpoint (`TRUNCATE`/`RESTART`), migration, or brief exclusive lock:
1. **Spurious duplicate notifications in MCP mode:** `readLocalVisits()` catches `SQLITE_BUSY` and returns `null`. `tasks.js:299` turns `visitedAt` into `undefined`, making `deriveState()` (`tasks.js:33-34`) fall back to the 30-minute remote window. Any local `failed` or `needs-reply` thread finished within the last 30 minutes that the user **already read** flips `idle -> failed` / `idle -> needs-reply`, firing duplicate OS toasts/sounds/pet bubbles, then flips back to `idle` on the next poll—repeating on every lock blip.
2. **Dropped alerts in DB mode:** `readSnapshot()` catches `SQLITE_BUSY` and returns `{ ok: false, error: '...schema may have changed...' }`. Overwriting `snapshot` with `{ ok: false }` causes the next healthy poll's `diffSnapshots()` to return `[]`, silently losing all alerts from that window while flashing "Cannot read T3".

**Recommended fix:**
Open `DatabaseSync` with `{ readOnly: true, timeout: 1500 }` (reporting `SQLITE_BUSY` separately from schema errors); pass `s.t3DbPath` to `readLocalVisits()` and retain the last good `visits` map across transient read failures; preserve `lastGoodSnapshot` in `main.js` across brief single-poll errors so diff baselines survive transient locks.

---

### REL-10: Notification diffing & `firstSeen`/`provisional` state-machine flaws cause bursts on reconnect/clock skew and lost alerts on fast/outage transitions

- **Status:** New
- **Severity:** High
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (lines 34, 83, 201, 210, 239–241, 298); `src/watcher.js` (`diffSnapshots`, lines 249–265)

**Evidence:**
- `src/tasks.js:241,298`:
  ```js
  if (!this.firstSeen.has(env.id)) this.firstSeen.set(env.id, Date.now());
  ...
  t.provisional = !t.delegated && !this.reads.has(t.key) && Date.parse(t.updatedAt) < (this.firstSeen.get(env.id) || 0);
  ```
- `src/watcher.js:260-264`:
  ```js
  if (t.state === was && (!b || b.runId === t.runId)) continue;
  if (t.state === 'waiting' && was !== 'waiting') events.push({ kind: 'waiting', thread: t });
  else if (t.state === 'needs-reply' && was !== 'needs-reply') events.push({ kind: 'needs-reply', thread: t });
  else if (t.state === 'failed' && was !== 'failed') events.push({ kind: 'failed', thread: t });
  else if (t.state === 'done' && (was === 'running' || was === 'waiting' || was === 'stale' || (b && b.runId !== t.runId))) events.push({ kind: 'done', thread: t });
  ```

**Why it is a problem:**
1. **Notification burst on link reconnect:** `this.firstSeen` is never reset when a linked machine disconnects/expires. If a machine reconnects later with >6 unread waiting/needs-reply threads (exceeding `MAX_READS_PER_POLL = 6`), Poll 1 suppresses alerts (`!seenEnvs`) and reads 6 threads; for threads #7..#40, `updatedAt >= staleFirstSeen`, so `t.provisional` is `false`, and Poll 2 fires a notification burst for pre-existing threads as they get read.
2. **Cross-machine clock skew:** A remote clock even seconds ahead of local time causes pre-existing threads beyond the initial 6-read budget to have `updatedAt >= localFirstSeen` (`provisional = false`), firing startup bursts on Poll 2. A remote clock >30 minutes behind makes `Date.parse(doneAt) > now - UNREAD_WINDOW_MS` (`tasks.js:34`) always `false`, silently suppressing all remote `done`/`failed`/`needs-reply` alerts.
3. **Empty-at-startup machine swallows real alerts:** `this.firstSeen.set(env.id, Date.now())` runs inside `for (const raw of threads)`, so a machine with 0 initial threads sets `firstSeen` only when new threads appear; any beyond the first 6 get `provisional = true` and have their Poll 2 alerts swallowed.
4. **Same-state new runs drop alerts (`watcher.js:260-264`):** Line 260 explicitly permits `b.runId !== t.runId` when `t.state === was`, yet lines 261–263 block it with `was !== 'waiting'`, `was !== 'needs-reply'`, and `was !== 'failed'` (only `done` on line 264 checks `b.runId !== t.runId`).
5. **Brief local MCP blip silences remote alerts:** A single failed local `t3_environment_links` / `t3_thread_list` call drops to DB fallback (`environments: [local]`), removing remote `envId`s from `seenEnvs` so remote transitions during that 3s window are silenced on recovery.

**Recommended fix:**
Record `firstSeen` per listed environment (even with 0 threads) and mark unread threads provisional whenever an env transitions from unseen/disconnected to reachable without relying on cross-machine clock comparison; add `|| (b && b.runId !== t.runId)` to lines 261–263; and preserve remote `seenEnvs` across brief local MCP glitches.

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

### REL-14: MCP vs DB fallback state-machine drift breaks `dismiss`, omits Settings projects, and fires spurious notifications on fallback

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (lines 33, 35, 302, 340–359, 367–370); `src/watcher.js` (lines 126–132, 138–140, 151–174, 204); `src/renderer/panel.js` (line 322)

**Evidence:**
- `src/tasks.js:340-359,367-370` & `src/watcher.js:204`: `fallback()` never consults `this.dismissed`, and `watcher.readSnapshot()` outputs `runStatus` instead of `status`, so `act(key, 'dismiss')` stores `${t.runId}|undefined` and does nothing in DB mode while returning `{ ok: true }`. On MCP -> DB fallback (e.g., quitting T3), all previously dismissed local `waiting`/`failed`/`needs-reply` threads un-dismiss on the same local `envId` and re-notify.
- `src/tasks.js:35` vs `src/watcher.js:158`: MCP caps unread finished threads at 24h, whereas `watcher.js` has no 24h cap (only 72h `lookbackHours`), so switching MCP -> DB flips unvisited 24–72h old `failed`/`needs-reply` threads from `idle` to active and fires spurious notifications.
- `src/watcher.js:152-154,163-165`: Any unresolved `runtime_request` or non-done `turn_item` forces `waiting` forever even if the thread's latest run already completed/failed/cancelled, bypassing `lookbackHours` and `settledAt`.
- `src/tasks.js:340-359` never populates `snap.projects` (Settings -> *Muted projects and schedules* always shows `"No recent projects."` in DB mode); `watcher.js:172` omits `'rolled_back'`/`'canceled'`; `watcher.js:158` drops failed/stopped runs with `completed_at IS NULL`; `watcher.js:138-140` `limit 1` doesn't skip empty-text assistant messages; and `watcher.js:151,154,158` & `tasks.js:33` compare ISO timestamps lexicographically (fragile across fractional seconds/timezones).

**Recommended fix:**
Apply `this.dismissed` and the 24h unread cap consistently in `fallback()`/`watcher.js`; gate DB pending requests on active/waiting run status; populate `snap.projects` in `fallback()`; support `rolled_back`/`canceled` and `updated_at` fallback; skip empty assistant messages; and compare timestamps via `Date.parse()`.

---

### REL-15: Muting & thread-action races: 5-minute empty-cache poisoning unmutes schedules, in-flight polls drop immediate updates, and fragile title/offline matching

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (lines 85, 115–128, 226, 265–270, 324, 334–337, 346–347, 381); `src/main.js` (lines 368–369, 526–535, 556, 562–572); `src/renderer/panel.js` (lines 119, 302)

**Evidence:**
- `src/tasks.js:119-127,268`: If `list_scheduled_tasks` throws on initial fetch, `scheduleList()` still caches `{ at: Date.now(), tasks: [] }` for **5 minutes**. Because `scheds.set(env.id, [])` makes `scheds.has(t.envId)` `true`, line 268 runs `this.scheduleOf.delete(t.key)`, wiping prior schedule matches and unmuting all muted scheduled tasks for 5 minutes. `refreshRemotes()` (`lines 334-337`) also fails to invalidate `this.schedules` or `this.projects`.
- `src/main.js:368-369,530,556,570` & `src/tasks.js:226,381`: `thread:action`, `mute:set`, and `settings:set` invoke `poll()`/`startPolling()`, which silently returns if `polling === true`. The in-flight poll then finishes with stale pre-toggle state (reverting UI or firing a toast for a just-muted thread) and overwrites `this.remote.get(t.envId).at = 0` (`tasks.js:381`) with pre-action data (`tasks.js:226`), delaying remote action reflection by a full `remotePollMs`.
- `src/tasks.js:266,269,324,346-347`: `this.scheduleOf` is purely in-memory (lost on DB-mode restart); unbound schedule matching (`x.projectId === t.projectId && x.title === t.title`) collides on duplicate titles and breaks on auto-renames; and falsy `projectId` produces `projectKey = "<envId>/undefined"`, which can be muted from cards (`panel.js:302`) but never appears in Settings (`tasks.js:324`) to unmute.

**Recommended fix:**
Never cache empty `schedules` for 5 minutes on RPC failure (use short retry backoff and omit failed envs from `scheds`); clear `this.schedules`/`this.projects` in `refreshRemotes()`; add a `repollRequested` flag in `main.js` checked in `poll()`'s `finally` block and version-guard `this.remote.set`; persist recent `scheduleOf` hints if needed for DB restarts; and refuse muting when `projectId` is missing.

**Notes:**
In-flight poll drop corroborated independently by Tracks 1 and 3.

---

### REL-16: `TaskSource` omits thread-ID prefix & `lineage` guards against reading subagent/delegated child threads (`t3_thread_read` side-effect risk)

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (`readThread`, lines 136–148; `normalize`, lines 180–181; `snapshot`, lines 243, 279) vs `src/watcher.js` (`isChildThread`, lines 73–78); `README.md:107`

**Evidence:**
- `src/watcher.js:73-78` checks `/^thread:(subagent|delegated-task)/.test(id)` and `payload.lineage.parentThreadId` (tested at `tools/check.js:130`).
- `src/tasks.js:180-181` checks only top-level `raw.parentThreadId` and `raw.delegatedFrom` (omitting both the `thread:subagent:` / `thread:delegated-task:` ID-prefix guard and `raw.lineage?.parentThreadId`), and `readThread()` (lines 136–148) contains no self-guard at all.
- Furthermore, `watcher.js` hides `thread:delegated-task:*` completely (`isChildThread === true`), while `tasks.js` keeps `t.delegated` threads visible (skipping only `readThread`), causing visibility drift between MCP and DB modes.

**Why it is a problem:**
Reading a subagent or delegated child thread via `t3_thread_read` has a destructive side effect in T3: it marks the child's final result as delivered (`README.md:107`, `src/tasks.js:274-275`). Relying solely on `includeSubagents: false` and top-level fields from T3's undocumented MCP contract leaves no defense-in-depth inside `readThread()` if a future T3 update nests lineage fields or returns a `thread:subagent:*` / `thread:delegated-task:*` entry.

**Recommended fix:**
Share one child/delegated detector across `watcher.js` and `tasks.js` checking ID prefixes, top-level and `lineage` parent fields (excluding `fork`), and `delegatedFrom`; enforce an unconditional refusal guard directly inside `readThread()`; and align delegated-thread visibility across MCP and DB modes.

**Notes:**
Corroborated by Tracks 2 and 3. Today `includeSubagents: false` (`src/tasks.js:131`) mitigates normal operation unless T3's contract drifts.

---

### REL-17: Unbounded synchronous SQLite full-table scans & N+1 queries block Electron's main thread every 3s, and MCP `limit: 40` truncates active threads

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/watcher.js` (`readSnapshot`, lines 97–192; `readLocalVisits`, lines 222–237); `src/tasks.js` (`projectNames`, line 105; `listThreads`, line 131)

**Evidence:**
- `src/watcher.js:225-230`: Every 3s in MCP mode, `readLocalVisits()` synchronously scans **every non-deleted thread ever created** (including archived threads) on Electron's main thread, evaluating `json_extract(payload_json, '$.lastVisitedAt')` per row.
- `src/watcher.js:103-192`: Every 3s in DB mode, `readSnapshot()` runs a full-table `GROUP BY` on `orchestration_v2_projection_runs`, loads **all** historical request rows (including completed ones and full `payload_json`) from `orchestration_v2_projection_turn_items` without filtering `status` in SQL, parses `payload_json` for all threads before filtering `updated_at >= since`, and executes N+1 `lastAssistant` (unbounded `$.text` + regex stripping) and `todo` queries per recent thread synchronously on the main thread.
- `src/tasks.js:131,105`: `t3_thread_list` fetches at most `limit: 40` threads per machine *including* muted scheduled tasks (a single muted 30-min per-run schedule produces 48 threads/day, evicting real waiting/active threads); `t3_project_list` truncates at `limit: 100`.

**Recommended fix:**
Filter `status NOT IN (...)`, `archived_at IS NULL`, and `updated_at >= ?` in SQL; query `readLocalVisits` only for the local thread IDs returned by MCP (`WHERE thread_id IN (...)`); cap message text via `substr(..., 1, 4000)`; skip `lastAssistant` when `detail` is already set and `state !== 'done'`; check DB mtime / `PRAGMA data_version` before re-scanning; and paginate or raise `t3_thread_list` / `t3_project_list` limits (or filter server-side if supported).

---

### REL-18: Unbounded in-memory cache growth in long-running `TaskSource` tray process

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/tasks.js` (`TaskSource` maps: `remote`, `projects`, `reads`, `dismissed`, `firstSeen`, `schedules`, `scheduleOf`, lines 78–85, 159, 268, 368)

**Evidence:**
- `this.reads` (`:80,159`) retains up to ~1.5 KB of `lastText` + metadata for every thread ever read across all machines with zero eviction (`.delete()`/`.clear()` never called).
- `this.scheduleOf` (`:85,268`) deletes entries only for threads still in `candidates`; settled, >72h, or rolled-off scheduled threads accumulate forever (~1,440 leaked entries/month for one 30-min per-run schedule).
- `this.dismissed` (`:81,368`) only deletes on `mark_unread`, never when threads age out or advance runs; `this.remote`, `this.projects`, `this.schedules`, and `this.firstSeen` are never pruned when an environment is unlinked.

**Recommended fix:**
Prune `this.reads`, `this.dismissed`, and (when online) `this.scheduleOf` against active/recent thread keys or a bounded LRU/TTL cap after each snapshot, and prune per-environment maps against current `environments`.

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

### REL-24: Major test-coverage blind spots in `tools/check.js` and broken/fragile helper scripts (`make-icons.py`, `pipeline-test.js`, `electron-node.js`, `toast-test.js`)

- **Status:** New
- **Severity:** Medium
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `tools/check.js` (lines 1–131); `package.json` (line 12); `tools/make-icons.py` (lines 1–114); `tools/pipeline-test.js` (lines 12, 52, 56); `tools/electron-node.js` (lines 5–6); `tools/toast-test.js` (lines 4–11)

**Evidence:**
- `tools/check.js` (the sole test suite for `npm run check`) only exercises happy-path `watcher.js` and isolated `deriveState`/`diffSnapshots` calls. It has **0% test coverage** of `src/main.js`, `src/preload.js`, `src/t3client.js`, `src/builder.js`, `src/codex-appserver.js`, `src/pets.js`, `src/platform.js`, renderer escaping, `TaskSource.snapshot()`, `fallback()`, `readThread()`, `scheduleList()`, `act()`, `NULL` `payload_json`, and `SQLITE_BUSY`—explaining why `REL-06`–`REL-10` and `SEC-01`–`SEC-11` went undetected. Also skips `db.close()`/`fs.rmSync(dir)` if any assertion fails (lines 9–70).
- `package.json:12` (`"icons": "python tools/make-icons.py"`): Fails immediately on macOS (verified: `python` not found; only `python3` exists). `tools/make-icons.py` also uses CRLF line endings, doesn't guard `getbbox() is None` (lines 29, 92), and opens `SRC` without `with`.
- `tools/pipeline-test.js:12,56`: Never cleans up auto-created `os.tmpdir()` directories and logs `validation ok: v.ok` without asserting `v.ok === true` (exiting `0` on validation failure).
- `tools/electron-node.js:5-6`: Exits `1` silently without printing `r.error.message` if Electron fails to spawn; `tools/toast-test.js:4-11` waits 6s even when notifications fail or are unsupported.

**Recommended fix:**
Wrap `check.js` temp-DB cleanup in `try/finally` and expand automated tests (`node:test`) to cover `t3client.js`, `tasks.js` orchestration, `watcher.js` fault injection, `pets.js`, `platform.js`, `builder.js` concurrency, and IPC/settings validators; invoke `make-icons.py` via `defaultPython()`; assert `v.ok === true` and clean up temp dirs in `pipeline-test.js`; log `r.error` in `electron-node.js`.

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

---

### REL-25: Stale notification click opens malformed `t3code://` URL on the wrong machine

- **Status:** New
- **Severity:** Low
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `src/main.js` (`openThread`, lines 191–197; `poll`, line 390; `t3:openThread`, line 520)

**Evidence:**
- `src/main.js:390`: `toast(..., () => openThread(e.thread.key));`
- `src/main.js:191-197`:
  ```js
  const t = snapshot && snapshot.threads.find(x => x.key === key || x.id === key);
  const env = (t && t.envId) || localEnvironmentId();
  const id = (t && t.id) || key;
  shell.openExternal(`t3code://threads/${encodeURIComponent(env)}/${encodeURIComponent(id)}`).catch(() => focusT3());
  ```

**Why it is a problem:**
If a thread settles, is snoozed, archives, or rolls off `snapshot.threads` before the user clicks its OS notification, `t` is `undefined`: `env` falls back to `localEnvironmentId()` (wrong machine for linked threads) and `id` falls back to the composite `key` (`"<envId>/<threadId>"`), opening a malformed `t3code://threads/<localEnvId>/<envId>%2F<threadId>` URL. Similarly, `t3:openThread` IPC forwards arbitrary unbounded `key` strings when not found in `snapshot.threads`.

**Recommended fix:**
Capture `e.thread.envId` and `e.thread.id` directly in the notification click closure (and parse composite `key` cleanly), and restrict `t3:openThread` IPC to known threads or validated IDs.

---

### REL-26: Packaging asset bloat, macOS/Windows polish bugs, renderer background timers/hygiene, and `README.md` documentation drift

- **Status:** New
- **Severity:** Low
- **Last checked:** 2026-12-08
- **Checked with:** Gemini 4 Neon, extra-high reasoning
- **Affected:** `package.json` (lines 47–55); `src/main.js` (lines 218–219, 334, 524, 618); `src/builder.js` (lines 82, 158, 226); `src/codex-appserver.js` (line 22); `src/renderer/panel.js` (lines 55–58, 89–96, 122, 262, 310–316, 444); `src/renderer/pet.js` (lines 91, 182, 320–332); `src/renderer/sprite.js` (line 11); `README.md` (lines 38, 43, 58–59, 78, 142–143)

**Evidence:**
- **Packaging (`package.json:47-55`):** `"files": ["src/**/*", "assets/**/*", "package.json"]` overrides `electron-builder`'s exclusion of `buildResources: "assets"`, packing ~1.62 MB of build-only files (`assets/brand/logo-source.png`, `assets/icon-1024.png`, `assets/icon.ico`) into `app.asar` and risking silently bundling future build/signing files placed in `assets/`.
- **Platform polish:** `src/main.js:218-219,334` puts `petWin` at `'screen-saver'` on all macOS Spaces while `panelWin` stays at `'floating'` on one Space (pet renders over panel; clicking pet in full-screen Space opens panel on another Space). `ensureWindowsShortcut` (`src/main.js:618`) writes relative to CWD if `process.env.APPDATA` is unset. `pet:setVisible` (`src/main.js:524`) writes `source` into `pet-events.log` without stripping `\r`/`\n`.
- **Renderer & disk hygiene:** Hidden `panelWin` keeps `avatar`/`emptyPet` `MiniSprite` timers and the 30s `render` interval ticking continuously (`panel.js:55-58,262`); `ago()`/`every()` (`panel.js:89-96,310-316`) render `NaN` on malformed inputs; `pet.js:320-332` can leave `setIgnoreMouseEvents(false)` stuck on blur without `mouseleave`; `panel.js:444` / `pet.js:91` / `sprite.js:11` interpolate URLs into HTML/CSS strings instead of safe DOM/CSS APIs; `RUNS_DIR` (`builder.js:158,226`) never cleans up old run folders; and `builder.js:82` / `codex-appserver.js:22` call `.toString('utf8')` on raw chunks instead of `StringDecoder`.
- **`README.md` drift:** States `Node.js 20 or newer` (L43) while `electron@45.4.1` requires `>=22.12.0`; recommends macOS `right-click -> Open` (L38, removed in macOS Sequoia 15+ in favor of *System Settings -> Privacy & Security -> Open Anyway*); names the dev Windows shortcut `T3 Pet` instead of `T3 Pet (dev).lnk` (L58–59 vs `main.js:618`); says the header paw button recovers a lost pet (L78) when it only toggles show/hide; and lists 3 thread actions (L142–143) while `src/tasks.js:363` allows 7 (`settle`, `unsettle`, `mark_unread`, `snooze`, `pin`, `unpin`, `dismiss`).

**Recommended fix:**
Separate `buildResources` from runtime `assets` (or narrow `build.files`), align macOS window level/workspace settings, pause `panelWin` timers on `'hide'`, guard `APPDATA`/`NaN`/log newlines, add `RUNS_DIR` retention + `StringDecoder`, and bring `README.md` into sync with current behavior.

---

## Verified as Solid

- **Core Electron isolation defaults & preload shape (`src/main.js:277,332`, `src/preload.js`):** `contextIsolation: true` and `nodeIntegration: false` are set on both windows (with Electron 45 defaulting `sandbox` and `webSecurity` to `true`), and `contextBridge.exposeInMainWorld` exposes fixed wrappers rather than raw `ipcRenderer` or Node primitives.
- **Renderer XSS escaping on untrusted T3 data (`src/renderer/panel.js`, `src/renderer/pet.js`):** All untrusted strings from local/linked T3 threads, schedules, projects, machine labels, error messages, and pet metadata rendered via `innerHTML` pass through `esc()` (`& < > "`) into text nodes or double-quoted attributes; no direct XSS vector from prompt-injected thread content was found.
- **`shell.openExternal` scheme enforcement (`src/main.js:188,196,519`):** Hardcoded to `t3code://`, `t3code://threads/<enc>/<enc>`, and `https://github.com/pingdotgg/t3code` (no arbitrary `file://`/`smb://` URL execution via `openExternal`).
- **Thread-action MCP tool allowlist (`src/tasks.js:362-383`, `src/main.js:120-130`):** Full-access `actions` calls hardcode `t3_thread_organize`, allowlist `action`, resolve `threadId`/`environmentId` solely from server-sourced snapshots, isolate `read` and `actions` into separate `McpSession` instances, and strip `keys`/`secrets` from `publicSettings()`.
- **SQLite query parameterization & handle cleanup (`src/watcher.js`):** All 8 SQL queries use static literals with `?` parameter binding (zero SQL injection), open with `{ readOnly: true }`, and close handles unconditionally in `finally`.
- **OAuth PKCE & no local callback server (`src/t3client.js:251-263`):** Uses 32-byte CSPRNG PKCE `S256`, 16-byte CSPRNG `state`, and a synthetic discard-port redirect URI without opening a listening socket; bearer tokens are never passed on CLI argv or logged in normal paths.
- **Supply chain & lockfile integrity (`package.json`, `package-lock.json`, `.npmrc`):** Zero runtime npm dependencies (all 283 locked packages are `dev: true` and excluded from `app.asar`); all 283 lockfile tarballs resolve over HTTPS from `registry.npmjs.org` with `sha512` integrity hashes; `tools/`, `node_modules/`, `.git/`, and `.npmrc` are excluded from `app.asar`.
- **Cross-machine mute isolation & single-instance lock (`src/tasks.js:53-56`, `src/main.js:18-21,562-572`):** Mutes are keyed by `<environmentId>/<id>` (preventing cross-machine collisions) and mutated atomically one key at a time; single-instance locking runs before window/timer initialization; corrupt `settings.json` is backed up before falling back to defaults.

## Coverage & Uncertainty Notes

- **v2 `hatch-pet` skill script compatibility (`src/builder.js:242,295-307`):** The external `~/.codex/skills/hatch-pet/scripts/` directory is not part of this repository and is not installed on this host, so v2 skill script behavior could not be audited directly. Verify against upstream v2 `hatch-pet` scripts that (a) all look-direction jobs use a `look-` `kind` prefix, (b) no standard row depends on a `look-` job, and (c) `extract_strip_frames.py --states all` and `validate_atlas.py` succeed when rows 9–10 are absent.
- **Undocumented T3 Code contracts (`src/t3client.js`, `src/watcher.js`, `src/tasks.js`):** T3 Code's `--subject mcp-client` CLI flag, local `statev2.sqlite` schema, and `t3_thread_list` `includeSubagents: false` behavior are undocumented upstream contracts (`README.md:115-116`); whether T3 Code's CLI supports scoping down the 5-minute setup session or revoking unused pairing tokens (`SEC-03`) depends on T3 Code's server implementation.
- **Dependabot alerts API:** `gh api repos/arsotirchellis/t3-pet/dependabot/alerts?state=open` returned HTTP 403 (`Dependabot alerts are disabled for this repository`); dependency advisories were instead checked directly via `npm audit --package-lock-only --json`.
