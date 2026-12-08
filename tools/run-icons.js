// Cross-platform runner for tools/make-icons.py using platform.defaultPython().
// Usage: node tools/run-icons.js [args...]
const path = require('path');
const { spawnSync } = require('child_process');
const { defaultPython } = require('../src/platform');

const py = defaultPython();
const script = path.join(__dirname, 'make-icons.py');
const r = spawnSync(py, [script, ...process.argv.slice(2)], { stdio: 'inherit', shell: false });
if (r.error) {
  console.error(`Failed to run ${py} ${script}: ${r.error.message}`);
  console.error('Make sure Python 3 with Pillow (PIL) is installed and available on PATH.');
  process.exit(1);
}
process.exit(r.status === null ? 1 : r.status);
