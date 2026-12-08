const fs = require('node:fs');
const path = require('node:path');

const ARTIFACTS = [`Pitapat-%VERSION%-mac-arm64.dmg`, `Pitapat-%VERSION%-mac-arm64.dmg.blockmap`,
  `Pitapat-%VERSION%-mac-arm64.zip`, `Pitapat-%VERSION%-mac-arm64.zip.blockmap`, 'latest-mac.yml'];

function attemptDirectories(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => /^mac-\d+$/.test(name)).sort((left, right) => Number(left.slice(4)) - Number(right.slice(4)));
}

function readResult(output, version, head) {
  const file = path.join(output, 'result.json');
  if (!fs.existsSync(file)) return null;
  let result;
  try {
    result = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return result.candidate === head && result.version === version ? result : null;
}

function existingResult(directory, version, head) {
  for (const name of attemptDirectories(directory).reverse()) {
    const output = path.join(directory, name);
    const result = readResult(output, version, head);
    if (result) return { output, result };
  }
  return null;
}

async function collectMacPackage({ root, version, directory, head, command, commandAsync }) {
  const found = existingResult(directory, version, head);
  if (found) {
    console.log(`MAC_PACKAGE_REUSED ${found.output}`);
    return { directory: found.output, result: found.result, files: artifactFiles(found.result.artifacts, version) };
  }
  const used = new Set(attemptDirectories(directory));
  let attempt = 1;
  while (used.has(`mac-${attempt}`)) attempt += 1;
  const output = path.join(directory, `mac-${attempt}`);
  console.log(`MAC_PACKAGE_START ${output}`);
  const result = await commandAsync('npm', ['--prefix', path.join(root, 'desktop'), 'run', 'package:mac', '--', output, directory],
    { cwd: root, timeout: 4 * 60 * 60 * 1000 });
  if (!result.ok) {
    const tail = `${result.stdout || ''}\n${result.stderr || ''}`.trim().split('\n').slice(-12).join('\n');
    throw new Error(`Mac 出包红了（${output}），不建草稿：\n${tail}`);
  }
  const built = readResult(output, version, head);
  if (!built) throw new Error(`Mac 出包跑完了，但 ${path.join(output, 'result.json')} 的 candidate/version 对不上 ${head.slice(0, 8)} / ${version}`);
  return { directory: output, result: built, files: artifactFiles(built.artifacts, version) };
}

function artifactFiles(artifactsDirectory, version) {
  const wanted = ARTIFACTS.map(name => name.replace('%VERSION%', version));
  const files = [];
  for (const name of wanted) {
    const file = path.join(artifactsDirectory, name);
    if (fs.existsSync(file)) files.push(file);
    else if (!name.endsWith('.zip.blockmap')) throw new Error(`Mac 产物缺了 ${name}（在 ${artifactsDirectory}）`);
  }
  return files;
}

module.exports = { collectMacPackage, artifactFiles, ARTIFACTS };