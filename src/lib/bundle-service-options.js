const fs = require('node:fs');
const path = require('node:path');

function hasBundleMarker(marker) {
  try {
    fs.lstatSync(marker);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new Error(`读不到后台包的 BUNDLE.json：${marker}`);
  }
}

function requireExecutable(file, name) {
  try {
    if (!fs.statSync(file).isFile()) throw new Error('不指向文件');
    fs.accessSync(file, fs.constants.X_OK);
  } catch (error) {
    throw new Error(`后台包缺少可执行的 ${name}：${file}`, { cause: error });
  }
}

function bundleServiceOptions(binPath, env = process.env) {
  const root = path.resolve(path.dirname(binPath), '..', '..');
  const marker = path.join(root, 'BUNDLE.json');
  if (!hasBundleMarker(marker)) return {};
  try {
    JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch {
    throw new Error(`后台包的 BUNDLE.json 读不出 JSON：${marker}`);
  }

  const nodeBin = path.join(root, 'node', 'bin');
  const piBin = path.join(root, 'pi', 'node_modules', '.bin');
  const nodePath = path.join(nodeBin, 'node');
  requireExecutable(nodePath, 'Node');
  requireExecutable(path.join(piBin, 'pi'), 'pi');
  const PATH = [nodeBin, piBin, env.PATH].filter(Boolean).join(path.delimiter);
  return { nodePath, env: { ...env, PATH } };
}

module.exports = { bundleServiceOptions };
