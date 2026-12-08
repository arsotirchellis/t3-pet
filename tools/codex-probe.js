// Probe: does `codex app-server` give the built-in image_gen tool? With "--generate" it makes one image.
// Run: node tools/codex-probe.js [work dir] [model] [--model <model>] [--generate]
const fs = require('fs');
const path = require('path');
const { CodexAppServer } = require('../src/codex-appserver');

function usage() {
  console.error('Usage: node tools/codex-probe.js [work dir] [model] [--model <model>] [--generate]');
}

let generate = false;
let model;
const positional = [];
let endOfFlags = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!endOfFlags && a === '--') {
    endOfFlags = true;
    continue;
  }
  if (!endOfFlags && a.startsWith('--')) {
    if (a === '--generate') {
      generate = true;
    } else if (a === '--model') {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith('--')) {
        console.error('Missing value for --model');
        usage();
        process.exit(1);
      }
      model = argv[++i];
    } else if (a.startsWith('--model=')) {
      const v = a.slice('--model='.length);
      if (!v) {
        console.error('Missing value for --model');
        usage();
        process.exit(1);
      }
      model = v;
    } else if (a === '--help') {
      usage();
      process.exit(0);
    } else {
      console.error(`Unknown flag: ${a}`);
      usage();
      process.exit(1);
    }
  } else {
    positional.push(a);
  }
}
if (positional.length > 2) {
  console.error('Too many positional arguments.');
  usage();
  process.exit(1);
}

const cwd = path.resolve(positional[0] || '.');
if (!model && positional[1]) model = positional[1];
fs.mkdirSync(cwd, { recursive: true });

const text = generate
  ? 'Generate exactly one image with your built-in image_gen tool (not Canva, not any MCP/app connector, not any CLI/API script): a tiny round orange robot mascot, full body, centered, on a flat pure magenta #FF00FF background. Copy the generated PNG into the current folder as smoke.png. Then print SMOKE_RESULT=OK FILE=<absolute path>, or SMOKE_RESULT=NOTOOL if the built-in tool is not available.'
  : 'Do not generate anything. Is a built-in tool named image_gen (image generation) available to you right now? Print TOOL=YES or TOOL=NO, then list every image-related tool name you have.';

(async () => {
  const types = new Map();
  const cs = new CodexAppServer({
    onLog: l => console.log(l),
    onEvent: m => types.set(m.method, (types.get(m.method) || 0) + 1),
  });
  const onSigInt = () => {
    console.error('\nInterrupted; stopping Codex probe…');
    cs.stop();
    process.exit(130);
  };
  const onSigTerm = () => {
    console.error('\nTerminated; stopping Codex probe…');
    cs.stop();
    process.exit(143);
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const t0 = Date.now();
  try {
    await cs.init();
    const r = await cs.runTurn({
      cwd,
      model,
      text,
      timeoutMs: 8 * 60e3,
      sandbox: generate ? 'workspace-write' : 'read-only',
    });
    const kinds = r.items.map(i => i.type);
    const status = r.turn && r.turn.status;
    console.log('turn status:', status, '| item types:', [...new Set(kinds)].join(', '));
    for (const it of r.items) {
      if (it.type === 'agentMessage') console.log('AGENT:', String(it.text || '').slice(0, 600));
      if (/image/i.test(it.type)) console.log('IMAGE ITEM:', JSON.stringify(it).slice(0, 600));
    }
    console.log('events:', JSON.stringify(Object.fromEntries(types)));
    if (status && status !== 'completed') {
      console.error('PROBE TURN DID NOT COMPLETE:', status);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('PROBE FAILED:', e && e.message ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    console.log('took', Math.round((Date.now() - t0) / 1000) + 's');
    cs.stop();
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    const t = setTimeout(() => {}, 500);
    if (typeof t.unref === 'function') t.unref();
  }
})();
