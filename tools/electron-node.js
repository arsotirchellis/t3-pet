// Runs a script with Electron's bundled Node (which includes node:sqlite) on any OS.
// Usage: node tools/electron-node.js <script> [args...]
const { spawnSync } = require('child_process');

let electron;
try {
  electron = require('electron'); // path to the Electron binary when required from Node
} catch (e) {
  console.error(`Failed to locate Electron binary (${e && e.message ? e.message : e}). Run "npm ci" first.`);
  process.exit(1);
}

const r = spawnSync(electron, process.argv.slice(2), {
  stdio: 'inherit',
  shell: false,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
if (r.error) {
  console.error(`Failed to launch Electron Node runtime: ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status === null ? 1 : r.status);
