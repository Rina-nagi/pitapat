const fs = require('node:fs');
const path = require('node:path');
const serverBundle = require('../main/serverBundle');
const validateServerBundle = require('../main/validateServerBundle');
const { sha256 } = require('./release-draft.cjs');

function attemptDirectories(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => /^server-\d+$/.test(name)).sort((left, right) => Number(left.slice(7)) - Number(right.slice(7)));
}

function readBundle(output, version, head) {
  const names = serverBundle.forVersion(version);
  const manifestFile = path.join(output, names.manifest), archiveFile = path.join(output, names.archive);
  if (!fs.existsSync(manifestFile) || !fs.existsSync(archiveFile)) return null;
  let manifest;
  try {
    manifest = validateServerBundle(fs.readFileSync(manifestFile, 'utf8'), { ...names, commit: head });
  } catch {
    return null;
  }
  const archive = fs.statSync(archiveFile);
  if (archive.size !== manifest.size || sha256(archiveFile) !== manifest.sha256.toLowerCase()) return null;
  return { directory: output, manifest, files: [archiveFile, manifestFile] };
}

function existingBundle(directory, version, head) {
  for (const name of attemptDirectories(directory).reverse()) {
    const found = readBundle(path.join(directory, name), version, head);
    if (found) return found;
  }
  return null;
}

async function collectServerPackage({ root, version, directory, head, commandAsync }) {
  const found = existingBundle(directory, version, head);
  if (found) {
    console.log(`SERVER_PACKAGE_REUSED ${found.directory}`);
    return found;
  }
  const used = new Set(attemptDirectories(directory));
  let attempt = 1;
  while (used.has(`server-${attempt}`)) attempt += 1;
  const output = path.join(directory, `server-${attempt}`);
  console.log(`SERVER_PACKAGE_START ${output}`);
  const result = await commandAsync('npm', ['--prefix', path.join(root, 'desktop'), 'run', 'package:server', '--', output, version],
    { cwd: root, timeout: 4 * 60 * 60 * 1000 });
  if (!result.ok) {
    const tail = `${result.stdout || ''}\n${result.stderr || ''}`.trim().split('\n').slice(-12).join('\n');
    throw new Error(`Linux 后台包出包红了（${output}），不建草稿：\n${tail}`);
  }
  const built = readBundle(output, version, head);
  if (!built) throw new Error(`Linux 后台包出包跑完了，但 ${serverBundle.forVersion(version).manifest} 对不上 ${head.slice(0, 8)} / ${version}，或文件的字节数和 sha256 对不上`);
  return built;
}

module.exports = { collectServerPackage };
