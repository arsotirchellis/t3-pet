const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { MacUpdater } = require('../src/mac-updater');

async function testMacUpdater() {
  const native = new EventEmitter();
  let checks = 0;
  let installs = 0;
  let cleaned = false;
  let finishCleanup;
  native.setFeedURL = feed => {
    assert.equal(feed.serverType, 'json');
    assert.equal(feed.url, `https://github.com/arsotirchellis/t3-pet/releases/latest/download/releases-${process.arch}.json`);
  };
  native.checkForUpdates = () => { checks++; native.emit('checking-for-update'); };
  native.quitAndInstall = () => { assert.equal(cleaned, true); installs++; };
  const updater = new MacUpdater({
    app: { getVersion: () => '0.5.1' },
    autoUpdater: native,
    beforeInstall: async () => {
      await new Promise(resolve => { finishCleanup = resolve; });
      cleaned = true;
    },
  });
  assert.equal(typeof updater.check().catch, 'function', 'native checks support the startup promise contract');
  updater.check();
  assert.equal(checks, 1, 'overlapping checks must not start duplicate downloads');
  native.emit('update-available');
  assert.equal(updater.getState().status, 'downloading');
  native.emit('error', new Error('offline'));
  assert.equal(updater.getState().status, 'error');
  updater.check();
  assert.equal(checks, 2, 'a failed download can be retried');
  native.emit('update-downloaded', {}, '', '0.5.2');
  assert.equal(updater.getState().status, 'ready');
  updater.check();
  assert.equal(checks, 2, 'retain the staged update until installation');
  const install = updater.openUpdate();
  await updater.openUpdate();
  assert.equal(installs, 0, 'cleanup finishes before installation');
  finishCleanup();
  await install;
  assert.equal(installs, 1, 'duplicate restart clicks install once');

  const invalid = new MacUpdater({
    app: { getVersion: () => '0.5.1' }, autoUpdater: native,
  });
  native.emit('update-downloaded', {}, '', '0.5.0');
  assert.equal(invalid.getState().status, 'error');
  assert.equal(invalid.getState().available, false, 'a rejected version must not offer retry installation');
  await invalid.openUpdate();
  assert.equal(installs, 1, 'a downgrade must not install');
  let recovered = false;
  const brokenNative = new EventEmitter();
  brokenNative.setFeedURL = () => {};
  brokenNative.quitAndInstall = () => { throw new Error('restart failed'); };
  const app = { getVersion: () => '0.5.1', isQuitting: false };
  const broken = new MacUpdater({ app, autoUpdater: brokenNative,
    beforeInstall: async () => { app.isQuitting = true; },
    installFailed: () => { recovered = true; },
  });
  brokenNative.emit('update-downloaded', {}, '', '0.5.2');
  const failure = await broken.openUpdate();
  assert.equal(failure.status, 'ready');
  assert.equal(failure.error, 'restart failed');
  assert.equal(app.isQuitting, false);
  assert.equal(recovered, true, 'failed installs restore normal cleanup and polling');
  assert.equal(broken.installing, false);
  const readOnly = new EventEmitter();
  readOnly.setFeedURL = () => { throw new Error('read-only volume'); };
  assert.throws(() => new MacUpdater({ app, autoUpdater: readOnly }), /read-only/);
  assert.equal(readOnly.listenerCount('error'), 0, 'failed construction leaves no native listeners');
  native.emit('update-not-available');
  assert.equal(invalid.getState().status, 'up-to-date');
}

module.exports = testMacUpdater;
if (require.main === module) testMacUpdater().catch(error => { console.error(error); process.exitCode = 1; });
