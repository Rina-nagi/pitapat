const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const releaseVersion = require('./releaseVersion');
const serverBundle = require('./serverBundle');
const serverBundleRelease = require('./serverBundleRelease');
const validateServerBundle = require('./validateServerBundle');
const downloadBundleAsset = require('./downloadBundleAsset');

const MANIFEST_LIMIT = 64 * 1024;

async function waitForTurn(previous, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    await Promise.race([previous, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function readManifest(file, names, signal) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MANIFEST_LIMIT) throw new Error('读不到后台包清单。');
  return validateServerBundle(await fs.readFile(file, { encoding: 'utf8', signal }), names);
}

async function checkArchive(file, manifest, signal) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size !== manifest.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex') === manifest.sha256.toLowerCase();
}

async function prune(root, folder, names) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('后台包缓存目录不是普通目录。');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(folder)).isDirectory()) throw new Error('后台包版本缓存不是普通目录。');
  for (const item of await fs.readdir(root, { withFileTypes: true })) {
    if (item.name !== names.version && item.isDirectory() && releaseVersion(item.name)) {
      await fs.rm(path.join(root, item.name), { recursive: true, force: true });
    }
  }
  for (const item of await fs.readdir(folder, { withFileTypes: true })) {
    if (!item.isFile()) continue;
    if ([names.archive, names.manifest].some(name => item.name.startsWith(`${name}.part-`))) {
      await fs.unlink(path.join(folder, item.name));
    }
  }
}

class ServerBundleCache {
  constructor({ userData, resourcesPath, fetch }) {
    this.root = path.join(userData, 'server-bundles');
    this.resourcesPath = resourcesPath;
    this.fetch = fetch;
    this.tail = Promise.resolve();
  }

  get(version, signal, onBytes) {
    const previous = this.tail;
    const job = waitForTurn(previous, signal).then(() => this._get(version, signal, onBytes));
    this.tail = Promise.allSettled([previous, job]).then(() => {});
    return job;
  }

  async _get(version, signal, onBytes) {
    const names = serverBundle.forVersion(version);
    const folder = path.join(this.root, version);
    await prune(this.root, folder, names);
    signal.throwIfAborted();
    const asset = path.join(folder, names.archive);
    const manifestFile = path.join(folder, names.manifest);
    try {
      const manifest = await readManifest(manifestFile, names, signal);
      if (await checkArchive(asset, manifest, signal)) return { file: asset, manifest, names };
    } catch {
      signal.throwIfAborted();
    }
    await Promise.all([asset, manifestFile].map(file => fs.rm(file, { force: true })));
    const release = await serverBundleRelease(this.resourcesPath, version);
    if (!release) throw new Error(`找不到核过的后台包。请把后台包和同名 JSON 清单放到 ${folder}。`);
    const manifest = await this._download(release, names, { asset, manifestFile }, signal, onBytes);
    return { file: asset, manifest, names };
  }

  async _download(release, names, paths, signal, onBytes) {
    const suffix = `.part-${randomUUID()}`;
    const manifestPart = paths.manifestFile + suffix;
    const assetPart = paths.asset + suffix;
    try {
      await downloadBundleAsset(this.fetch, release + names.manifest, manifestPart, { signal, maxBytes: MANIFEST_LIMIT });
      const manifest = await readManifest(manifestPart, names, signal);
      const result = await downloadBundleAsset(this.fetch, release + names.archive, assetPart, {
        signal, maxBytes: manifest.size, onBytes: bytes => onBytes?.(bytes, manifest.size),
      });
      if (result.bytes !== manifest.size || result.sha256 !== manifest.sha256.toLowerCase()) {
        throw new Error('下载的后台包大小或指纹没有对上。');
      }
      signal.throwIfAborted();
      await fs.rename(assetPart, paths.asset);
      await fs.rename(manifestPart, paths.manifestFile);
      return manifest;
    } finally {
      await Promise.all([manifestPart, assetPart].map(file => fs.rm(file, { force: true })));
    }
  }
}

module.exports = ServerBundleCache;
