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
  const buildSource = fs.readFileSync(require.resolve('./build-mac'), 'utf8');
  const runSignedBuild = (argv, env) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 't3pet-signed-config-'));
    const calls = [];
    try {
      vm.runInNewContext(buildSource, {
        __dirname: path.join(root, 'tools'), console, Buffer,
        process: { platform: 'darwin', argv: ['node', 'build-mac.js', ...argv], execPath: process.execPath, env },
        require: name => name === 'child_process' ? {
          execFileSync: (...args) => {
            calls.push(args);
            const [cmd, cmdArgs] = args;
            if (cmd === '/usr/bin/security' && cmdArgs[0] === 'list-keychains') return '"/Users/test/login.keychain-db"\n';
            if (cmd === '/usr/bin/security' && cmdArgs[0] === 'find-identity') return '  1) ABC "Developer ID Application: Example Maintainer (ABCDEFGHIJ)"\n';
            if (String(cmd).includes('electron-builder')) {
              fs.writeFileSync(path.join(root, 'dist', 'T3-Pet-arm64.dmg'), 'dmg-arm64');
              fs.writeFileSync(path.join(root, 'dist', 'T3-Pet-x64.dmg'), 'dmg-x64');
            }
            return '';
          },
        } : name === '../package.json' ? require('../package.json') : require(name),
      });
      const config = JSON.parse(fs.readFileSync(path.join(root, 'dist/signed-build.json')));
      return { config, calls };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  // 1) CI signed mode (CSC_LINK temp keychain + APPLE_ID + DMG timestamp sign/notarize/staple + feeds)
  const ciRun = runSignedBuild(['--signed'], {
    CSC_LINK: Buffer.from('fake-p12').toString('base64'),
    CSC_KEY_PASSWORD: 'fixture',
    CSC_NAME: 'Developer ID Application: Example Maintainer (ABCDEFGHIJ)',
    APPLE_ID: 'fixture', APPLE_APP_SPECIFIC_PASSWORD: 'fixture', APPLE_TEAM_ID: 'ABCDEFGHIJ',
  });
  assert.equal(ciRun.config.mac.identity, 'Example Maintainer (ABCDEFGHIJ)');
  assert.equal(ciRun.config.mac.hardenedRuntime, true);
  assert.equal(ciRun.config.mac.notarize, true);
  assert.equal(ciRun.config.forceCodeSigning, true);
  assert.equal(ciRun.config.mac.entitlementsInherit, 'build/entitlements.mac.plist');
  assert.equal(ciRun.config.dmg.artifactName, 'T3-Pet-${arch}.${ext}');
  assert.equal(ciRun.config.mac.artifactName, 'T3-Pet-${version}-${arch}.${ext}');
  const builderCall = ciRun.calls.find(c => String(c[0]).includes('electron-builder'));
  assert.ok(builderCall, 'electron-builder invoked');
  assert.equal(builderCall[2].env.CSC_NAME, ciRun.config.mac.identity);
  assert.ok(builderCall[2].env.CSC_KEYCHAIN, 'CI build passes temporary signing keychain');
  assert.equal(builderCall[2].env.CSC_LINK, undefined, 'CSC_LINK unset after temp keychain import');
  const codesignCalls = ciRun.calls.filter(c => c[0] === '/usr/bin/codesign');
  assert.equal(codesignCalls.length, 2, 're-signs both arm64 and x64 DMGs with --timestamp');
  for (const c of codesignCalls) assert.ok(c[1].includes('--timestamp'));
  const notaryCalls = ciRun.calls.filter(c => c[0] === 'xcrun' && c[1][0] === 'notarytool');
  assert.equal(notaryCalls.length, 2, 'notarizes both arm64 and x64 DMGs');
  const stapleCalls = ciRun.calls.filter(c => c[0] === 'xcrun' && c[1][0] === 'stapler');
  assert.equal(stapleCalls.length, 2, 'staples both arm64 and x64 DMGs');
  assert.equal(ciRun.calls.at(-1)[1][0], 'tools/update-manifests.js', 'generates feeds last');

  // 2) Local Keychain signed mode (--signed --local + APPLE_KEYCHAIN_PROFILE)
  const localRun = runSignedBuild(['--signed', '--local'], {
    CSC_NAME: 'Example Maintainer (ABCDEFGHIJ)',
    APPLE_KEYCHAIN_PROFILE: 'example-notary-profile',
  });
  assert.equal(localRun.calls.some(c => c[0] === '/usr/bin/security'), false, 'local mode uses login Keychain directly');
  const localNotaryCalls = localRun.calls.filter(c => c[0] === 'xcrun' && c[1][0] === 'notarytool');
  assert.equal(localNotaryCalls.length, 2);
  assert.ok(localNotaryCalls[0][1].includes('--keychain-profile'));
  assert.ok(localNotaryCalls[0][1].includes('example-notary-profile'));

  // 3) Local Developer ID Beta mode (--beta --signed --local --no-notarize --dir)
  const betaRun = runSignedBuild(['--beta', '--signed', '--local', '--no-notarize', '--dir'], {});
  assert.equal(betaRun.config.productName, 'T3 Pet Beta');
  assert.equal(betaRun.config.appId, 'dev.t3pet.desktop.beta');
  assert.deepEqual(betaRun.config.extraMetadata, { productName: 'T3 Pet Beta', appId: 'dev.t3pet.desktop.beta' });
  assert.equal(betaRun.config.mac.identity, 'Example Maintainer (ABCDEFGHIJ)');
  assert.equal(betaRun.config.mac.notarize, false);
  assert.equal(betaRun.config.mac.timestamp, 'none');
  assert.deepEqual(betaRun.config.mac.target, [{ target: 'dir', arch: ['arm64'] }]);
  assert.equal(betaRun.config.extraResources, undefined, 'beta builds must not bundle signed-updates.json');
  assert.equal(betaRun.calls.some(c => c[0] === 'xcrun'), false, 'beta builds skip notarization and stapling');
  assert.equal(betaRun.calls.some(c => Array.isArray(c[1]) && c[1][0] === 'tools/update-manifests.js'), false, 'beta dir builds skip feed manifests');
};
