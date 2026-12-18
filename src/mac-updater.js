// Enabled only by the Developer ID release build.
const { EventEmitter } = require('node:events');
const { compareVersions, RELEASES_URL } = require('./updater');

class MacUpdater extends EventEmitter {
  constructor({ app, autoUpdater, beforeInstall = async () => {}, installFailed = () => {} }) {
    super();
    this.app = app;
    this.autoUpdater = autoUpdater;
    this.beforeInstall = beforeInstall;
    this.installFailed = installFailed;
    this.installing = false;
    this.state = {
      status: 'idle', currentVersion: app.getVersion(), available: false,
      canInstall: true, automatic: true, platform: 'darwin', releaseUrl: RELEASES_URL,
    };
    autoUpdater.setFeedURL({
      url: `https://github.com/arsotirchellis/t3-pet/releases/latest/download/releases-${process.arch}.json`,
      serverType: 'json',
    });
    autoUpdater.on('error', error => this.publish({
      status: 'error', error: error.message, available: this.state.available,
    }));
    autoUpdater.on('checking-for-update', () => this.publish({ status: 'checking', error: null }));
    autoUpdater.on('update-available', () => this.publish({ status: 'downloading', available: true, progress: null }));
    autoUpdater.on('update-not-available', () => this.publish({ status: 'up-to-date', available: false, error: null }));
    autoUpdater.on('update-downloaded', (_event, _notes, version) => {
      try {
        if (compareVersions(version, app.getVersion()) <= 0) throw new Error('The downloaded update is not newer than this app.');
        this.publish({ status: 'ready', available: true, latestVersion: version, error: null });
      } catch (error) {
        this.publish({ status: 'error', available: false, error: error.message });
      }
    });
  }

  publish(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.getState());
    return this.getState();
  }

  getState() { return { ...this.state }; }

  async check() {
    if (['checking', 'downloading', 'ready', 'installing'].includes(this.state.status)) return this.getState();
    this.publish({ status: 'checking', error: null });
    try { this.autoUpdater.checkForUpdates(); }
    catch (error) { this.publish({ status: 'error', available: false, error: error.message }); }
    return this.getState();
  }

  async openUpdate() {
    if (this.state.status !== 'ready' || this.installing) return this.getState();
    this.installing = true;
    this.publish({ status: 'installing' });
    try {
      await this.beforeInstall();
      this.autoUpdater.quitAndInstall();
    } catch (error) {
      this.installing = false;
      this.app.isQuitting = false;
      this.installFailed();
      this.publish({ status: 'ready', error: error.message });
    }
    return this.getState();
  }

  async openRelease() {
    const { shell } = require('electron');
    await shell.openExternal(RELEASES_URL);
  }
}

module.exports = { MacUpdater };
