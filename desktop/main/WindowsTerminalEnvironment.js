const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = `$ErrorActionPreference='Stop'
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$machine=[Environment]::GetEnvironmentVariables('Machine')
$userVars=[Environment]::GetEnvironmentVariables('User')
[pscustomobject]@{machine=$machine;user=$userVars} | ConvertTo-Json -Depth 4 -Compress`;
const INHERITED = ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'LOGONSERVER', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  'ALLUSERSPROFILE', 'PROGRAMDATA', 'PUBLIC', 'SESSIONNAME', 'OS', 'ProgramFiles', 'ProgramFiles(x86)',
  'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432'];

function WindowsTerminalEnvironment(env, read = execFileSync) {
  let child;
  try {
    const root = Object.entries(env).find(([name]) => name.toUpperCase() === 'SYSTEMROOT')?.[1];
    const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const start = Date.now();
    const output = read(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(SCRIPT, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 1000, windowsHide: true });
    if (Date.now() - start > 1000) throw new Error('environment read exceeded one second');
    const values = JSON.parse(output);
    child = { ...values.machine };
    for (const [name, value] of Object.entries(values.user)) {
      const previous = Object.keys(child).find(key => key.toUpperCase() === name.toUpperCase());
      if (previous) delete child[previous];
      child[name] = value;
    }
    const machinePath = Object.entries(values.machine).find(([name]) => name.toUpperCase() === 'PATH')?.[1] || '';
    const userPath = Object.entries(values.user).find(([name]) => name.toUpperCase() === 'PATH')?.[1] || '';
    for (const key of Object.keys(child)) if (key.toUpperCase() === 'PATH') delete child[key];
    child.PATH = [machinePath, userPath].filter(Boolean).join(';');
    for (const name of INHERITED) {
      const entry = Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase());
      if (entry && !Object.keys(child).some(key => key.toUpperCase() === name.toUpperCase())) child[entry[0]] = entry[1];
    }
    for (const key of Object.keys(child)) {
      if (typeof child[key] !== 'string') continue;
      child[key] = child[key].replace(/%([^%]+)%/g, (match, name) => {
        const entry = Object.entries(child).find(([other]) => other.toUpperCase() === name.toUpperCase());
        return entry && entry[0] !== key ? entry[1] : match;
      });
    }
  } catch {
    console.warn('终端读取用户环境失败或超时，使用过滤后的 App 环境');
    child = { ...env };
  }
  for (const key of Object.keys(child)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('MOUSECREW_') || upper.startsWith('ELECTRON_') || upper.startsWith('NPM_')
        || ['PI_CODING_AGENT_DIR', 'NODE_OPTIONS', 'INIT_CWD'].includes(upper)) delete child[key];
    else if (upper === 'PATH') {
      child[key] = String(child[key]).split(';').filter(item => !/(?:^|[\\/])node_modules[\\/]\.bin[\\/]*$/i.test(item)).join(';');
    }
  }
  for (const key of Object.keys(child)) if (key.toUpperCase() === 'TERM') delete child[key];
  child.TERM = 'xterm-256color';
  return child;
}

module.exports = WindowsTerminalEnvironment;
