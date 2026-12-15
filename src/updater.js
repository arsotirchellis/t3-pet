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

function nextPatchVersion(value) {
  const parsed = parseVersion(value);
  if (!parsed) return '0.0.1';
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

function assetNameFor(platform, arch, version) {
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) {
    return `T3-Pet-${version}-${arch}.dmg`;
  }
  if (platform === 'win32' && arch === 'x64') {
    return `T3-Pet-Setup-${version}.exe`;
  }
  return null;
}

function isReleaseAssetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'github.com'
      && url.pathname.startsWith(`/${OWNER}/${REPO}/releases/download/`)
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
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
  if (!current || !latest) throw new Error('GitHub returned an invalid T3 Pet version.');

  const available = compareVersions(latest.text, current.text) > 0;
  const assetName = available ? assetNameFor(platform, arch, latest.text) : null;
  const asset = assetName && Array.isArray(release.assets)
    ? release.assets.find(item => item && item.name === assetName)
    : null;
  const downloadUrl = asset && isReleaseAssetUrl(asset.browser_download_url) ? asset.browser_download_url : null;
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
    preview: false,
  };
}

function installMessage(platform) {
  return platform === 'darwin'
    ? 'The disk image is open. Drag T3 Pet into Applications to replace it.'
    : 'The installer is open. Follow its prompts to update T3 Pet.';
}

function publicReleaseInfo(info) {
  const { downloadUrl, sha256, ...publicInfo } = info;
  return publicInfo;
}

class UpdateManager extends EventEmitter {
  constructor({ app, shell, platform = process.platform, arch = process.arch, fetchImpl = globalThis.fetch, preview = false } = {}) {
    super();
    this.app = app;
    this.shell = shell;
    this.platform = platform;
    this.arch = arch;
    this.fetchImpl = fetchImpl;
    this.currentVersion = app && typeof app.getVersion === 'function' ? app.getVersion() : '0.0.1';
    this.preview = !!preview;
    this.checkedAt = 0;
    this.checking = null;
    this.downloadPromise = null;
    this.release = null;
    this.info = null;
    this.downloadPath = null;
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: null,
      available: false,
      canInstall: false,
      preview: false,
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

  async check({ force = false } = {}) {
    if (this.preview && !this.app.isPackaged) {
      const version = nextPatchVersion(this.currentVersion);
      this.info = {
        currentVersion: this.currentVersion,
        latestVersion: version,
        available: true,
        releaseUrl: RELEASES_URL,
        canInstall: false,
        preview: true,
        platform: this.platform,
        arch: this.arch,
      };
      this.downloadPath = null;
      return this.setState({ ...this.info, status: 'available', progress: 0, error: null });
    }
    if (this.checking) return this.checking;
    if (!force && this.checkedAt && Date.now() - this.checkedAt < CHECK_INTERVAL_MS) return this.getState();
    if (this.state.status === 'downloading') return this.getState();

    this.setState({ status: 'checking', currentVersion: this.currentVersion, error: null });
    this.checking = (async () => {
      try {
        if (typeof this.fetchImpl !== 'function') throw new Error('This app cannot check for updates on this runtime.');
        const response = await this.fetchImpl(API_URL, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'T3-Pet-Updater' },
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
        const release = await response.json();
        const info = releaseInfo(release, this.currentVersion, this.platform, this.arch);
        this.release = release;
        this.info = info;
        this.downloadPath = null;
        this.checkedAt = Date.now();
        return this.setState({ ...publicReleaseInfo(info), progress: 0, error: null });
      } catch (error) {
        this.checkedAt = Date.now();
        return this.setState({
          status: 'error',
          currentVersion: this.currentVersion,
          error: error && error.message ? error.message : 'Could not check for updates.',
          releaseUrl: RELEASES_URL,
        });
      } finally {
        this.checking = null;
      }
    })();
    return this.checking;
  }

  async openRelease() {
    const url = this.info && this.info.releaseUrl ? this.info.releaseUrl : RELEASES_URL;
    await this.shell.openExternal(url);
    return this.setState({ status: 'opened-release', error: null });
  }

  async openDownloadedInstaller() {
    if (!this.downloadPath || !fs.existsSync(this.downloadPath)) throw new Error('The installer file is no longer available. Try downloading it again.');
    const error = await this.shell.openPath(this.downloadPath);
    if (error) throw new Error(error);
    return this.setState({ status: 'opened', progress: 100, error: null, message: installMessage(this.platform) });
  }

  async openUpdate() {
    if (this.preview && !this.app.isPackaged) {
      return this.setState({ status: 'preview', message: 'Preview only. No installer was downloaded or opened.', error: null });
    }
    if (!this.info || !this.info.available) return this.getState();
    if (this.downloadPromise) return this.downloadPromise;
    if (this.downloadPath && fs.existsSync(this.downloadPath)) {
      try { return await this.openDownloadedInstaller(); }
      catch (error) { return this.setState({ status: 'error', available: true, canInstall: true, error: error.message }); }
    }
    if (!this.app.isPackaged || !this.info.canInstall) {
      try { return await this.openRelease(); }
      catch (error) { return this.setState({ status: 'error', available: true, error: error.message }); }
    }

    this.downloadPromise = (async () => {
      let tempDir = null;
      let keepInstaller = false;
      try {
        this.setState({ status: 'downloading', progress: 0, error: null, message: null });
        const response = await this.fetchImpl(this.info.downloadUrl, {
          headers: { 'User-Agent': 'T3-Pet-Updater', Accept: 'application/octet-stream' },
          redirect: 'follow',
          signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        if (!response.ok) throw new Error(`The installer download failed with HTTP ${response.status}.`);
        const finalUrl = new URL(response.url || this.info.downloadUrl);
        if (finalUrl.protocol !== 'https:' || !(finalUrl.hostname === 'github.com' || finalUrl.hostname.endsWith('.githubusercontent.com'))) {
          throw new Error('The installer came from an unexpected download host.');
        }
        if (!response.body) throw new Error('GitHub returned an empty installer download.');
        const expectedLength = Number(response.headers.get('content-length')) || 0;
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
        this.downloadPromise = null;
      }
    })();
    return this.downloadPromise;
  }
}

module.exports = {
  API_URL,
  RELEASES_URL,
  UpdateManager,
  assetNameFor,
  checksumForAsset,
  compareVersions,
  isReleaseAssetUrl,
  nextPatchVersion,
  parseVersion,
  releaseInfo,
};
