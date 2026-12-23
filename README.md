<p align="center"><img src="assets/icon.png" width="96" alt="T3 Pet icon"></p>

<h1 align="center">T3 Pet</h1>

<p align="center">A desktop pet for <a href="https://github.com/pingdotgg/t3code">T3 Code</a>. It sits on your screen, watches your threads on this computer <em>and every linked machine</em>, and tells you when something needs a decision or is done.</p>

> **Unofficial.** T3 Pet is a community project, not made by or affiliated with the T3 Code team.

## What it does

- **Always-on live status + hover expansion.** Active, approval-needed, and blocked threads stay visible above your pet (capped cleanly at 5 rows), and hovering expands full details, quick actions, and finished threads.
- **Minimal below-pet quick dock & inline composer.** A compact pill beneath your pet (`New` | `Voice` | `Tasks`) morphs in place into a sleek borderless composer or voice recorder without covering your status bubble above the pet, defaulting to your most recently used project.
- **Voice dictation inherited from T3 Code.** Click the waveform shortcut under your pet (or inside the composer, or **Dictate new thread…** in the menu bar) to capture audio and transcribe it directly through T3 Code's native transcription setup (local model with live streaming preview, configured cloud speech provider, or macOS Apple Speech, plus optional T3 transcript cleanup) with no duplicate voice settings in T3 Pet.
- **Live T3 Code theme sync.** Automatically mirrors your active T3 Code theme, light/dark appearance, accent colors, and fonts in real time.
- **Live task view across linked machines.** Running, waiting, failed and finished threads from this computer and from every environment you linked in T3 (for example your laptop and a desktop), grouped and labelled by machine.
- **Nudges, not noise.** A badge and a pet speech bubble when a thread needs your approval or answer, finishes with a question for you, fails, or completes. Nothing for what was already true at start-up.
- **One click to the thread.** Click a task in the bubble or the panel and T3 opens that exact thread (`t3code://threads/<environment>/<thread>`), on whichever machine it runs.
- **Settle, mark unread, snooze** from the bubble or panel (optional, see [Thread actions](#thread-actions)).
- **Scout & custom Codex pets.** Ships with **Scout** (a sci-fi explorer droid) as the default pet, with calm idle, working, asking, failed, and happy poses — or hatch your own pet from a description or reference image (every Codex pet works too).

## Install

Requirement: [T3 Code](https://github.com/pingdotgg/t3code) installed and opened at least once.

### Installer (recommended)

Download the latest file from [Releases](https://github.com/arsotirchellis/t3-pet/releases):

- **Windows:** `T3-Pet-Setup.exe`. Run it; it installs for your user only (no admin rights),
  adds Start Menu and desktop shortcuts, and starts T3 Pet. The builds are not code-signed yet, so Windows
  SmartScreen may say *Windows protected your PC*: choose **More info → Run anyway**. Uninstall it from
  Settings → Apps.
- **macOS:** `T3-Pet-arm64.dmg` (Apple silicon) or `T3-Pet-x64.dmg` (Intel). Open it and drag
  **T3 Pet** to Applications. The first signed version is installed manually from a DMG. When the
  release includes the signed update feeds described below, later versions can be downloaded and
  installed from T3 Pet with **Restart to update**. Ad-hoc releases are installed from their DMGs.
  Ad-hoc signed builds are not notarized, so macOS Gatekeeper may block the first launch. Open
  **System Settings → Privacy & Security** and choose **Open Anyway** (on macOS before Sequoia 15,
  right-click the app and choose **Open**). T3 Pet runs in the menu bar (no Dock icon).

### Updates

T3 Pet checks the latest stable GitHub release when it starts and every six hours. When a new version
is available, its task panel shows an **Update** button; **Settings → Updates** also has **Check for
updates**. Ad-hoc macOS and Windows updates download the matching installer and verify the SHA-256
checksum published with the release before opening it. Ad-hoc macOS updates require quitting T3 Pet
and replacing the app in Applications from the disk image. Signed macOS releases use Electron's
updater and offer **Restart to update** after the download finishes. When running from source, the
button opens the release page instead of replacing the installed app.

### Signed macOS updates (maintainer setup)

Developer ID releases support downloading an update in the background and **Restart to update**.
The first Developer ID signed version must be installed manually. Subsequent releases must use
the same Apple signing team and app identifier.

In GitHub Actions, configure these repository secrets:

- `MAC_CSC_LINK` — base64-encoded Developer ID Application certificate exported as a password-protected P12.
- `MAC_CSC_KEY_PASSWORD` — the P12 password.
- `APPLE_ID` and `APPLE_APP_SPECIFIC_PASSWORD` — the notarization account credentials.

Configure repository variables `MAC_CSC_NAME` (the identity name, for example `Example Maintainer (ABCDEFGHIJ)`; a leading `Developer ID Application:` is also accepted),
`APPLE_TEAM_ID`, and `MAC_SIGNED_UPDATES=true`. These settings belong to the maintainer.
The release workflow then builds signed, hardened, notarized DMGs and ZIPs plus
`releases-arm64.json` and `releases-x64.json`. All files must be uploaded to the same GitHub release.
Signing or notarization failures stop the signed build.

For a local signed build using your login Keychain Developer ID certificate and an
`xcrun notarytool` keychain profile, run `CSC_NAME="..." APPLE_KEYCHAIN_PROFILE="..." node tools/build-mac.js --signed --local`
(or pass the CI environment variables above with `node tools/build-mac.js --signed`). For an end-to-end test, install the older of two signed
versions in Applications, publish the newer version and its feeds, then choose
**Check for updates** and **Restart to update**. Confirm that the app reopens with the newer
version and retained settings. Repeat for arm64 and x64. Unit tests cover the native updater
events and restart cleanup. The replacement and macOS trust checks require the signed builds.

### From source

Needs [Node.js](https://nodejs.org) 22.12 or newer.

```bash
git clone https://github.com/arsotirchellis/t3-pet.git
cd t3-pet
npm ci
npm start
```

Build the installers yourself with `npm run dist:win` (on Windows) or `npm run dist:mac` (on a Mac);
they land in `dist/`.

Works on **Windows** and **macOS**. On first start T3 Pet asks T3 for a read-only sign-in (no prompt;
see below) and greets you with **Scout**, the default pet.

- **macOS:** T3 Pet lives in the menu bar (no Dock icon). Its sign-ins and API keys are kept
  encrypted with a Keychain item named *T3 Pet Safe Storage*.
  - **Keychain prompt after changing signing identity.** Moving from an ad-hoc build to the first
    Developer ID signed build can prompt macOS to allow access to *T3 Pet Safe Storage*. Enter your
    Mac login password and choose **Always Allow**. Releases signed by the same Developer ID identity
    should keep that access. If you use ad-hoc builds, their changing signatures can prompt again.
  - If an ad-hoc update repeatedly prompts for Keychain access, quit T3 Pet and run
    `security delete-generic-password -s "T3 Pet Safe Storage"`, then reopen and sign in again.
    This removes the encryption key, so saved credentials must be entered again.
  - **Menu bar icon behind the notch.** On a MacBook with a camera notch and a full menu bar, macOS
    can hide the icon behind the notch. Right-click the pet for the same menu.

To start it with your computer: Settings → *Start when I sign in*. On macOS, when you run from source,
this adds `~/Library/LaunchAgents/dev.t3pet.desktop.plist`, and macOS shows a one-time
"App Background Activity" notice for *Electron*. Turn the setting off to remove the file.

Lost the pet? The paw button in the panel's header toggles showing or hiding the pet; **Settings →
Bring pet back** (also in the tray / menu bar menu) moves it back to the bottom-right corner and
rebuilds its window.

## Connect to T3 and your other machines

There is nothing to set up in T3 Pet itself:

1. Install [T3 Code](https://github.com/pingdotgg/t3code) and open it once. T3 Pet finds it and signs in
   by itself (read-only, see below).
2. To see threads from another computer too, link the machines in T3 Code, not in the pet:
   - On each machine: T3 Code → Settings → Labs → turn on **Linked environments**.
   - On this computer: T3 Code → Settings → Connections → link the other machine (choose **Full access** if you want T3 Pet to settle or organize full-access threads on that machine).
   - T3 Pet shows the new machine within about a minute, or at once when you click **Check again**.

If something is missing, the pet says what and offers the fix: **Open T3 Code** (or **Get T3 Code** when
T3 is not installed) and **Check again**. Settings → *Connection* lists each machine, why a machine
can't be reached (for example an expired link), and the same linking steps.

## How it reads T3

T3 Pet uses T3's own tool interface, the same `/mcp` tools T3's `t3 thread` CLI uses
(`t3_environment_links`, `t3_thread_list`, `t3_thread_read`, `t3_project_list`):

1. On first start it runs `t3 auth session issue --subject mcp-client --scope orchestration:read`
   through T3's bundled CLI (`~/.t3/bin/t3`). That creates a **read-only** sign-in called
   **T3 Pet (read-only)**, valid 30 days and renewed automatically. You can see and revoke it in
   T3 → Settings → Sharing & access.
2. Every few seconds it lists threads on this computer and, through T3's existing links, on every linked
   environment. It reads the newest message of a thread only when that thread changes.
3. It never reads subagent or delegated child threads (reading a child's result marks it delivered).
4. On this computer it also reads T3's local database (read-only) for one detail the tools don't expose:
   when you last opened a thread, so "finished, unread" is exact. On linked machines a finished thread
   counts as unread for 30 minutes, matching T3's own auto-read.

If the tool route is unavailable (T3 not running, CLI missing), the pet falls back to this computer's
database only and says so.

> The `--subject mcp-client` flag is what T3's MCP endpoint expects from tool clients today. It is
> not a documented contract, so a future T3 update may change it.

## Mute projects and schedules

Some threads are noise, for example an automation that T3 runs every 30 minutes. Mute them:

- **From a task:** hover it in the panel and click the bell. A thread that a T3 scheduled task made mutes
  that schedule; any other thread mutes its project.
- **In Settings → Muted projects and schedules:** a switch for each T3 scheduled task (with how often it
  runs) and each recent project, on every machine.

A muted thread does not change the pet, its bubble or the badge. It still shows
under *Recent quiet threads* with a *Muted* tag, where the bell unmutes it. T3 Pet finds a schedule's
threads by the schedule's own thread, or by the schedule's project and title.

## Thread actions

Thread actions let you organize threads directly from the pet and panel. T3 only lets a caller organize
threads that run at or below the caller's own access level, and most threads run at full access, so the
pet needs a **full-access** sign-in for these. Turn it on in Settings → *Thread actions* (you will be
asked to confirm in an OS confirmation dialog first). T3 Pet then:

1. asks the owner CLI for a 5-minute setup session,
2. mints a one-time approval code for **T3 Pet (actions)** and signs in through T3's MCP OAuth flow,
3. revokes the setup session at once.

The sign-in lasts 30 days and appears in T3 → Settings → Sharing & access. For threads on a linked machine, T3 also enforces that machine's environment link access level, so organizing `full-access` remote threads requires linking that machine with **Full access** in T3 Code (otherwise T3 Pet offers one-click **Open in T3** or local **Hide here**). A full-access token can also
start threads and run commands, so it never leaves the app's main process, is stored encrypted, and the
pet only exposes `t3_thread_launch` (starting a new thread from the pet composer) and the fixed
`t3_thread_organize` actions (`settle`, `unsettle`, `mark unread`, `snooze`, `pin`/`unpin`), plus local
`hide/dismiss` (which hides a thread from the pet until its run changes without writing to T3). *Turn off* revokes it.

## Pets

T3 Pet ships with **Scout**, a compact white-ceramic and brushed-titanium sci-fi bipedal explorer droid, as the default pet (`assets/pets/scout`).

A pet is a folder with `pet.json` and an 8×9 sprite sheet (`1536×1872`, cells of `192×208`), the
Codex pet format. T3 Pet reads `~/.codex/pets/` (or `$CODEX_HOME/pets/`) plus its bundled pets; a
Codex pet with the same id wins. Drop a pet folder there, or hatch one. Version 2 pets (8×11, `1536×2288`, two extra rows of look directions) work too; T3 Pet
uses their first 9 rows. With a version 2 `hatch-pet` skill, the FAL and Venice route still makes a
standard 8×9 pet: it skips the look-direction images.

### Hatch a pet

Panel → **Build**: name, look, optional reference image, style and engine. A pet is 10 images: a main
look and 9 poses (idle, walk right/left, wave, jump, failed, waiting, working, review).

| Engine | How | Needs |
| --- | --- | --- |
| **Codex** (default) | Runs the `hatch-pet` skill through `codex app-server` (the built-in image tool is only offered to app-server clients). Checks first that your plan includes image generation. | The Codex CLI signed in, the `hatch-pet` skill in `~/.codex/skills/` |
| **FAL** | `openai/gpt-image-2.6/sunburst/edit`, grounded on the main look for every pose | FAL API key (Settings) |
| **Venice** | `gpt-image-2-6-sunburst-edit` (multi-edit) and `gpt-image-2-6-sunburst` | Venice API key (Settings) |

With *Codex first, then FAL, then Venice*, a Codex failure (for example no image generation on your
plan) moves to FAL, and each image that fails on FAL is retried on Venice without redoing finished ones.
The FAL and Venice route reuses the `hatch-pet` skill's own scripts for set-up, frame extraction, atlas
assembly, validation and the contact sheet, so it needs Python 3 with Pillow (`pip install pillow`).
API keys are stored encrypted by the OS (Windows DPAPI, macOS Keychain). FAL and Venice charge per image.

## Settings worth knowing

| Setting | Default | |
| --- | --- | --- |
| Motion | Calm | *Calm* plays each mood slowly and then rests; *Lively* loops nonstop |
| Same size in every pose | On | Scales each animation row to the idle pose, so the pet doesn't grow while you drag it |
| Check this computer / linked machines | 3 s / 10 s | |
| Show threads active in the last | 72 h | |
| Data source | T3 tools | or *this computer's T3 database only* |

## Develop

```bash
npm run check          # state rules + database fallback, against synthetic data
npm run snapshot       # print what the pet sees now (uses a temporary read-only session, then revokes it)
npm run test:pipeline  # offline pet build: synthetic images through the real hatch-pet scripts
npm run icons          # rebuild the app and tray icons from assets/brand/logo-source.png (Python + Pillow)
```

```text
src/main.js            Electron main: windows, tray, polling, IPC, encrypted secrets
src/t3client.js        T3 MCP client: read-only session, actions sign-in, tool calls
src/tasks.js           task snapshot across machines and the state rules
src/watcher.js         local T3 database reader (fallback + "last opened" times) and snapshot diff
src/pets.js            finds Codex pets; the atlas contract
src/builder.js         pet builder: Codex (app-server) → FAL → Venice, hatch-pet scripts
src/codex-appserver.js minimal JSON-RPC client for `codex app-server`
src/platform.js        Windows / macOS differences
src/renderer/          pet window (pet.*), panel (panel.*), icons, mini sprite player
tools/                 checks, probes, icon generator
```

## Privacy

- Update checks request public release metadata directly from GitHub. Downloads use GitHub release assets.
- For thread watching, T3 Pet talks only to your local T3 server (which relays to your linked
  environments).
- When you hatch a pet, **Codex** (default) sends your prompt and any selected reference image through
  your Codex CLI (`workspace-write` sandbox scoped to the pet run folder) to OpenAI's Codex backend;
  **FAL** uploads any selected reference image to FAL's CDN before calling its image API; and **Venice**
  sends your prompt and reference image to Venice's image API.
- It writes nothing to T3 except the thread actions you click, and the sign-ins described above.

## Uninstall & revoke access

1. **Revoke T3 sessions:** Open T3 Code → **Settings → Sharing & access** and revoke
   **T3 Pet (read-only)** and (if enabled) **T3 Pet (actions)**.
2. **Windows:** Uninstall T3 Pet from **Settings → Apps**. The uninstaller attempts silent T3 session
   cleanup if `%USERPROFILE%\.t3\bin\t3.cmd` is present and prompts whether to delete `%APPDATA%\T3 Pet`
   (removing DPAPI-encrypted `settings.json`, logs, and `pet-runs/`). If you ran from source, you can
   also remove `%APPDATA%\Microsoft\Windows\Start Menu\Programs\T3 Pet (dev).lnk`.
3. **macOS:** Quit T3 Pet and drag **T3 Pet.app** to the Trash. To remove local credentials, settings,
   and startup files:
   - Delete the **T3 Pet Safe Storage** Keychain item in Keychain Access (or run
     `security delete-generic-password -s "T3 Pet Safe Storage"`).
   - Remove `~/Library/Application Support/T3 Pet`.
   - If you enabled *Start when I sign in* while running from source, remove
     `~/Library/LaunchAgents/dev.t3pet.desktop.plist`.

## Credits

- Based on [WinarG14/t3-pet](https://github.com/WinarG14/t3-pet). The Scout app icon, menu bar silhouette, default pet **Scout**, live T3 theme sync, always-on status bubble, and inline new-thread composer were built for this fork (`arsotirchellis/t3-pet`).

- [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools.
- The Codex pet format and the `hatch-pet` skill come from OpenAI Codex.
- Related projects that showed the way for desktop pets: [codex-pets-react](https://github.com/backnotprop/codex-pets-react),
  [contrueCT/codex-pet-desktop](https://github.com/contrueCT/codex-pet-desktop).

## License

[MIT](LICENSE)
