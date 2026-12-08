'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ExecutableLocator = require('../src/lib/ExecutableLocator');
const KiroExecutable = require('../src/lib/KiroExecutable');
const ACP_LOGINS = require('../src/lib/acp-providers');
const acpTerminalCommand = require('../src/lib/acp-terminal-command');
const runCommand = require('../src/lib/run-command');
const { formatArgs } = require('../kit/launch-options.mjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { createWindowsCommand } = require('./windows-fake-command');

for (const [id, { description }] of Object.entries(ACP_LOGINS)) {
  test(`${id} discovers the described Windows installation with a stale PATH and honors PATH first`, async t => {
    const { root, home } = temporaryRoot(t);
    const local = path.join(root, "owner's local data"), installed = path.join(local, ...description.installPaths.win32[0].path);
    const options = { env: { PATH: '', localappdata: local }, homeDir: home, platform: 'win32' };
    const locator = id === 'kiro' ? new KiroExecutable(options)
      : new ExecutableLocator(description.command, { ...options, fallbacks: description.installPaths.win32 });
    t.after(() => locator.destroy());
    assert.equal(await locator.locate(), null);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, '', { mode: 0o700 });
    assert.equal(await locator.locate(), installed);
    const bin = path.join(root, 'other bin'); fs.mkdirSync(bin);
    const preferred = path.join(bin, `${description.command}.exe`); fs.writeFileSync(preferred, '', { mode: 0o700 });
    options.env.PATH = bin;
    assert.equal(await locator.locate(), preferred);
    options.env.PATH = ''; delete options.env.localappdata;
    assert.equal(await locator.locate(), null);
    assert.deepEqual(description.installPaths.posix, [`~/.local/bin/${description.command}`]);
  });

  test(`${id} keeps POSIX login text identical and quotes PowerShell executable paths`, () => {
    const command = "/tools/owner's cli";
    for (const platform of ['darwin', 'linux']) {
      assert.equal(acpTerminalCommand(command, description, platform), formatArgs([command, ...description.loginArgs]));
    }
    const windows = acpTerminalCommand("C:\\Tools with space\\owner's cli.exe", description, 'win32');
    assert.ok(windows.includes("& 'C:\\Tools with space\\owner''s cli.exe'"));
    for (const [name, value] of Object.entries(description.env)) assert.ok(windows.includes(`$env:${name} = '${value}'; `));
  });
}

test('the Windows login owners find a newly installed executable and their returned commands execute in PowerShell', { skip: process.platform !== 'win32' }, async t => {
  const { root } = temporaryRoot(t), local = path.join(root, "owner's local data");
  const previous = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.PATH = ''; process.env.LOCALAPPDATA = local;
  t.after(() => { for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const [id, { login: Owner, description }] of Object.entries(ACP_LOGINS)) {
    const owner = new Owner({ description: { id, ...description },
      execFileImpl(_command, _args, _options, callback) {
        const child = new EventEmitter(); child.kill = () => true;
        setImmediate(() => { callback(null, '{}'); child.emit('close', 0); }); return child;
      }, runCommand: async () => ({ stdout: 'fixture\tFixture\n' }),
    });
    t.after(() => owner.destroy());
    assert.equal((await owner.provider()).installed, false);
    const installed = path.join(local, ...description.installPaths.win32[0].path), result = path.join(root, `${id}-args.json`);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    createWindowsCommand(path.dirname(installed), path.basename(installed, '.exe'),
      `require('node:fs').writeFileSync(${JSON.stringify(result)}, JSON.stringify({args:process.argv.slice(2),env:Object.fromEntries(${JSON.stringify(Object.keys(description.env))}.map(key=>[key,process.env[key]]))}));`);
    const provider = await owner.provider();
    assert.equal(provider.installed, true); assert.equal(provider.command, installed);
    const script = path.join(root, `${id}-login.ps1`);
    fs.writeFileSync(script, `\uFEFF$ErrorActionPreference = 'Stop'\r\n${provider.terminalLoginCommand}\r\nexit $LASTEXITCODE\r\n`);
    await runCommand(powershell, ['-NoProfile', '-NonInteractive', '-File', script], { timeout: 20_000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), { args: description.loginArgs, env: description.env });
  }
});
