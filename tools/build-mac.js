// Deterministic macOS build + inside-out ad-hoc signing + DMG packaging,
// plus Developer ID signed + Apple notarized release builds (`--signed`).
//
// Modes:
//   node tools/build-mac.js [--arm64] [--x64] [--dir] [--beta]
//     Ad-hoc inside-out signed local build (no Keychain prompts).
//
//   node tools/build-mac.js --signed [--local] [--no-notarize] [--dir] [--beta] [--arm64] [--x64]
//     Developer ID signed, hardened-runtime, Apple-notarized release (or --beta) build:
//       - Default release: builds + notarizes + staples both arm64 and x64 .app bundles,
//         packages unversioned DMGs (T3-Pet-arm64.dmg, T3-Pet-x64.dmg) and versioned
//         Squirrel.Mac ZIPs (T3-Pet-<ver>-arm64.zip, T3-Pet-<ver>-x64.zip), re-signs +
//         notarizes + staples both DMGs, and generates Squirrel.Mac JSON feeds.
//       - With --beta: builds T3 Pet Beta (productName + extraMetadata.productName =
//         "T3 Pet Beta", appId + extraMetadata.appId = "dev.t3pet.desktop.beta", dir
//         target, arm64 by default, no signed-updates.json) so local pre-release builds
//         stay isolated from official /Applications/T3 Pet.app.
//
// Credentials for --signed:
//   Signing (CI):    CSC_LINK (base64 .p12 or path), CSC_KEY_PASSWORD, CSC_NAME
//   Signing (local): --local (+ optional CSC_NAME; auto-discovers Developer ID cert in login Keychain)
//   Notarization (one of):
//     1) APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
//     2) APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER
//     3) APPLE_KEYCHAIN_PROFILE (optional APPLE_KEYCHAIN)
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const ENT = path.join(ROOT, 'build', 'entitlements.mac.plist');
const BUILDER = path.join(ROOT, 'node_modules', '.bin', 'electron-builder');

function run(cmd, args, extraEnv = {}, unsetEnv = []) {
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of unsetEnv) delete env[key];
  execFileSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
}

function capture(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' });
}

function normalizeIdentity(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/^Developer ID Application:\s*/i, '').trim();
}

