const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const OWNER = 'arsotirchellis';
const REPO = 't3-pet';
const API_URL = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const RELEASES_URL = `https://github.com/${OWNER}/${REPO}/releases/latest`;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

function parseVersion(value) {
  const match = String(value || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
    text: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ''}`,
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error('Invalid T3 Pet version.');
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease, undefined, { numeric: true });
}

function assetNameFor(platform, arch, _version) {
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) {
    return `T3-Pet-${arch}.dmg`;
  }
  if (platform === 'win32' && arch === 'x64') {
    return 'T3-Pet-Setup.exe';
  }
  return null;
}

function legacyAssetNameFor(platform, arch, version) {
  if (!version) return null;
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) {
    return `T3-Pet-${version}-${arch}.dmg`;
  }
  if (platform === 'win32' && arch === 'x64') {
    return `T3-Pet-Setup-${version}.exe`;
  }
  return null;
}

function checksumForAsset(body, asset) {
  const digest = typeof asset.digest === 'string' ? asset.digest.match(/^sha256:([a-f\d]{64})$/i) : null;
  if (digest) return digest[1].toLowerCase();
  if (!asset.name) return null;
  const escaped = asset.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const row = new RegExp('^\\s*\\|\\s*`' + escaped + '`\\s*\\|\\s*`([a-f\\d]{64})`\\s*\\|\\s*$', 'mi');
  const match = String(body || '').match(row);
  return match ? match[1].toLowerCase() : null;
}

function releaseInfo(release, currentVersion, platform, arch) {
  if (!release || typeof release !== 'object' || release.draft || release.prerelease) {
    throw new Error('GitHub did not return a stable T3 Pet release.');
  }
  const current = parseVersion(currentVersion);
  const latest = parseVersion(release.tag_name);
  if (!current || !latest || latest.prerelease) throw new Error('GitHub returned an invalid stable T3 Pet version.');

  const available = compareVersions(latest.text, current.text) > 0;
  const preferredName = available ? assetNameFor(platform, arch, latest.text) : null;
  const legacyName = available ? legacyAssetNameFor(platform, arch, latest.text) : null;
  const candidates = [preferredName, legacyName].filter(Boolean);
  const asset = Array.isArray(release.assets)
    ? candidates.map(name => release.assets.find(item => item && item.name === name)).find(Boolean) || null
    : null;
  const assetName = asset ? asset.name : preferredName;
  const expectedUrl = assetName
    ? `https://github.com/${OWNER}/${REPO}/releases/download/${encodeURIComponent(release.tag_name)}/${assetName}`
    : null;
  const downloadUrl = asset?.browser_download_url === expectedUrl ? expectedUrl : null;
  const sha256 = asset ? checksumForAsset(release.body, asset) : null;
  const releaseUrl = `https://github.com/${OWNER}/${REPO}/releases/tag/${encodeURIComponent(release.tag_name)}`;

  return {
    status: available ? 'available' : 'up-to-date',
    currentVersion: current.text,
    latestVersion: latest.text,
    available,
    releaseUrl,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    platform,
    arch,
    assetName,
    assetSize: asset && Number.isFinite(Number(asset.size)) ? Number(asset.size) : 0,
    downloadUrl,
    sha256,
    canInstall: !!(available && asset && downloadUrl && sha256),
  };
}

function installMessage(platform) {
  return platform === 'darwin'
    ? 'Quit T3 Pet, then drag the new copy from the disk image into Applications and reopen it.'
    : 'The installer is open. Follow its prompts to update T3 Pet.';
}

function publicReleaseInfo(info) {
  const { downloadUrl, sha256, ...publicInfo } = info;
  return publicInfo;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback();
    },
  }));
  return hash.digest('hex');
}

