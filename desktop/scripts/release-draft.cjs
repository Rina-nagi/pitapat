const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TRANSFER_MS } = require('./release-checks.cjs');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assetsOf({ root, version, publicRepository, command }) {
  const view = command('gh', ['release', 'view', `v${version}`, '--repo', publicRepository, '--json', 'assets,name,url,tagName,isDraft'], { cwd: root });
  if (!view.ok) return null;
  try {
    return JSON.parse(view.stdout);
  } catch {
    return null;
  }
}

function remoteDigest(asset, { root, version, publicRepository, directory, command }) {
  if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) return { digest: asset.digest.slice('sha256:'.length) };
  const temp = path.join(directory, '.readback');
  fs.rmSync(temp, { recursive: true, force: true });
  fs.mkdirSync(temp, { recursive: true });
  const download = command('gh', ['release', 'download', `v${version}`, '--repo', publicRepository, '--pattern', asset.name, '--dir', temp, '--clobber'], { cwd: root, timeout: TRANSFER_MS });
  const file = path.join(temp, asset.name);
  const readback = !download.ok ? { error: download.stderr || download.stdout || 'gh release download 失败' }
    : fs.existsSync(file) ? { digest: sha256(file) } : { error: `下回来的目录里没有 ${asset.name}` };
  fs.rmSync(temp, { recursive: true, force: true });
  return readback;
}

function uploadMissing({ root, version, publicRepository, directory, files, assets, command }) {
  const byName = new Map((assets || []).map(asset => [asset.name, asset]));
  for (const file of files) {
    const name = path.basename(file), size = fs.statSync(file).size;
    const existing = byName.get(name);
    if (existing && existing.size === size) {
      const readback = remoteDigest(existing, { root, version, publicRepository, directory, command });
      if (readback.error) throw new Error(`读不到 ${name} 在草稿里的摘要（${readback.error}），先停下、不删不传`);
      if (readback.digest === sha256(file)) continue;
    }
    if (existing) {
      const remove = command('gh', ['release', 'delete-asset', `v${version}`, name, '--repo', publicRepository, '--yes'], { cwd: root });
      if (!remove.ok) throw new Error(`删不掉传错的 ${name}：${remove.stderr || remove.stdout}`);
    }
    const upload = command('gh', ['release', 'upload', `v${version}`, file, '--repo', publicRepository, '--clobber'], { cwd: root, timeout: TRANSFER_MS });
    if (!upload.ok) throw new Error(`传 ${name} 失败：${upload.stderr || upload.stdout}`);
    console.log(`RELEASE_UPLOADED ${name}`);
  }
}

function assetProblems({ root, version, publicRepository, directory, files, command }) {
  const assets = assetsOf({ root, version, publicRepository, command });
  if (!assets) throw new Error(`读不回 v${version} 的草稿`);
  if (assets.isDraft !== true) throw new Error(`v${version} 已经不是草稿了，不写它`);
  const byName = new Map(assets.assets.map(asset => [asset.name, asset]));
  const problems = [];
  for (const file of files) {
    const name = path.basename(file), local = sha256(file), size = fs.statSync(file).size;
    const asset = byName.get(name);
    if (!asset) { problems.push(`草稿里没有 ${name}`); continue; }
    if (asset.size !== size) { problems.push(`${name} 的字节数对不上：本地 ${size}，草稿 ${asset.size}`); continue; }
    const readback = remoteDigest(asset, { root, version, publicRepository, directory, command });
    if (readback.error) problems.push(`读不回 ${name} 来核 sha256：${readback.error}`);
    else if (readback.digest !== local) problems.push(`${name} 的 sha256 对不上：本地 ${local.slice(0, 12)}…，草稿 ${readback.digest.slice(0, 12)}…`);
  }
  return problems;
}

function verifyAssets({ root, version, publicRepository, directory, files, command }) {
  const assets = assetsOf({ root, version, publicRepository, command });
  if (!assets) throw new Error(`读不回 v${version} 的草稿`);
  if (assets.isDraft !== true) throw new Error(`v${version} 已经不是草稿了，不写它`);
  const problems = assetProblems({ root, version, publicRepository, directory, files, command });
  if (problems.length) throw new Error(problems[0]);
  return assets;
}

function publishDraft({ root, version, directory, head, changelog, existing, files, command, publicRepository, ourTitles }) {
  const notes = path.join(directory, 'release-notes.md');
  fs.writeFileSync(notes, `${changelog}\n`, { mode: 0o600 });
  let draft = existing;
  if (!draft) {
    const create = command('gh', ['release', 'create', `v${version}`, '--repo', publicRepository, '--draft',
      '--title', ourTitles[0], '--notes-file', notes], { cwd: root });
    if (!create.ok) throw new Error(`建草稿失败：${create.stderr || create.stdout}`);
    console.log('RELEASE_DRAFT_CREATED');
    draft = assetsOf({ root, version, publicRepository, command });
  }
  const current = assetsOf({ root, version, publicRepository, command });
  if (!current) throw new Error(`读不回 v${version} 的草稿`);
  if (current.isDraft === false) throw new Error(`v${version} 已经是正式 Release 了，不写它`);
  if (!ourTitles.includes(current.name)) throw new Error(`v${version} 的标题是「${current.name}」，不是本命令写的那两种，不写它`);
  if (current.name === ourTitles[1]) {
    const problems = assetProblems({ root, version, publicRepository, directory, files, command });
    if (problems.length) {
      console.log(`RELEASE_REPAIR ${problems.join('；')}`);
      uploadMissing({ root, version, publicRepository, directory, files, assets: current.assets, command });
      const remaining = assetProblems({ root, version, publicRepository, directory, files, command });
      if (remaining.length) throw new Error(remaining.join('；'));
    }
    console.log('RELEASE_DRAFT_ALREADY_NAMED');
    return { url: current.url, renamed: false };
  }
  uploadMissing({ root, version, publicRepository, directory, files, assets: current.assets, command });
  const verified = verifyAssets({ root, version, publicRepository, directory, files, command });
  const rename = command('gh', ['release', 'edit', `v${version}`, '--repo', publicRepository, '--title', ourTitles[1]], { cwd: root });
  if (!rename.ok) throw new Error(`改名失败：${rename.stderr || rename.stdout}`);
  const final = assetsOf({ root, version, publicRepository, command });
  if (!final || final.name !== ourTitles[1] || final.isDraft !== true) throw new Error(`改名后读不回「${ourTitles[1]}」这个草稿`);
  console.log(`RELEASE_DRAFT_NAMED files=${verified.assets.length}`);
  return { url: final.url, renamed: true };
}

module.exports = { publishDraft, sha256, assetsOf };