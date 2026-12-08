const fs = require('node:fs');
const path = require('node:path');
const { SystemService } = require('../src/lib/system-service');
const linux = require('../src/lib/system-service-linux');
const { UNIT_NAME } = require('../src/lib/system-service-common');
const mac = require('../src/lib/system-service-mac');
const outboundRequest = require('../src/lib/outbound-request');
const { main } = require('../bin/mousecrew-server');

async function fakeRunner(command, args) {
  const restarting = command === 'systemctl' && args[1] === 'restart'
    || command === 'launchctl' && args[0] === 'kickstart';
  if (restarting) {
    const response = await outboundRequest({ url: process.env.MOUSECREW_TEST_RESTART_CONTROL,
      method: 'POST', timeoutMs: 10_000, maxBytes: 1024, redirect: 'error' });
    try {
      const value = JSON.parse(await response.text());
      return { status: value.ok ? 0 : 1, stdout: value.lines.join(' '), stderr: '' };
    } finally { await response.close(); }
  }
  const pid = process.env.MOUSECREW_TEST_MANAGED_PID;
  if (command === 'systemctl' && args[1] === 'show') return { status: 0, stdout: `MainPID=${pid}\n` };
  if (command === 'systemctl' && args[1] === 'reset-failed') return { status: 0, stdout: '' };
  if (command === 'launchctl' && args[0] === 'print') return { status: 0, stdout: `job = {\n  pid = ${pid}\n}` };
  return { status: 1, stderr: 'fixture manager rejected an unexpected command' };
}

const context = SystemService.prototype._context;
SystemService.prototype._context = function () {
  return { ...context.call(this), run: fakeRunner };
};
const ctx = new SystemService()._context();
const file = process.platform === 'linux' ? path.join(linux.unitDirectory(ctx.env, ctx.home), UNIT_NAME) : mac.plistPath(ctx);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, 'fixture installed definition; no real manager is called');
main().catch(() => { console.error('test CLI failed'); process.exitCode = 1; });
