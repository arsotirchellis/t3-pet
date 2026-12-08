// Prints what the pet sees right now (all machines). Run: npm run snapshot
// Uses a short-lived temporary read-only T3 session and revokes it afterwards.
const { T3Client } = require('../src/t3client');
const { TaskSource } = require('../src/tasks');

const SNAPSHOT_LABEL = 'T3 Pet snapshot (temporary)';
const store = {};
const client = new T3Client({
  readTtl: '5m',
  readLabel: SNAPSHOT_LABEL,
  loadSecret: n => store[n] || null,
  saveSecret: (n, v) => { store[n] = v; },
});
const src = new TaskSource({ client, getSettings: () => ({ lookbackHours: 72, remotePollMs: 10000 }) });

let revoking = null;
let revokedSid = null;
async function cleanup() {
  const sid = store.read && store.read.sessionId;
  if (!sid || sid === revokedSid) return;
  if (revoking) return revoking;
  revoking = (async () => {
    revokedSid = sid;
    let ok = false;
    try {
      ok = await client.revokeSession(sid);
    } catch {
      ok = false;
    }
    if (!ok) {
      const hint = sid.length > 12 ? `${sid.slice(0, 12)}…` : sid;
      console.error(
        `WARNING: Failed to revoke temporary T3 session "${SNAPSHOT_LABEL}" (id: ${hint}). ` +
        'Please revoke it manually in T3 Code → Settings → Sharing & access.'
      );
    }
  })().finally(() => {
    revoking = null;
  });
  return revoking;
}

let signalHandled = false;
function handleSignal(sig, code) {
  if (signalHandled) return;
  signalHandled = true;
  console.error(`\nReceived ${sig}; revoking temporary T3 session…`);
  cleanup().finally(() => process.exit(code));
}
const onSigInt = () => handleSignal('SIGINT', 130);
const onSigTerm = () => handleSignal('SIGTERM', 143);
process.on('SIGINT', onSigInt);
process.on('SIGTERM', onSigTerm);

(async () => {
  try {
    const s = await src.snapshot();
    console.log(`source: ${s.source}${s.notice ? ` (${s.notice})` : ''} | counts: ${JSON.stringify(s.counts)}`);
    for (const e of s.environments || []) console.log(`machine: ${e.label}${e.isLocal ? ' (this computer)' : ''} ${e.status}`);
    for (const t of (s.threads || []).slice(0, 20)) {
      console.log(`${t.state.padEnd(11)} ${(t.isLocal ? 'local' : t.envLabel).padEnd(12)} ${t.title.slice(0, 40).padEnd(40)} | ${(t.detail || '').slice(0, 70)}`);
    }
  } catch (e) {
    console.error(e && e.message ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    await cleanup();
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }
})();
