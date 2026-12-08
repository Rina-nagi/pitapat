const fs = require('node:fs/promises');
const path = require('node:path');

const RELEASE_FIELDS = /^(provider|owner|repo):\s*([A-Za-z0-9_.-]+)\s*$/;

async function serverBundleRelease(resourcesPath, version) {
  if (!resourcesPath) return null;
  const file = path.join(resourcesPath, 'app-update.yml');
  const config = await fs.readFile(file, 'utf8').catch(() => null);
  if (!config) return null;
  const fields = new Map();
  for (const line of config.split(/\r?\n/)) {
    const match = RELEASE_FIELDS.exec(line);
    if (!match) continue;
    if (fields.has(match[1])) return null;
    fields.set(match[1], match[2]);
  }
  const owner = fields.get('owner');
  const repo = fields.get('repo');
  if (fields.get('provider') !== 'github' || !owner || !repo || ['.', '..'].includes(owner) || ['.', '..'].includes(repo)) return null;
  return `https://github.com/${owner}/${repo}/releases/download/v${version}/`;
}

module.exports = serverBundleRelease;
