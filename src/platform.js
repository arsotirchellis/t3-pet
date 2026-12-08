// Small platform helpers so the rest of the app stays the same on Windows, macOS and Linux.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const DEFAULT_MAC_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';

function isExistingFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function defaultPython() {
  return IS_WIN ? 'py' : 'python3';
}

/** Where T3 Code's desktop app usually lives. Returns the first that exists, else the most likely one. */
function defaultT3App() {
  const candidates = IS_WIN
    ? ['T3 Code (Beta).exe', 'T3 Code.exe'].map(n => path.join(process.env.LOCALAPPDATA || '', 'Programs', 't3code', n))
    : IS_MAC
      ? ['/Applications/T3 Code (Beta).app', '/Applications/T3 Code.app', path.join(os.homedir(), 'Applications', 'T3 Code (Beta).app'), path.join(os.homedir(), 'Applications', 'T3 Code.app')]
      : [];
  return candidates.find(p => fs.existsSync(p)) || candidates[0] || '';
}

/** Bring T3 Code to the front (or start it). Calls onFail() when that did not work. */
function openT3App(appPath, onFail = () => {}) {
  try {
    if (IS_MAC) {
      let validMacApp = false;
      if (typeof appPath === 'string' && appPath.endsWith('.app')) {
        try { validMacApp = fs.statSync(appPath).isDirectory(); } catch {}
      }
      const child = spawn('/usr/bin/open', validMacApp ? ['-a', appPath] : ['-a', 'T3 Code (Beta)'], { stdio: 'ignore' });
      child.on('error', onFail);
      child.on('exit', code => { if (code !== 0) onFail(); }); // `open` exits 1 when it cannot find the app
      return;
    }
    if (typeof appPath === 'string' && isExistingFile(appPath) && (!IS_WIN || appPath.toLowerCase().endsWith('.exe'))) {
      const child = spawn(appPath, [], { detached: true, stdio: 'ignore' });
      child.on('error', onFail);
      child.unref();
      return;
    }
  } catch {}
  onFail();
}

function sanitizeMacPath(envPath) {
  const seen = new Set();
  const clean = [];
  for (const seg of String(envPath || '').split(':')) {
    if (!seg || !seg.startsWith('/') || seg.includes('..') || /[\x00-\x1F\x7F]/.test(seg)) continue;
    if (seen.has(seg)) continue;
    try {
      if (!fs.existsSync(seg) || !fs.statSync(seg).isDirectory()) continue;
    } catch {
      continue;
    }
    seen.add(seg);
    clean.push(seg);
  }
  return clean.length ? clean.join(':') : DEFAULT_MAC_PATH;
}

/**
 * Resolve `codex` into a direct `{ cmd, args, env? }` invocation that never needs `shell: true`.
 * On Windows, searches PATH (or an explicit path) for `.exe` first, then parses npm `.cmd` shims
 * into a direct Node invocation of their `.js` entrypoint.
 */
