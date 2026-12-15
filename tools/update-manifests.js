// Publish one Squirrel.Mac JSON feed per architecture alongside signed ZIPs.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const version = require('../package.json').version;
const dist = path.resolve(__dirname, '../dist');
for (const arch of ['arm64', 'x64']) {
  const name = `T3-Pet-${version}-${arch}.zip`;
  const bytes = fs.readFileSync(path.join(dist, name));
  const feed = {
    currentRelease: version,
    releases: [{
      version,
      updateTo: {
        version,
        name: version,
        pub_date: new Date().toISOString(),
        notes: `T3 Pet ${version}`,
        url: `https://github.com/arsotirchellis/t3-pet/releases/download/v${version}/${name}`,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      },
    }],
  };
  fs.writeFileSync(path.join(dist, `releases-${arch}.json`), JSON.stringify(feed, null, 2));
}
