const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const asar = require('@electron/asar');
const nativeBinary = require('./native-binary.cjs');
const { version } = require('../../package.json');

// 打 asar 以后 <resources>/app 这个目录不存在：Electron 那一半在 app.asar 里，后台那一半在
// 旁边的 app.asar.unpacked。读单一律走这层，别拿普通 fs 直接往 app.asar 里走（会 ENOTDIR）。
function runtimeLayout(runtime) {
  const joined = relative => path.join(runtime, relative);
  if (fs.existsSync(joined('package.json'))) {
    return {
      unpacked: runtime,
      entries: null,
      read: relative => fs.readFileSync(joined(relative), 'utf8'),
      exists: relative => fs.existsSync(joined(relative)),
      list: relative => fs.readdirSync(joined(relative)),
      mode: relative => fs.statSync(joined(relative)).mode,
    };
  }
  const archive = `${runtime}.asar`;
  assert.ok(fs.existsSync(archive), `Missing runtime archive: ${archive}`);
  const unpacked = `${runtime}.asar.unpacked`;
  const entries = new Set(asar.listPackage(archive).map(entry => entry.replace(/^[/\\]/, '').split(path.sep).join('/')));
  const normalized = relative => relative.split(path.sep).join('/');
  // 归档里的条目按建包那台的路径分隔符存（Windows 上是 \），extractFile 照那个拼；listPackage 的
  // 结果我们已经统一成 /，所以交回去之前换回来。
  const archived = relative => normalized(relative).split('/').join(path.sep);
  const onDisk = relative => fs.existsSync(path.join(unpacked, relative));
  return {
    unpacked,
    entries,
    read: relative => (onDisk(relative)
      ? fs.readFileSync(path.join(unpacked, relative), 'utf8')
      : asar.extractFile(archive, archived(relative)).toString('utf8')),
    exists: relative => entries.has(normalized(relative)) || onDisk(relative)
      || [...entries].some(entry => entry.startsWith(`${normalized(relative)}/`)),
    list: relative => {
      const prefix = `${normalized(relative)}/`;
      const found = new Set([...entries].filter(entry => entry.startsWith(prefix)).map(entry => entry.slice(prefix.length).split('/')[0]));
      for (const name of fs.existsSync(path.join(unpacked, relative)) ? fs.readdirSync(path.join(unpacked, relative)) : []) found.add(name);
      return [...found].sort();
    },
    mode: relative => fs.statSync(path.join(unpacked, relative)).mode,
  };
}