function discoverLocalDeveloperId() {
  try {
    const out = capture('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
    const match = out.match(/"Developer ID Application:\s*([^"]+)"/);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

function resolveNotaryArgs(env) {
  if (env.APPLE_ID || env.APPLE_APP_SPECIFIC_PASSWORD) {
    const missing = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'].filter(k => !env[k]);
    if (missing.length) throw new Error(`Notarization requires ${missing.join(', ')}.`);
    return [
      '--apple-id', env.APPLE_ID,
      '--password', env.APPLE_APP_SPECIFIC_PASSWORD,
      '--team-id', env.APPLE_TEAM_ID,
    ];
  }
  if (env.APPLE_API_KEY || env.APPLE_API_KEY_ID || env.APPLE_API_ISSUER) {
    const missing = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'].filter(k => !env[k]);
    if (missing.length) throw new Error(`Notarization requires ${missing.join(', ')}.`);
    return [
      '--key', env.APPLE_API_KEY,
      '--key-id', env.APPLE_API_KEY_ID,
      '--issuer', env.APPLE_API_ISSUER,
    ];
  }
  if (env.APPLE_KEYCHAIN_PROFILE) {
    const args = ['--keychain-profile', env.APPLE_KEYCHAIN_PROFILE];
    if (env.APPLE_KEYCHAIN) args.push('--keychain', env.APPLE_KEYCHAIN);
    return args;
  }
  throw new Error(
    'Notarization requires APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, ' +
    'or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_KEYCHAIN_PROFILE.'
  );
}

function createTempKeychainFromCscLink(cscLink, cscKeyPassword) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3pet-sign-'));
  try { fs.chmodSync(workDir, 0o700); } catch {}
  const p12Path = path.join(workDir, 'cert.p12');
  const keychainPath = path.join(workDir, 'signing.keychain-db');
  const keychainPass = crypto.randomBytes(32).toString('base64');

  const priorKeychains = String(capture('/usr/bin/security', ['list-keychains', '-d', 'user']) || '')
    .split('\n')
    .map(line => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  try {
    if (fs.existsSync(cscLink)) {
      fs.copyFileSync(cscLink, p12Path);
    } else {
      const cleaned = cscLink.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      fs.writeFileSync(p12Path, Buffer.from(cleaned, 'base64'), { mode: 0o600 });
    }

    execFileSync('/usr/bin/security', ['create-keychain', '-p', keychainPass, keychainPath], { stdio: 'inherit' });
    execFileSync('/usr/bin/security', ['set-keychain-settings', '-lut', '21600', keychainPath], { stdio: 'inherit' });
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', keychainPass, keychainPath], { stdio: 'inherit' });
    execFileSync('/usr/bin/security', [
      'import', p12Path,
      '-k', keychainPath,
      '-P', cscKeyPassword,
      '-T', '/usr/bin/codesign',
      '-T', '/usr/bin/productbuild',
      '-T', '/usr/bin/security',
    ], { stdio: 'inherit' });
    execFileSync('/usr/bin/security', [
      'set-key-partition-list',
      '-S', 'apple-tool:,apple:,codesign:',
      '-s',
      '-k', keychainPass,
      keychainPath,
    ], { stdio: 'inherit' });
    execFileSync('/usr/bin/security', [
      'list-keychains', '-d', 'user', '-s', keychainPath, ...priorKeychains,
    ], { stdio: 'inherit' });
  } catch (err) {
    try { execFileSync('/usr/bin/security', ['delete-keychain', keychainPath], { stdio: 'ignore' }); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true });
    throw err;
  }

  const cleanup = () => {
    try {
      if (priorKeychains.length) {
        execFileSync('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...priorKeychains], { stdio: 'ignore' });
      }
    } catch {}
    try { execFileSync('/usr/bin/security', ['delete-keychain', keychainPath], { stdio: 'ignore' }); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true });
  };

  return { keychainPath, cleanup };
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
  const beta = argv.includes('--beta');
  const dirOnly = argv.includes('--dir') || beta;
  const requested = [];
  if (argv.includes('--arm64')) requested.push('arm64');
  if (argv.includes('--x64')) requested.push('x64');
  const productName = beta ? 'T3 Pet Beta' : 'T3 Pet';
  const appId = beta ? 'dev.t3pet.desktop.beta' : null;

  if (argv.includes('--signed')) {
    const localKeychain = argv.includes('--local');
    const noNotarize = argv.includes('--no-notarize');
    const archs = requested.length ? requested : (beta ? ['arm64'] : ['arm64', 'x64']);
    let rawCscName = process.env.CSC_NAME || '';
    if (!localKeychain) {
      for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME']) {
        if (!process.env[name]) throw new Error(`Signed releases require ${name}.`);
      }
    } else if (!rawCscName) {
      rawCscName = discoverLocalDeveloperId();
      if (!rawCscName) {
        throw new Error('Signed local builds require CSC_NAME or a Developer ID Application certificate in the login Keychain.');
      }
    }
    const identity = normalizeIdentity(rawCscName);
    if (!identity) throw new Error('Signed releases require a non-empty CSC_NAME.');
    const notaryArgs = noNotarize ? null : resolveNotaryArgs(process.env);

    const pkg = require('../package.json');
    fs.mkdirSync(DIST, { recursive: true });
    for (const arch of archs) {
      fs.rmSync(path.join(DIST, arch === 'arm64' ? 'mac-arm64' : 'mac'), { recursive: true, force: true });
    }
    if (!dirOnly) {
      for (const name of ['T3-Pet-arm64.dmg', 'T3-Pet-x64.dmg', 'releases-arm64.json', 'releases-x64.json']) {
        fs.rmSync(path.join(DIST, name), { recursive: true, force: true });
      }
    }
    const buildConfig = {
      extends: null,
      ...pkg.build,
      forceCodeSigning: true,
      mac: {
        ...pkg.build.mac,
        identity,
        hardenedRuntime: true,
        notarize: !noNotarize,
        target: dirOnly
          ? [{ target: 'dir', arch: archs }]
          : [{ target: 'dmg', arch: archs }, { target: 'zip', arch: archs }],
        artifactName: 'T3-Pet-${version}-${arch}.${ext}',
      },
    };
    if (noNotarize) {
      buildConfig.mac.timestamp = 'none';
    }
    if (beta) {
      buildConfig.productName = productName;
      buildConfig.appId = appId;
      buildConfig.extraMetadata = {
        ...(pkg.build.extraMetadata || {}),
        productName,
        appId,
      };
    } else {
      const marker = path.join(DIST, 'signed-updates.json');
      fs.writeFileSync(marker, JSON.stringify({ enabled: true }));
      buildConfig.extraResources = [{ from: marker, to: 'signed-updates.json' }];
    }
    const config = path.join(DIST, 'signed-build.json');
    fs.writeFileSync(config, JSON.stringify(buildConfig));

    const tempKeychain = (!localKeychain && process.env.CSC_LINK)
      ? createTempKeychainFromCscLink(process.env.CSC_LINK, process.env.CSC_KEY_PASSWORD)
      : null;

    try {
      const builderEnv = { CSC_IDENTITY_AUTO_DISCOVERY: 'true', CSC_NAME: identity };
      const unsetEnv = [];
      if (tempKeychain) {
        builderEnv.CSC_KEYCHAIN = tempKeychain.keychainPath;
        unsetEnv.push('CSC_LINK', 'CSC_KEY_PASSWORD');
      } else {
        unsetEnv.push('CSC_LINK', 'CSC_KEY_PASSWORD');
      }
      run(BUILDER, ['--mac', '--publish', 'never', '--config', config], builderEnv, unsetEnv);

      if (!dirOnly) {
        // dmg-builder signs DMGs without --timestamp, which Apple's notary service
        // rejects. Re-sign both unversioned DMGs with --force --timestamp while the
        // signing keychain is still active, then notarize and staple each DMG.
        for (const arch of archs) {
          const dmgPath = path.join(DIST, `T3-Pet-${arch}.dmg`);
          if (!fs.existsSync(dmgPath)) {
            throw new Error(`Expected DMG not found after build: ${dmgPath}`);
          }
          console.log(`\n==> Signing ${path.basename(dmgPath)} with Developer ID + secure timestamp...`);
          const signArgs = ['--force', '--timestamp', '--sign', `Developer ID Application: ${identity}`];
          if (tempKeychain) signArgs.push('--keychain', tempKeychain.keychainPath);
          signArgs.push(dmgPath);
          run('/usr/bin/codesign', signArgs);

          if (!noNotarize) {
            console.log(`==> Notarizing ${path.basename(dmgPath)} with xcrun notarytool...`);
            run('xcrun', ['notarytool', 'submit', dmgPath, ...notaryArgs, '--wait']);
            console.log(`==> Stapling notarization ticket onto ${path.basename(dmgPath)}...`);
            run('xcrun', ['stapler', 'staple', dmgPath]);
          }
        }
      }
    } finally {
      if (tempKeychain) tempKeychain.cleanup();
    }

    if (!dirOnly) {
      run(process.execPath, ['tools/update-manifests.js']);
    }
    return;
  }
  const archs = requested.length ? requested : (beta ? ['arm64'] : ['arm64', 'x64']);

  for (const arch of archs) {
    const outDir = path.join(DIST, arch === 'arm64' ? 'mac-arm64' : 'mac');
    const appPath = path.join(outDir, `${productName}.app`);
    fs.rmSync(outDir, { recursive: true, force: true });

    console.log(`\n==> Packing ${productName} (${arch})...`);
    const packArgs = ['--mac', 'dir', `--${arch}`, '--publish', 'never', '-c.mac.identity=null'];
    if (beta) {
      packArgs.push(
        `-c.productName=${productName}`,
        `-c.extraMetadata.productName=${productName}`,
        `-c.appId=${appId}`,
        `-c.extraMetadata.appId=${appId}`,
      );
    }
    run(BUILDER, packArgs);

    console.log(`==> Inside-out ad-hoc signing ${path.relative(ROOT, appPath)}...`);
    adhocSignApp(appPath);

    if (!dirOnly) {
      console.log(`==> Creating DMG (${arch})...`);
      run(BUILDER, ['--mac', 'dmg', `--${arch}`, '--publish', 'never', '--prepackaged', appPath, '-c.mac.identity=null']);
    }
  }
}

main();
