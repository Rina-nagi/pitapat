// npm run api-v1-lock：跑全部根测试，带录样子工具（package.json 的 test 脚本里已挂 --require）重写锁和请求样子，
// 再照新的重新生成接口文档。
// 默认只加；--allow-remove 后带完整口子名只替换点名的口子，不带名字仍整份替换，并打出删了哪几条。
// 走 npm test 的同一条命令，避免和 test 脚本漂开。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const lockFile = path.join(root, 'test', 'fixtures', 'api-v1-shapes.lock.json');

// 只认本次显式 --allow-remove；父环境带来的旧许可一律清掉，避免「没传参也能删」。
function buildEnv(argv, baseEnv) {
  const index = argv.indexOf('--allow-remove');
  const routes = index < 0 ? [] : argv.slice(index + 1);
  if (routes.some(route => !/^[A-Z]+ \/[^\s?]*$/.test(route))) {
    throw new Error('api-v1-lock：--allow-remove 后要带完整口子名，例如 "GET /api/threads"');
  }
  const env = {
    ...baseEnv,
    API_V1_SHAPES_WRITE: lockFile,
    API_V1_SHAPES_LOCK: lockFile,
  };
  if (index >= 0) env.API_V1_SHAPES_ALLOW_REMOVE = routes.length ? JSON.stringify(routes) : '1';
  else delete env.API_V1_SHAPES_ALLOW_REMOVE;
  return env;
}

function run() {
  const env = buildEnv(process.argv, process.env);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['test'], { cwd: root, env, stdio: 'inherit' });
  if (result.status) {
    console.error(`api-v1-lock：跑测试退出码 ${result.status}，有失败，不写锁（按上面红行看是哪几份）`);
    process.exit(result.status);
  }
  if (!fs.existsSync(lockFile)) {
    console.error('api-v1-lock：没写出锁文件');
    process.exit(1);
  }
  try {
    JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  } catch {
    console.error('api-v1-lock：锁文件写坏了');
    process.exit(1);
  }
  require('./api-v1-docs.js').write();
}

if (require.main === module) run();

module.exports = { buildEnv };