function checkUpdateFeed(resources) {
  const file = path.join(resources, 'app-update.yml');
  assert.ok(fs.existsSync(file), `Missing update feed config: ${file}`);
  const text = fs.readFileSync(file, 'utf8');
  const field = name => {
    const line = text.split(/\r?\n/).find(value => value.startsWith(`${name}:`));
    return line ? line.slice(name.length + 1).trim().replace(/^['"]|['"]$/g, '') : '';
  };
  assert.equal(field('provider'), 'github', `app-update.yml provider is ${field('provider') || 'missing'}`);
  assert.equal(field('owner'), 'Rina-nagi', `app-update.yml owner is ${field('owner') || 'missing'}`);
  assert.equal(field('repo'), 'pitapat', `app-update.yml repo is ${field('repo') || 'missing'}`);
  assert.doesNotMatch(text, /(?:^|\n)\s*(?:token|authorization)\s*:/i, 'app-update.yml must not carry a token');
}

const NOTICES = ['desktop/renderer/dist/THIRD-PARTY-NOTICES.txt', 'desktop/renderer/dist-mobile/THIRD-PARTY-NOTICES.txt'];

function checkNotices(layout) {
  for (const entry of NOTICES) {
    assert.ok(layout.exists(entry) && layout.read(entry).trim(), `Missing third-party notices: ${entry}`);
  }
}

const NOTCH_HELPER = 'desktop/notch/dist/MousecrewNotch';

function checkNotchHelper(layout) {
  const file = path.join(layout.unpacked, NOTCH_HELPER);
  assert.ok(fs.existsSync(file), `Missing unpacked notch helper: ${NOTCH_HELPER}`);
  assert.ok(fs.statSync(file).mode & 0o111, 'The notch helper must be executable.');
  assert.deepEqual(nativeBinary(file), { platform: 'darwin', arches: ['arm64'] }, 'The notch helper must be an arm64 Mach-O.');
}

function packageContents({ resources, runtime, stage, platform, arch }) {
  checkUpdateFeed(resources);
  const layout = runtimeLayout(runtime);
  for (const entry of ['src/server.js', 'bin/mousecrew-recall', 'kit', 'node_modules', 'desktop/main/AppIdentity.js',
    'desktop/renderer/dist/index.html', 'desktop/renderer/dist-mobile/index.html',
    'desktop/node_modules/@earendil-works/pi-coding-agent/package.json', 'desktop/node_modules/node-pty/package.json']) {
    assert.ok(layout.exists(entry), `Missing runtime path: ${entry}`);
  }
  checkNotices(layout);
  assert.equal(JSON.parse(layout.read('package.json')).version, version);
  const dependencies = path.join('desktop/node_modules');
  const production = JSON.parse(fs.readFileSync(path.join(stage, 'desktop/package.json'), 'utf8')).dependencies;
  for (const name of Object.keys(production)) {
    assert.ok(layout.exists(path.join(dependencies, name, 'package.json')), `Missing desktop production dependency: ${name}`);
  }
  function packages(root) {
    const result = [];
    function visit(directory) {
      for (const entry of fs.readdirSync(directory)) {
        if (entry.startsWith('.')) continue;
        const file = path.join(directory, entry);
        if (entry.startsWith('@')) { visit(file); continue; }
        const manifest = JSON.parse(fs.readFileSync(path.join(file, 'package.json'), 'utf8'));
        result.push(`${path.relative(root, file).split(path.sep).join('/')}=${manifest.name}@${manifest.version}`);
        const nested = path.join(file, 'node_modules');
        if (fs.existsSync(nested)) visit(nested);
      }
    }
    visit(root);
    return result.sort();
  }
  function archivedPackages() {
    const prefix = `${dependencies.split(path.sep).join('/')}/`;
    const shape = /^(?:@[^/]+\/)?[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*$/;
    const result = [];
    for (const entry of layout.entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith('/package.json')) continue;
      const directory = entry.slice(prefix.length, -'/package.json'.length);
      if (!shape.test(directory)) continue;
      const manifest = JSON.parse(layout.read(`${prefix}${directory}/package.json`));
      result.push(`${directory}=${manifest.name}@${manifest.version}`);
    }
    return result.sort();
  }
  const expected = packages(path.join(stage, 'desktop/node_modules'));
  const actual = layout.entries ? archivedPackages() : packages(path.join(runtime, dependencies));
  assert.deepEqual(actual, expected, 'Desktop production package inventory differs from stage.');
  const prebuilds = path.join(dependencies, 'node-pty/prebuilds');
  assert.deepEqual(layout.list(prebuilds), [`${platform}-${arch}`], 'node-pty must contain only the target prebuild.');
  if (platform === 'darwin') assert.ok(layout.mode(path.join(prebuilds, `${platform}-${arch}`, 'spawn-helper')) & 0o111, 'Mac spawn-helper must be executable.');
  if (platform === 'darwin') checkNotchHelper(layout);
  if (platform === 'win32') {
    for (const entry of ['conpty/conpty.dll', 'conpty/OpenConsole.exe']) {
      assert.ok(layout.exists(path.join(prebuilds, `${platform}-${arch}`, entry)), `node-pty must ship ${entry}; the Windows terminal loads it from beside the .node file.`);
    }
  }
  console.log(`PACKAGE_CONTENTS_VERIFIED runtime=${layout.unpacked} stage=${stage} desktop_packages=${actual.length} target=${platform}-${arch}`);
  return actual;
}

module.exports = packageContents;