const fs = require('node:fs');
const path = require('node:path');
const runCommand = require('../src/lib/run-command');
const { cleanEnv } = require('./server-cli-fixture.cjs');

function commandEnvironment(home) {
  const bin = path.join(home, 'fake-service-managers');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['systemctl', 'launchctl', 'schtasks', 'schtasks.exe']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\necho "fixture manager must not be reached" >&2\nexit 97\n', { mode: 0o700 });
  }
  const env = cleanEnv(home, { PATH: bin + path.delimiter + process.env.PATH });
  delete env.XDG_RUNTIME_DIR;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  return env;
}

async function cli(home, args, input, { entry = path.join(__dirname, '../bin/mousecrew-server.js'), extraEnv = {}, nodeArgs = [] } = {}) {
  try {
    const output = await runCommand(process.execPath, [...nodeArgs, entry, ...args], { input,
      env: { ...commandEnvironment(home), ...extraEnv }, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    return { code: 0, ...output };
  } catch (error) {
    if (!Number.isInteger(error.exitCode)) throw error;
    return { code: error.exitCode, stdout: error.stdout, stderr: error.stderr };
  }
}

module.exports = { commandEnvironment, cli };
