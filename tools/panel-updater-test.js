const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

module.exports = async function testPanelUpdater() {
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, { dataset: {}, hidden: true });
    return elements.get(selector);
  };
  const settings = { hidden: true };
  const messages = [];
  const context = vm.createContext({ $, document: { querySelector: () => settings },
    say: text => messages.push(text), window: { pet: {
      checkUpdates: async () => ({ status: 'checking', automatic: true }),
    } },
  });
  const source = fs.readFileSync(require.resolve('../src/renderer/panel.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('let updateState = null;');
  const end = source.indexOf("$('#checkUpdates').addEventListener");
  assert.ok(start >= 0 && end > start, 'failed to locate updater UI block in src/renderer/panel.js');
  vm.runInContext(source.slice(start, end), context);
  const render = state => context.renderUpdate({ available: true, canInstall: true, ...state });
  render({ status: 'downloading', automatic: true, progress: null });
  assert.equal($('#updateTitle').textContent, 'Downloading T3 Pet update…');
  assert.equal($('#updateMessage').textContent, 'Downloading the update…');
  render({ status: 'error', error: 'offline' });
  assert.equal($('#updateTitle').textContent, 'Update did not finish');
  render({ status: 'ready', latestVersion: '0.5.2', error: 'restart failed' });
  assert.equal($('#updateMessage').textContent, 'restart failed');
  assert.equal($('#updateSettingsStatus').textContent, 'restart failed');
  settings.hidden = false;
  render({ status: 'ready', latestVersion: '0.5.2' });
  assert.equal($('#updateBanner').hidden, true);
  assert.equal($('#updateSettingsAction').hidden, false);
  await context.checkForUpdates();
  render({ status: 'up-to-date', available: false });
  assert.deepEqual(messages, ['T3 Pet is up to date.']);
  await context.checkForUpdates();
  render({ status: 'error', available: false, error: 'offline' });
  assert.equal(messages.at(-1), 'offline');
};
