const fs = require('node:fs');
const path = require('node:path');

function WindowsTerminalShell(env, exists = fs.existsSync) {
  const get = name => Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
  const dirs = String(get('PATH') || '').split(';').filter(Boolean);
  const programs = get('ProgramFiles');
  const local = get('LOCALAPPDATA');
  const systemRoot = get('SystemRoot');
  const candidates = [
    ...dirs.map(dir => path.win32.join(dir.replace(/^"|"$/g, ''), 'pwsh.exe')),
    ...(programs ? [path.win32.join(programs, 'PowerShell', '7', 'pwsh.exe')] : []),
    ...(local ? [path.win32.join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
    ...(systemRoot ? [path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')] : []),
  ];
  return candidates.find(candidate => exists(candidate)) || null;
}

module.exports = WindowsTerminalShell;
