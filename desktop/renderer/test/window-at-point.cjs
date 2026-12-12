const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LOOKUP = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Hit {
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
}
'@
[void][Hit]::SetProcessDPIAware()
`;
const lookupLine = ({ x, y }) => `$p = New-Object Hit+P; $p.X = ${Math.round(x)}; $p.Y = ${Math.round(y)}; [Hit]::GetAncestor([Hit]::WindowFromPoint($p), 2).ToInt64()`;

function windowHandle(window) {
  const buffer = window.getNativeWindowHandle();
  return Number(buffer.length >= 8 ? buffer.readBigUInt64LE(0) : BigInt(buffer.readUInt32LE(0)));
}

// 测试环境的 PATH 里没有 PowerShell，从 SystemRoot 拼全路径起。
function topWindowsAt(points) {
  const script = LOOKUP + points.map(lookupLine).join('\n');
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000 });
  if (run.status !== 0) throw new Error(`window lookup failed: ${run.error || run.stderr}`);
  return run.stdout.trim().split(/\s+/).map(Number);
}

module.exports = { windowHandle, topWindowsAt };
