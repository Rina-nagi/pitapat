const fs = require('node:fs');
const path = require('node:path');
const { activeServerAt, claimStartup, DESKTOP_KIND, ACTIVE_SERVER_CODE } = require('../src/lib/server-runtime');
const { STATUS } = require('../src/routes/device-link');
const codec = require('../src/lib/device-link-code');
const localLink = require('./server-link-local');
const readLinkCode = require('./server-link-input');
const { request } = require('./server-link-http');
const { afterChange } = require('./server-link-restart');
const { result, linkFailure, statusResult } = require('./server-link-result');

const LOCAL_FAILURES = {
  desktop_backend: ['这台的后台是桌面 App 起的，在 App 里关联。', 403],
  backend_started: ['这台的后台刚起来了，再敲一次。', STATUS.busy],
  missing_config: ['先起一次后台，再来关联。', STATUS.busy],
  config_unavailable: ['读不到这台后台的配置。', STATUS.unreachable],
  token_unavailable: ['读不到这台后台的令牌。', STATUS.unreachable],
  backend_unavailable: ['这台后台没有回话；关联结果不明，请先查关联状态，不要直接再用关联码。', STATUS.unreachable],
};

function runtimeFailure(detail) {
  return Object.assign(new Error(`${detail}检查数据目录的权限，或者换成起后台的那个用户再敲。`),
    { cliCode: 'runtime_unavailable' });
}

async function readBackend(dataDir) {
  try { return await activeServerAt(dataDir); }
  catch { throw runtimeFailure('读不了这台后台的登记文件，什么都没改。'); }
}

async function offline(command, code) {
  if (!fs.existsSync(path.join(command.dataDir, 'config.json'))) {
    throw Object.assign(new Error(), { cliCode: 'missing_config' });
  }
  let release;
  try {
    if (command.link !== 'status') {
      try { release = claimStartup(command.dataDir); }
      catch (error) {
        if (error.code === ACTIVE_SERVER_CODE) throw error;
        throw runtimeFailure('读写不了这台后台的启动锁，什么都没改。');
      }
      const current = await readBackend(command.dataDir);
      if (current) throw Object.assign(new Error(),
        { cliCode: current.kind === DESKTOP_KIND ? 'desktop_backend' : 'backend_started' });
    }
    const link = localLink(command.dataDir);
    if (command.link === 'status') return link.status();
    return command.link === 'join' ? await link.join(code, command.name) : await link.leave();
  } finally {
    try { release?.(); }
    catch { throw runtimeFailure('这台后台的启动锁没清理成，关联结果不明；不要再用关联码，请先查关联状态。'); }
  }
}

async function runLink(command, { input = process.stdin, errorOutput = process.stderr, service }) {
  try {
    const record = await readBackend(command.dataDir);
    if (record?.kind === DESKTOP_KIND) throw Object.assign(new Error(), { cliCode: 'desktop_backend' });
    if (!record && !fs.existsSync(path.join(command.dataDir, 'config.json'))) {
      throw Object.assign(new Error(), { cliCode: 'missing_config' });
    }
    let code;
    if (command.link === 'join') {
      code = await readLinkCode(input, errorOutput);
      codec.decode(code);
    }
    const value = record ? await request(record, command.link === 'status' ? '/api/device-link' : `/api/device-link/${command.link}`,
      command.link === 'status' ? undefined : command.link === 'join' ? { linkCode: code, name: command.name } : {})
      : await offline(command, code);
    if (command.link === 'status') return statusResult(value);
    return await afterChange(command, value, record, service);
  } catch (error) {
    if (error.code === ACTIVE_SERVER_CODE) return result('starting', '后台正在起，请稍后再试。', STATUS.busy);
    if (error.cliCode === 'runtime_unavailable') return result(error.cliCode, error.message, STATUS.unreachable);
    const local = LOCAL_FAILURES[error.cliCode];
    return local ? result(error.cliCode, ...local) : linkFailure(error);
  }
}

module.exports = runLink;
