const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { MacUpdater } = require('../src/mac-updater');
const { UpdateManager } = require('../src/updater');

module.exports = async function testUpdateIntegration() {
  // Exercise the actual startup selection and shutdown callbacks without starting Electron or T3 sessions.
  const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8').replace(/\r\n/g, '\n');
  const initStart = source.indexOf('  try {\n    if (signedUpdates)');
  const initEnd = source.indexOf("  updateManager.on('state'");
  assert.ok(initStart >= 0 && initEnd > initStart, 'failed to locate updater initialization block in src/main.js');
  const initialization = source.slice(initStart, initEnd);
  const native = new EventEmitter();
  native.setFeedURL = () => { throw new Error('read-only volume'); };
  const app = { isPackaged: true, getVersion: () => '0.5.1' };
  const cleared = [];
  const revoked = [];
  let finishPoll;
  let cleaned = 0;
  let resumed = 0;
  const context = vm.createContext({
    signedUpdates: true, updateManager: null, MacUpdater, UpdateManager, app,
    require: () => ({ autoUpdater: native }), shell: {}, process,
    console: { error() {} }, pollTimer: 'poll', updateCheckTimer: 'update',
    pollPromise: new Promise(resolve => { finishPoll = resolve; }),
    clearInterval: timer => cleared.push(timer),
    setInterval: () => ({ unref() {} }), setTimeout: () => {},
    voice: { dispose() {} }, builder: { cancel() {} },
    t3: { cleanup: async () => { cleaned++; }, revokeSession: async sid => revoked.push(sid) },
    memorySecrets: { read: { sessionId: 'temporary-read-session' } },
    quittingCleanupDone: false, CHECK_INTERVAL_MS: 100,
    startPolling: () => { resumed++; },
  });
  vm.runInContext(initialization, context);
  assert.ok(context.updateManager instanceof UpdateManager, 'read-only startup falls back without aborting startup');
  native.setFeedURL = () => {};
  native.quitAndInstall = () => { throw new Error('installation failed'); };
  vm.runInContext(initialization, context);
  const updater = context.updateManager;
  native.emit('update-downloaded', {}, '', '0.5.2');
  const installing = updater.openUpdate();
  assert.equal(app.isQuitting, true);
  assert.deepEqual(cleared, ['poll', 'update']);
  assert.equal(cleaned, 0, 'wait for in-flight session creation before revoking');
  finishPoll();
  const result = await installing;
  assert.equal(cleaned, 1);
  assert.deepEqual(revoked, ['temporary-read-session']);
  assert.equal(context.memorySecrets.read, undefined);
  assert.equal(app.isQuitting, false);
  assert.equal(context.quittingCleanupDone, false);
  assert.equal(resumed, 1);
  assert.equal(result.error, 'installation failed');

  // Run the real signed-build entry point with only external signing/build commands stubbed.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't3pet-signed-config-'));
  try {
    const calls = [];
    const buildSource = fs.readFileSync(require.resolve('./build-mac'), 'utf8');
    vm.runInNewContext(buildSource, {
      __dirname: path.join(root, 'tools'), console,
      process: { platform: 'darwin', argv: ['node', 'build-mac.js', '--signed'], execPath: process.execPath,
        env: { CSC_LINK: 'fixture', CSC_KEY_PASSWORD: 'fixture',
          CSC_NAME: 'Developer ID Application: Example Maintainer (ABCDEFGHIJ)',
          APPLE_ID: 'fixture', APPLE_APP_SPECIFIC_PASSWORD: 'fixture', APPLE_TEAM_ID: 'ABCDEFGHIJ' } },
      require: name => name === 'child_process' ? { execFileSync: (...args) => calls.push(args) }
        : name === '../package.json' ? require('../package.json') : require(name),
    });
    const config = JSON.parse(fs.readFileSync(path.join(root, 'dist/signed-build.json')));
    assert.equal(config.mac.identity, 'Example Maintainer (ABCDEFGHIJ)');
    assert.equal(calls[0][2].env.CSC_NAME, config.mac.identity);
    assert.equal(config.mac.hardenedRuntime, true);
    assert.equal(config.mac.notarize, true);
    assert.equal(config.forceCodeSigning, true);
    assert.equal(config.mac.entitlementsInherit, 'build/entitlements.mac.plist');
    assert.equal(calls.length, 2, 'build artifacts before generating feeds');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
