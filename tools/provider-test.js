// Live test of an image provider on jobs of a prepared hatch-pet run (default: base + idle row with FAL).
// Preferred: set FAL_KEY or VENICE_API_KEY in the environment.
// Run: FAL_KEY=... node tools/provider-test.js <run dir prepared by prepare_pet_run.py> [--provider fal|venice] [--jobs base,idle] [--key-file <path>]
const fs = require('fs');
const path = require('path');
const { PetBuilder } = require('../src/builder');
const { defaultPython } = require('../src/platform');

const ALLOWED_PROVIDERS = new Set(['fal', 'venice']);
const ENV_KEY_FOR = { fal: 'FAL_KEY', venice: 'VENICE_API_KEY' };

function usage() {
  console.error('Usage: FAL_KEY=... node tools/provider-test.js <run dir> [--provider fal|venice] [--jobs base,idle] [--key-file <path>]');
  console.error('       (Use FAL_KEY for --provider fal, VENICE_API_KEY for --provider venice.)');
}

function resolveInsideRunDir(baseDir, candidate) {
  if (typeof candidate !== 'string' || !candidate.trim() || path.isAbsolute(candidate)) return null;
  try {
    const realBase = fs.realpathSync(baseDir);
    const resolved = path.resolve(realBase, candidate);
    const rel = path.relative(realBase, resolved);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    let cur = path.dirname(resolved);
    while (cur !== realBase && !fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (fs.existsSync(cur)) {
      const realAnc = fs.realpathSync(cur);
      const ancRel = path.relative(realBase, realAnc);
      if (ancRel === '..' || ancRel.startsWith('..' + path.sep) || path.isAbsolute(ancRel)) return null;
    }
    if (fs.existsSync(resolved)) {
      const realTarget = fs.realpathSync(resolved);
      const targetRel = path.relative(realBase, realTarget);
      if (!targetRel || targetRel === '..' || targetRel.startsWith('..' + path.sep) || path.isAbsolute(targetRel)) return null;
      return realTarget;
    }
    return resolved;
  } catch {
    return null;
  }
}

let provider = 'fal';
let jobsArg = 'base,idle';
let keyFile = null;
const positional = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--provider') {
    if (i + 1 >= argv.length) { console.error('Missing value for --provider'); usage(); process.exit(1); }
    provider = argv[++i];
  } else if (a.startsWith('--provider=')) {
    provider = a.slice('--provider='.length);
  } else if (a === '--jobs') {
    if (i + 1 >= argv.length) { console.error('Missing value for --jobs'); usage(); process.exit(1); }
    jobsArg = argv[++i];
  } else if (a.startsWith('--jobs=')) {
    jobsArg = a.slice('--jobs='.length);
  } else if (a === '--key-file') {
    if (i + 1 >= argv.length) { console.error('Missing value for --key-file'); usage(); process.exit(1); }
    keyFile = argv[++i];
  } else if (a.startsWith('--key-file=')) {
    keyFile = a.slice('--key-file='.length);
  } else if (a === '--help' || a === '-h') {
    usage();
    process.exit(0);
  } else if (a.startsWith('--')) {
    console.error(`Unknown flag: ${a}`);
    usage();
    process.exit(1);
  } else {
    positional.push(a);
  }
}

if (!positional[0] || positional.length > 2) {
  console.error('Expected <run dir> argument.');
  usage();
  process.exit(1);
}
if (!ALLOWED_PROVIDERS.has(provider)) {
  console.error(`Invalid provider "${provider}". Must be "fal" or "venice".`);
  usage();
  process.exit(1);
}

const runDir = path.resolve(positional[0]);
if (!keyFile && positional[1]) keyFile = positional[1];

const envVar = ENV_KEY_FOR[provider];
let key = (process.env[envVar] || '').trim();
if (!key && keyFile) {
  console.error(`Warning: reading API key from file is deprecated; prefer setting the ${envVar} environment variable.`);
  try {
    key = fs.readFileSync(keyFile, 'utf8').trim();
  } catch (e) {
    console.error(`Failed to read key file "${keyFile}": ${e.message}`);
    process.exit(1);
  }
}
if (!key) {
  console.error(`Missing API key for ${provider}. Set ${envVar} in the environment (or pass --key-file <path>).`);
  usage();
  process.exit(1);
}

const ids = jobsArg.split(',').map(s => s.trim()).filter(Boolean);
if (!ids.length) {
  console.error('No job IDs specified.');
  usage();
  process.exit(1);
}

const b = new PetBuilder({ runsDir: runDir, getKey: () => key, getSettings: () => ({ pythonCmd: defaultPython() }) });
b.on('update', () => {});

(async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'imagegen-jobs.json'), 'utf8'));
  const jobs = Array.isArray(manifest && manifest.jobs) ? manifest.jobs : [];
  for (const id of ids) {
    const job = jobs.find(j => j && j.id === id);
    if (!job) throw new Error(`Job "${id}" was not found in imagegen-jobs.json.`);
    const out = resolveInsideRunDir(runDir, job.output_path);
    if (!out) throw new Error(`Job "${id}" output_path escapes runDir: ${job.output_path}`);
    const t0 = Date.now();
    try {
      const bytes = await b.generateJob(runDir, job, provider, job.prompt_file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, bytes);
      if (id === 'base') {
        fs.mkdirSync(path.join(runDir, 'references'), { recursive: true });
        fs.copyFileSync(out, path.join(runDir, 'references', 'canonical-base.png'));
      }
      console.log(`${provider} ${id}: OK ${bytes.length} bytes in ${Math.round((Date.now() - t0) / 1000)}s -> ${out}`);
    } catch (e) {
      console.error(`${id}: FAILED ${e.message}`);
      console.error(b.state.log.slice(-6).join('\n'));
      process.exit(1);
    }
  }
})().catch(e => {
  console.error(e && e.message ? e.message : String(e));
  process.exit(1);
});