function resolveCodexCommand(codexCmd) {
  if (typeof codexCmd !== 'string') throw new Error('Invalid Codex command.');
  const raw = codexCmd.trim();
  if (!raw || /[\x00-\x1F\x7F]/.test(raw)) throw new Error('Invalid Codex command.');
  if (!IS_WIN) return { cmd: raw, args: ['app-server'] };

  const pathDirs = String(process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map(d => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const findNodeExe = preferDir => {
    if (preferDir) {
      const sibling = path.join(preferDir, 'node.exe');
      if (isExistingFile(sibling)) return { cmd: sibling, env: null };
    }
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
  };

  const resolveNpmCmdShim = cmdPath => {
    const body = fs.readFileSync(cmdPath, 'utf8');
    const match = body.match(/"(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:[cm]?js))"/i)
      || body.match(/(?:%dp0%|%~dp0)[\\/]?([^\s"\r\n]+\.(?:[cm]?js))/i);
    if (!match) throw new Error(`Codex command shim cannot be invoked without a shell: ${cmdPath}`);
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    if (/[\x00-\x1F\x7F]/.test(scriptPath) || !isExistingFile(scriptPath)) {
      throw new Error(`Codex script target not found: ${scriptPath}`);
    }
    const node = findNodeExe(path.dirname(cmdPath));
    if (!node) {
      throw new Error(`Node.js (node.exe) was not found on PATH to run ${cmdPath}`);
    }
    return { cmd: node.cmd, args: [scriptPath, 'app-server'], ...(node.env ? { env: node.env } : {}) };
  };

  const lower = raw.toLowerCase();
  const hasPathSep = raw.includes('\\') || raw.includes('/') || path.isAbsolute(raw);
  if (hasPathSep) {
    if (lower.endsWith('.exe')) {
      if (isExistingFile(raw)) return { cmd: raw, args: ['app-server'] };
      throw new Error(`Codex executable not found: ${raw}`);
    }
    if (lower.endsWith('.cmd')) {
      if (isExistingFile(raw)) return resolveNpmCmdShim(raw);
      throw new Error(`Codex command shim not found: ${raw}`);
    }
    if (isExistingFile(raw + '.exe')) return { cmd: raw + '.exe', args: ['app-server'] };
    if (isExistingFile(raw + '.cmd')) return resolveNpmCmdShim(raw + '.cmd');
    throw new Error(`Codex executable not found: ${raw}`);
  }

  if (!lower.endsWith('.cmd')) {
    const exeName = lower.endsWith('.exe') ? raw : `${raw}.exe`;
    for (const dir of pathDirs) {
      const candidate = path.join(dir, exeName);
      if (isExistingFile(candidate)) return { cmd: candidate, args: ['app-server'] };
    }
  }
  if (!lower.endsWith('.exe')) {
    const cmdName = lower.endsWith('.cmd') ? raw : `${raw}.cmd`;
    for (const dir of pathDirs) {
      const candidate = path.join(dir, cmdName);
      if (isExistingFile(candidate)) return resolveNpmCmdShim(candidate);
    }
  }
  throw new Error(`Could not find Codex executable: ${raw}`);
}

/**
 * macOS, run from source (`npm start`): start at sign-in through a per-user LaunchAgent.
 * app.setLoginItemSettings registers the running bundle only (here the bare Electron.app, which would
 * open Electron's default window), and its path/args options are Windows-only. The agent runs Electron
 * with this app's folder and the PATH of the current session, so `codex` and `python3` resolve as in a
 * terminal. Returns true when the agent file matches `on`.
 */
function setMacDevLoginItem(on, { label, execPath, appPath, envPath, agentsDir }) {
  const dir = agentsDir || path.join(os.homedir(), 'Library', 'LaunchAgents');
  const file = path.join(dir, `${label}.plist`);
  try {
    if (!on) {
      fs.rmSync(file, { force: true });
      return true;
    }
    const x = v => String(v)
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const safePath = sanitizeMacPath(envPath);
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${x(label)}</string>
  <key>ProgramArguments</key>
  <array><string>${x(execPath)}</string><string>${x(appPath)}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${x(safePath)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, plist, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

/** Stop a child process and everything it started. */
function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  try {
    if (IS_WIN) {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      killer.on('error', () => {});
    } else {
      const sendSignal = sig => {
        try {
          process.kill(-pid, sig);
        } catch {
          try { child.kill(sig); } catch {}
        }
      };
      sendSignal('SIGTERM');
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          sendSignal('SIGKILL');
        }
      }, 2000);
      if (typeof timer.unref === 'function') timer.unref();
      if (typeof child.once === 'function') {
        child.once('exit', () => clearTimeout(timer));
      }
    }
  } catch {}
}

module.exports = { IS_WIN, IS_MAC, defaultPython, defaultT3App, openT3App, resolveCodexCommand, killTree, setMacDevLoginItem };