class UpdateManager extends EventEmitter {
  constructor({ app, shell, platform = process.platform, arch = process.arch, fetchImpl = globalThis.fetch } = {}) {
    super();
    this.app = app;
    this.shell = shell;
    this.platform = platform;
    this.arch = arch;
    this.fetchImpl = fetchImpl;
    this.currentVersion = app && typeof app.getVersion === 'function' ? app.getVersion() : '0.0.1';
    this.checking = null;
    this.downloadPromise = null;
    this.info = null;
    this.downloadPath = null;
    this.cleanedStale = false;
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: null,
      available: false,
      canInstall: false,
      releaseUrl: RELEASES_URL,
      progress: 0,
      error: null,
    };
  }

  getState() {
    return { ...this.state };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    const state = this.getState();
    this.emit('state', state);
    return state;
  }

  dispose({ keepOpened = false } = {}) {
    if (!this.downloadPath) return;
    if (keepOpened && this.state.status === 'opened') return;
    const directory = path.dirname(this.downloadPath);
    this.downloadPath = null;
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
  }

  cleanupStaleDownloads(maxAgeMs = 24 * 60 * 60 * 1000) {
    if (!this.app || typeof this.app.getPath !== 'function') return;
    let tempRoot;
    try { tempRoot = this.app.getPath('temp'); } catch { return; }
    if (!tempRoot) return;
    const activeDir = this.downloadPath ? path.resolve(path.dirname(this.downloadPath)) : null;
    const cutoff = Date.now() - maxAgeMs;
    try {
      for (const entry of fs.readdirSync(tempRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('t3-pet-update-')) continue;
        const full = path.resolve(tempRoot, entry.name);
        if (activeDir && full === activeDir) continue;
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs <= cutoff) fs.rmSync(full, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }

  async check() {
    if (this.checking) return this.checking;
    if (this.downloadPromise) return this.getState();
    if (!this.cleanedStale) {
      this.cleanedStale = true;
      this.cleanupStaleDownloads();
    }
    this.checking = Promise.resolve().then(async () => {
      this.setState({ status: 'checking', error: null });
      try {
        if (typeof this.fetchImpl !== 'function') throw new Error('This app cannot check for updates on this runtime.');
        const response = await this.fetchImpl(API_URL, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'T3-Pet-Updater' },
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
        const release = await response.json();
        const info = releaseInfo(release, this.currentVersion, this.platform, this.arch);
        if (info.downloadUrl !== this.info?.downloadUrl || info.sha256 !== this.info?.sha256) this.dispose();
        this.info = info;
        return this.setState({
          ...publicReleaseInfo(info),
          canInstall: this.app.isPackaged && info.canInstall,
          progress: 0,
          error: null,
          message: null,
        });
      } catch (error) {
        return this.setState({
          status: 'check-error',
          error: error && error.message ? error.message : 'Could not check for updates.',
        });
      } finally {
        this.checking = null;
      }
    });
    return this.checking;
  }

  async openRelease() {
    const url = this.info && this.info.releaseUrl ? this.info.releaseUrl : RELEASES_URL;
    await this.shell.openExternal(url);
  }

  async openDownloadedInstaller() {
    if (!this.downloadPath || !fs.existsSync(this.downloadPath)) throw new Error('The installer file is no longer available. Try downloading it again.');
    try {
      const error = await this.shell.openPath(this.downloadPath);
      if (error) throw new Error(error);
    } catch (error) {
      this.dispose();
      throw error;
    }
    return this.setState({ status: 'opened', progress: 100, error: null, message: installMessage(this.platform) });
  }

  async openUpdate() {
    if (this.checking) return this.getState();
    if (this.downloadPromise) return this.downloadPromise;
    this.downloadPromise = Promise.resolve().then(() => this.performUpdate()).finally(() => {
      this.downloadPromise = null;
    });
    return this.downloadPromise;
  }

  async performUpdate() {
    if (!this.info || !this.info.available) return this.getState();
    if (this.downloadPath) {
      if (!fs.existsSync(this.downloadPath)) {
        this.dispose();
      } else {
        let verified = false;
        try { verified = (await sha256File(this.downloadPath)) === this.info.sha256; } catch {}
        if (!verified) {
          this.dispose();
        } else {
          try { return await this.openDownloadedInstaller(); }
          catch (error) { return this.setState({ status: 'error', available: true, canInstall: true, error: error.message }); }
        }
      }
    }
    if (!this.app.isPackaged || !this.info.canInstall) {
      try {
        await this.openRelease();
        return this.setState({ status: 'opened-release', error: null });
      }
      catch (error) { return this.setState({ status: 'error', available: true, error: error.message }); }
    }

    return this.downloadInstaller();
  }

  async downloadInstaller() {
    let tempDir = null;
    let keepInstaller = false;
    try {
      this.setState({ status: 'downloading', progress: 0, error: null, message: null });
      const request = {
        headers: { 'User-Agent': 'T3-Pet-Updater', Accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(10 * 60 * 1000),
      };
      let response = await this.fetchImpl(this.info.downloadUrl, { ...request, redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const target = new URL(response.headers.get('location') || '', this.info.downloadUrl);
        await response.body?.cancel();
        if (target.protocol !== 'https:' || target.port || target.username || target.password
          || !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.hostname)) {
          throw new Error('The installer came from an unexpected download host.');
        }
        response = await this.fetchImpl(target.href, { ...request, redirect: 'error' });
      }
      if (!response.ok) throw new Error(`The installer download failed with HTTP ${response.status}.`);
      if (!response.body) throw new Error('GitHub returned an empty installer download.');
      const expectedLength = Number(response.headers.get('content-length')) || this.info.assetSize || 0;
      if (expectedLength > MAX_DOWNLOAD_BYTES || (this.info.assetSize && this.info.assetSize > MAX_DOWNLOAD_BYTES)) {
        throw new Error('The installer is larger than the allowed download size.');
      }

      tempDir = await fs.promises.mkdtemp(path.join(this.app.getPath('temp'), 't3-pet-update-'));
      const filePath = path.join(tempDir, this.info.assetName);
      const hash = crypto.createHash('sha256');
      let downloaded = 0;
      let lastProgressAt = 0;
      const manager = this;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          downloaded += chunk.length;
          if (downloaded > MAX_DOWNLOAD_BYTES) return callback(new Error('The installer is larger than the allowed download size.'));
          hash.update(chunk);
          const now = Date.now();
          if (now - lastProgressAt >= 200) {
            lastProgressAt = now;
            const progress = expectedLength > 0 ? Math.min(99, Math.floor((downloaded / expectedLength) * 100)) : null;
            manager.setState({ status: 'downloading', progress, error: null });
          }
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body),
        meter,
        fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
      );
      const actualHash = hash.digest('hex');
      if (actualHash !== this.info.sha256) throw new Error('The installer checksum did not match the published release. The download was removed.');

      this.downloadPath = filePath;
      keepInstaller = true;
      return await this.openDownloadedInstaller();
    } catch (error) {
      return this.setState({
        status: 'error',
        available: true,
        error: error && error.message ? error.message : 'Could not download the update.',
      });
    } finally {
      if (!keepInstaller && tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

module.exports = {
  API_URL,
  CHECK_INTERVAL_MS,
  RELEASES_URL,
  UpdateManager,
  assetNameFor,
  checksumForAsset,
  compareVersions,
  parseVersion,
  releaseInfo,
};
