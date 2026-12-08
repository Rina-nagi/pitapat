'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const WindowsTerminalEnvironment = require('../desktop/main/WindowsTerminalEnvironment');
const WindowsTerminalShell = require('../desktop/main/WindowsTerminalShell');

async function prepareWindowsTerminalProfile(home, marker) {
  const now = Date.now;
  let registryRead = false;
  let registryEnv;
  try {
    const started = now();
    Date.now = () => started;
    registryEnv = WindowsTerminalEnvironment(process.env, (file, args, options) => {
      const value = execFileSync(file, args, { ...options, timeout: 15000 });
      const parsed = JSON.parse(value);
      if (!parsed.machine || !parsed.user) throw new Error('invalid environment');
      registryRead = true;
      return value;
    });
  } finally { Date.now = now; }
  if (!registryRead) throw new Error('user environment preflight failed; terminal not started');
  const fallbackEnv = WindowsTerminalEnvironment(process.env, () => { throw new Error('test fallback'); });
  const verified = [];
  for (const env of [registryEnv, fallbackEnv]) {
    const shell = WindowsTerminalShell(env);
    if (!shell) throw new Error('PowerShell not found for profile preflight');
    const directory = path.join(home, 'Documents', /(?:^|[\\/])pwsh\.exe$/i.test(shell) ? 'PowerShell' : 'WindowsPowerShell');
    fs.mkdirSync(directory, { recursive: true });
    const expected = path.join(directory, 'Microsoft.PowerShell_profile.ps1');
    const script = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::Write($PROFILE.CurrentUserCurrentHost)';
    const actual = await new Promise((resolve, reject) => execFile(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { env, encoding: 'utf8', windowsHide: true, timeout: 15000 },
    (error, stdout) => error ? reject(new Error('PowerShell profile preflight failed')) : resolve(stdout.trim())));
    if (path.win32.resolve(actual).toLowerCase() !== path.win32.resolve(expected).toLowerCase()) {
      throw new Error('PowerShell profile is not in the test home; terminal not started');
    }
    verified.push({ shell, profile: expected });
  }
  for (const profile of new Set(verified.map(item => item.profile))) {
    fs.writeFileSync(profile, `[Console]::WriteLine('PROFILE_${marker}')\r\n`, { flag: 'wx' });
  }
  return verified;
}

module.exports = prepareWindowsTerminalProfile;

if (require.main === module) {
  const config = JSON.parse(process.argv[2]);
  prepareWindowsTerminalProfile(config.home, config.marker).then(result => console.log('PROFILE_PREFLIGHT ' + JSON.stringify(result)), error => {
    console.error('PROFILE_PREFLIGHT_ERROR ' + error.message);
    process.exitCode = 1;
  });
}
