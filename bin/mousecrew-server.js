#!/usr/bin/env node

const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { SystemService } = require('../src/lib/system-service');
const { bundleServiceOptions } = require('../src/lib/bundle-service-options');
const { ACTIVE_SERVER_CODE } = require('../src/lib/server-runtime');
const { removeStartFailure, writeStartFailure } = require('../src/lib/start-failure');

const USAGE = `用法：
  mousecrew-server run [--data-dir <目录>]
  mousecrew-server service install [--data-dir <目录>]
  mousecrew-server service status [--data-dir <目录>]
  mousecrew-server service uninstall [--data-dir <目录>]
  mousecrew-server service restart [--data-dir <目录>]
  mousecrew-server link join [--data-dir <目录>] [--name <名字>] < 关联码文件
  mousecrew-server link leave [--data-dir <目录>]
  mousecrew-server link status [--data-dir <目录>]

关联码只从标准输入读第一行，不放在参数或环境变量里。
service 在 Linux（systemd 用户单元）、macOS（launchd 用户代理）、
Windows（当前用户的计划任务）上管理后台：install 装、status 查、uninstall 卸；
restart 只重起已装的那份，不重写服务。别的系统上会说装不了。`;

const SERVICE_VERBS = ['install', 'status', 'uninstall', 'restart'];

function parseCommand(argv) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: { 'data-dir': { type: 'string' }, name: { type: 'string' } },
  });
  const requested = parsed.values['data-dir'] || path.join(os.homedir(), '.config', 'mousecrew');
  const dataDir = path.resolve(process.cwd(), requested);
  const [verb, sub] = parsed.positionals;
  if (verb === 'link' && parsed.positionals.length === 2 && ['join', 'leave', 'status'].includes(sub)) {
    if (sub !== 'join' && parsed.values.name !== undefined) throw new Error('只有关联时能指定名字');
    return { verb, link: sub, dataDir, ...(sub === 'join' ? { name: parsed.values.name ?? os.hostname() } : {}) };
  }
  if (parsed.values.name !== undefined) throw new Error('只有关联时能指定名字');
  if (verb === 'run' && parsed.positionals.length === 1) return { verb: 'run', dataDir };
  if (verb === 'service' && parsed.positionals.length === 2 && SERVICE_VERBS.includes(sub)) {
    return { verb: 'service', service: sub, dataDir };
  }
  throw new Error('不支持的动词');
}

async function main(argv = process.argv.slice(2)) {
  let command;
  try { command = parseCommand(argv); }
  catch {
    const { EXIT_CODES } = require('./server-link-result');
    throw Object.assign(new Error('[invalid_command] 命令用不了，请照用法输入；关联码只从标准输入读。'),
      { exitCode: EXIT_CODES.invalid_command });
  }
  if (command.verb === 'run') {
    try {
      const { runStandalone } = require('../src/server');
      await runStandalone({ dataDir: command.dataDir });
    } catch (error) {
      if (error?.code !== ACTIVE_SERVER_CODE) {
        try {
          writeStartFailure(command.dataDir, error);
        } catch (writeError) {
          console.error(`无法写入启动失败记录：${writeError.message}`);
        }
      }
      throw error;
    }
    try {
      removeStartFailure(command.dataDir);
    } catch (error) {
      console.error(`无法删除旧的启动失败记录：${error.message}`);
    }
    return;
  }
  if (command.verb === 'link') {
    const runLink = require('./server-link');
    const result = await runLink(command, { service: new SystemService({ binPath: __filename }) });
    for (const line of result.lines) console.log(line);
    process.exitCode = result.exitCode;
    return result;
  }
  const options = command.service === 'install' ? bundleServiceOptions(__filename) : {};
  const service = new SystemService({ binPath: __filename, ...options });
  const result = await service[command.service]({ dataDir: command.dataDir });
  for (const line of result.lines) console.log(line);
  if (!result.ok) process.exitCode = result.code || 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exit(error.exitCode || 1);
  });
}

module.exports = { main, parseCommand, USAGE };
