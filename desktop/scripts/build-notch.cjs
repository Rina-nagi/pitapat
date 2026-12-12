const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const NOTCH = path.resolve(__dirname, '..', 'notch');
const PRODUCT = 'MousecrewNotch';
const BUILD_TIMEOUT_MS = 10 * 60_000;

function sourceFiles(notch) {
  const files = ['Package.swift', 'Package.resolved'];
  function visit(relative) {
    for (const entry of fs.readdirSync(path.join(notch, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) files.push(child);
    }
  }
  visit('Sources');
  return files.sort();
}

function sourceStamp(notch) {
  const hash = crypto.createHash('sha256');
  for (const file of sourceFiles(notch)) hash.update(`${file.split(path.sep).join('/')}\0`).update(fs.readFileSync(path.join(notch, file))).update('\0');
  return hash.digest('hex');
}

// 编不出来只退到顶部胶囊：她双击「打开壳子」那一步跟着 build 走，build 一失败 App 就起不来。
function buildNotch({ platform = process.platform, notch = NOTCH, run = spawnSync } = {}) {
  if (platform !== 'darwin') return 'skipped';
  const scratch = path.join(notch, '.build');
  const output = path.join(notch, 'dist', PRODUCT);
  const stampFile = path.join(scratch, 'mousecrew-source-stamp');
  const stamp = sourceStamp(notch);
  if (fs.existsSync(output) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp) return 'current';
  const args = ['build', '-c', 'release', '--arch', 'arm64', '--product', PRODUCT,
    '--package-path', notch, '--scratch-path', scratch, '--cache-path', path.join(scratch, 'cache')];
  const swift = (extra = []) => run('swift', [...args, ...extra], { encoding: 'utf8', timeout: BUILD_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  const built = swift();
  const located = built.status === 0 ? swift(['--show-bin-path']) : null;
  const binary = located?.status === 0 ? path.join(located.stdout.trim(), PRODUCT) : null;
  if (!binary || !fs.existsSync(binary)) {
    fs.rmSync(output, { force: true });
    fs.rmSync(stampFile, { force: true });
    const reason = built.error?.code || (built.status !== 0 ? `swift build exit ${built.status}` : 'no binary');
    console.warn(`[build-notch] notch helper not built (${reason}); calls use the top capsule. ${String(built.stderr || '').trim().split('\n').at(-1) || ''}`.trim());
    return 'failed';
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(binary, output);
  fs.chmodSync(output, 0o755);
  fs.writeFileSync(stampFile, stamp);
  console.log(`[build-notch] built ${path.relative(process.cwd(), output)}`);
  return 'built';
}

module.exports = buildNotch;

if (require.main === module) buildNotch();
