// Deterministic macOS build + inside-out ad-hoc signing + DMG packaging.
// Avoids Keychain prompts/hangs on developer Macs and guarantees consistent ad-hoc signatures
// across all nested frameworks, helpers, and the outer app bundle (after @electron/fuses runs).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const ENT = path.join(ROOT, 'build', 'entitlements.mac.plist');
const BUILDER = path.join(ROOT, 'node_modules', '.bin', 'electron-builder');

function run(cmd, args, extraEnv = {}) {
  execFileSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', ...extraEnv },
  });
}

function capture(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' });
}

function isMachO(filePath) {
  try {
    return capture('file', [filePath]).includes('Mach-O');
  } catch {
    return false;
  }
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function adhocSignApp(appPath) {
  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');

  // 1. Sign all nested Mach-O binaries / .dylibs inside Frameworks, deepest path first
  // (e.g. Helpers/app_shim_loader and Libraries/*.dylib must be signed before Electron Framework itself).
  if (fs.existsSync(frameworksDir)) {
    const files = walkFiles(frameworksDir).sort(
      (a, b) => (b.split(path.sep).length - a.split(path.sep).length) || a.localeCompare(b)
    );
    for (const f of files) {
      const st = fs.statSync(f);
      const isExec = (st.mode & 0o111) !== 0;
      if ((f.endsWith('.dylib') || isExec) && isMachO(f)) {
        run('codesign', ['--force', '--sign', '-', f]);
      }
    }

    // 2. Sign every .framework bundle
    for (const entry of fs.readdirSync(frameworksDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('.framework')) {
        run('codesign', ['--force', '--sign', '-', path.join(frameworksDir, entry.name)]);
      }
    }

    // 3. Sign every helper .app bundle with entitlements
    for (const entry of fs.readdirSync(frameworksDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        run('codesign', ['--force', '--sign', '-', '--entitlements', ENT, path.join(frameworksDir, entry.name)]);
      }
    }
  }

  // 4. Sign and strictly verify the outer .app bundle
  run('codesign', ['--force', '--sign', '-', '--entitlements', ENT, appPath]);
  run('codesign', ['--verify', '--deep', '--strict', appPath]);
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('tools/build-mac.js can only run on macOS.');
  }
  const argv = process.argv.slice(2);
  if (argv.includes('--signed')) {
    for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
      if (!process.env[name]) throw new Error(`Signed releases require ${name}.`);
    }
    const identity = process.env.CSC_NAME.replace(/^Developer ID Application:\s*/, '').trim();
    if (!identity) throw new Error('Signed releases require a non-empty CSC_NAME.');
    fs.mkdirSync(DIST, { recursive: true });
    for (const dir of ['mac', 'mac-arm64']) fs.rmSync(path.join(DIST, dir), { recursive: true, force: true });
    const marker = path.join(DIST, 'signed-updates.json');
    fs.writeFileSync(marker, JSON.stringify({ enabled: true }));
    const config = path.join(DIST, 'signed-build.json');
    fs.writeFileSync(config, JSON.stringify({
      extends: null,
      ...require('../package.json').build,
      forceCodeSigning: true,
      extraResources: [{ from: marker, to: 'signed-updates.json' }],
      mac: {
        ...require('../package.json').build.mac,
        identity,
        hardenedRuntime: true,
        notarize: true,
        target: [{ target: 'dmg', arch: ['arm64', 'x64'] }, { target: 'zip', arch: ['arm64', 'x64'] }],
        artifactName: 'T3-Pet-${version}-${arch}.${ext}',
      },
    }));
    run(BUILDER, ['--mac', '--publish', 'never', '--config', config], { CSC_IDENTITY_AUTO_DISCOVERY: 'true', CSC_NAME: identity });
    run(process.execPath, ['tools/update-manifests.js']);
    return;
  }
  const dirOnly = argv.includes('--dir');
  const requested = [];
  if (argv.includes('--arm64')) requested.push('arm64');
  if (argv.includes('--x64')) requested.push('x64');
  const archs = requested.length ? requested : ['arm64', 'x64'];

  for (const arch of archs) {
    const outDir = path.join(DIST, arch === 'arm64' ? 'mac-arm64' : 'mac');
    const appPath = path.join(outDir, 'T3 Pet.app');
    fs.rmSync(outDir, { recursive: true, force: true });

    console.log(`\n==> Packing T3 Pet (${arch})...`);
    run(BUILDER, ['--mac', 'dir', `--${arch}`, '--publish', 'never', '-c.mac.identity=null']);

    console.log(`==> Inside-out ad-hoc signing ${path.relative(ROOT, appPath)}...`);
    adhocSignApp(appPath);

    if (!dirOnly) {
      console.log(`==> Creating DMG (${arch})...`);
      run(BUILDER, ['--mac', 'dmg', `--${arch}`, '--publish', 'never', '--prepackaged', appPath, '-c.mac.identity=null']);
    }
  }
}

main();
