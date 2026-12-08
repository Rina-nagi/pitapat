'use strict';

// Fake Claude Code for tests that must go through the real spawn path.
//
// POSIX: an executable `#!/usr/bin/env node` script.
// Windows: a real .exe, because Node without a shell cannot start a script and
// `node.exe` + NODE_OPTIONS cannot take over a command line whose first argument
// is `--input-format` (Node rejects it before the preload runs). The launcher is
// compiled here from C# with the in-box .NET Framework compiler; it records its
// own argv, then hands stdin/stdout/stderr to `node <script>`.
//
// The fake's own behavior is the `source` argument. It can call:
//   record(kind, value)  -> appends JSON to `<name>.<kind>.jsonl` in the same directory
// and it already has `fs`, `path`, `here`, `name`, `record` in scope.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LAUNCHER = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

class FakeClaudeLauncher
{
    static string Json(string value)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '\\') sb.Append("\\\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static string Quote(string argument)
    {
        if (argument.Length > 0 && argument.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return argument;
        var sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in argument)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
                continue;
            }
            sb.Append('\\', backslashes);
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        return sb.Append('"').ToString();
    }

    static void Pump(Stream from, Stream to)
    {
        var buffer = new byte[8192];
        int read;
        while ((read = from.Read(buffer, 0, buffer.Length)) > 0)
        {
            to.Write(buffer, 0, read);
            to.Flush();
        }
    }

    static int Main(string[] args)
    {
        try
        {
            var parts = new List<string>();
            foreach (string argument in args) parts.Add(Json(argument));
            File.AppendAllText(@"{RECORD}", "[" + string.Join(",", parts) + "]\n");
        }
        catch (Exception) { }
        var info = new ProcessStartInfo();
        info.FileName = @"{NODE}";
        info.Arguments = Quote(@"{SCRIPT}") + " " + string.Join(" ", Array.ConvertAll(args, a => Quote(a)));
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        Console.InputEncoding = new UTF8Encoding(false);
        var child = Process.Start(info);
        var output = new Thread(() => { try { Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput()); } catch (Exception) { } });
        var error = new Thread(() => { try { Pump(child.StandardError.BaseStream, Console.OpenStandardError()); } catch (Exception) { } });
        var input = new Thread(() => {
            try { Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); } catch (Exception) { }
            try { child.StandardInput.Close(); } catch (Exception) { }
        });
        output.IsBackground = true;
        error.IsBackground = true;
        input.IsBackground = true;
        output.Start();
        error.Start();
        input.Start();
        child.WaitForExit();
        output.Join(5000);
        error.Join(5000);
        return child.ExitCode;
    }
}
`;

const TREE_LAUNCHER = LAUNCHER
  .replace('    static string Json(string value)', String.raw`
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct IoCounters
    {
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct StartupInfoEx
    {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInfo process);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, uint flags, ref IntPtr size);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, UIntPtr key,
        IntPtr value, UIntPtr size, IntPtr previous, IntPtr returnedSize);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int kind);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetStdHandle(int kind, IntPtr handle);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);

    static int RunOwned(ProcessStartInfo info)
    {
        OwnTree();
        var startup = new StartupInfoEx();
        startup.Startup.Size = (uint)System.Runtime.InteropServices.Marshal.SizeOf(startup);
        startup.Startup.Flags = 0x100;
        startup.Startup.Input = GetStdHandle(-10);
        // STARTUPINFO alone does not restrict the inheritable handle set.
        if (!SetHandleInformation(startup.Startup.Input, 1, 1) ||
            !SetHandleInformation(GetStdHandle(-11), 1, 0) ||
            !SetHandleInformation(GetStdHandle(-12), 1, 0))
            throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
        using (var output = new System.IO.Pipes.AnonymousPipeServerStream(System.IO.Pipes.PipeDirection.In, HandleInheritability.Inheritable))
        using (var error = new System.IO.Pipes.AnonymousPipeServerStream(System.IO.Pipes.PipeDirection.In, HandleInheritability.Inheritable))
        {
            startup.Startup.Output = output.ClientSafePipeHandle.DangerousGetHandle();
            startup.Startup.Error = error.ClientSafePipeHandle.DangerousGetHandle();
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            if (size == IntPtr.Zero)
                throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
            startup.Attributes = System.Runtime.InteropServices.Marshal.AllocHGlobal(size);
            var handles = System.Runtime.InteropServices.Marshal.AllocHGlobal(3 * IntPtr.Size);
            ProcessInfo child;
            try
            {
                if (!InitializeProcThreadAttributeList(startup.Attributes, 1, 0, ref size))
                    throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
                try
                {
                    System.Runtime.InteropServices.Marshal.WriteIntPtr(handles, 0, startup.Startup.Input);
                    System.Runtime.InteropServices.Marshal.WriteIntPtr(handles, IntPtr.Size, startup.Startup.Output);
                    System.Runtime.InteropServices.Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, startup.Startup.Error);
                    if (!UpdateProcThreadAttribute(startup.Attributes, 0, new UIntPtr(0x20002), handles,
                        new UIntPtr((uint)(3 * IntPtr.Size)), IntPtr.Zero, IntPtr.Zero))
                        throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
                    if (!CreateProcess(info.FileName, new StringBuilder(Quote(info.FileName) + " " + info.Arguments),
                        IntPtr.Zero, IntPtr.Zero, true, 0x08080004, IntPtr.Zero, null, ref startup, out child))
                        throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
                }
                finally { DeleteProcThreadAttributeList(startup.Attributes); }
            }
            finally
            {
                System.Runtime.InteropServices.Marshal.FreeHGlobal(handles);
                System.Runtime.InteropServices.Marshal.FreeHGlobal(startup.Attributes);
            }
            output.DisposeLocalCopyOfClientHandle();
            error.DisposeLocalCopyOfClientHandle();
            // Only node may keep the read end; Console must not reopen a stale handle.
            if (!CloseHandle(startup.Startup.Input) || !SetStdHandle(-10, IntPtr.Zero))
                throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
            var outputPump = new Thread(() => { try { Pump(output, Console.OpenStandardOutput()); } catch (Exception) { } });
            var errorPump = new Thread(() => { try { Pump(error, Console.OpenStandardError()); } catch (Exception) { } });
            outputPump.IsBackground = true;
            errorPump.IsBackground = true;
            outputPump.Start();
            errorPump.Start();
            File.WriteAllText(Process.GetCurrentProcess().MainModule.FileName + "." + Process.GetCurrentProcess().Id + ".child.json",
                "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"nodePid\":" + child.Pid + "}");
            // Publish ownership before the script can reply and be collected.
            if (ResumeThread(child.Thread) == 0xffffffff)
                throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
            CloseHandle(child.Thread);
            WaitForSingleObject(child.Process, 0xffffffff);
            uint code;
            if (!GetExitCodeProcess(child.Process, out code))
                throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
            CloseHandle(child.Process);
            outputPump.Join(5000);
            errorPump.Join(5000);
            return unchecked((int)code);
        }
    }

    static void OwnTree()
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000;
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits,
            (uint)System.Runtime.InteropServices.Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
            throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
        // The handle is not inheritable. Its last owner is this executable, even
        // when TerminateProcess prevents managed cleanup from running.
    }

    static string Json(string value)`)
  .replace(/Console\.InputEncoding = new UTF8Encoding\(false\);[\s\S]*?return child\.ExitCode;/, 'return RunOwned(info);')
  .replace('@"{SCRIPT}"', 'Path.ChangeExtension(Process.GetCurrentProcess().MainModule.FileName, ".js")')
  .replace('@"{RECORD}"', 'Path.ChangeExtension(Process.GetCurrentProcess().MainModule.FileName, ".argv.jsonl")');

function verbatim(value) {
  return String(value).replace(/"/g, '""');
}

function compile(exe, source, csPath) {
  fs.writeFileSync(csPath, source);
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const failures = [];
  const csc = path.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (fs.existsSync(csc)) {
    try {
      execFileSync(csc, ['/nologo', '/target:exe', `/out:${exe}`, csPath], {
        encoding: 'utf8', timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (fs.existsSync(exe)) return 'csc';
    } catch (error) {
      failures.push(`csc: ${error.stderr || error.message}`);
    }
  } else {
    failures.push('csc: not present');
  }
  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$code = Get-Content -Raw -LiteralPath '${csPath}'`,
    `Add-Type -TypeDefinition $code -OutputType ConsoleApplication -OutputAssembly '${exe}' -Language CSharp`,
  ].join('\n');
  try {
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8', timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (fs.existsSync(exe)) return 'Add-Type';
    failures.push('Add-Type: assembly not produced');
  } catch (error) {
    failures.push(`Add-Type: ${error.stderr || error.message}`);
  }
  throw new Error(`Cannot compile the fake claude launcher:\n${failures.join('\n')}`);
}

function createFakeClaude(directory, { name = 'claude', source, ownedTree = false }) {
  const body = [
    ...(process.platform === 'win32' ? [] : ['#!/usr/bin/env node']),
    '\'use strict\';',
    'const fs = require(\'node:fs\');',
    'const path = require(\'node:path\');',
    `const here = ${JSON.stringify(directory)};`,
    `const name = ${JSON.stringify(name)};`,
    'function record(kind, value) {',
    '  fs.appendFileSync(path.join(here, `${name}.${kind}.jsonl`), `${JSON.stringify(value)}\\n`);',
    '}',
    'if (process.platform !== \'win32\') record(\'argv\', process.argv.slice(2));',
    'record(\'env\', { platform: process.platform, PATH: process.env.PATH || null });',
    source.trim(),
    '',
  ].join('\n');
  const script = path.join(directory, `${name}.js`);
  fs.writeFileSync(script, body);
  if (process.platform !== 'win32') {
    const command = path.join(directory, name);
    fs.renameSync(script, command);
    fs.chmodSync(command, 0o755);
    return { command, compiler: 'node-script' };
  }
  const recordPath = argvFile(directory, name);
  const exe = path.join(directory, `${name}.exe`);
  const sourceCs = (ownedTree ? TREE_LAUNCHER : LAUNCHER)
    .replace('{RECORD}', verbatim(recordPath))
    .replace('{NODE}', verbatim(process.execPath))
    .replace('{SCRIPT}', verbatim(script));
  const compiler = compile(exe, sourceCs, path.join(directory, `${name}.launcher.cs`));
  return { command: exe, compiler };
}

function createClosedStdinCommand(directory, pidFile) {
  const exe = path.join(directory, 'codex-closed-stdin.exe');
  const source = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

class ClosedStdinCommand
{
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ReadFile(IntPtr handle, byte[] buffer, uint count, out uint read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetStdHandle(int kind, IntPtr handle);

    static void Main()
    {
        File.WriteAllText(@"{PID_FILE}", Process.GetCurrentProcess().Id.ToString() + "\n");
        IntPtr input = GetStdHandle(-10);
        uint read;
        if (!ReadFile(input, new byte[8192], 8192, out read, IntPtr.Zero) || read == 0 ||
            !CloseHandle(input) || !SetStdHandle(-10, IntPtr.Zero))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        Console.WriteLine("{\"id\":1,\"result\":{}}");
        Console.Out.Flush();
        Thread.Sleep(Timeout.Infinite);
    }
}
`.replace('{PID_FILE}', verbatim(pidFile));
  compile(exe, source, path.join(directory, 'codex-closed-stdin.cs'));
  return exe;
}

function argvFile(directory, name = 'claude') {
  return path.join(directory, `${name}.argv.jsonl`);
}

function recordedArgv(directory, name = 'claude') {
  const file = argvFile(directory, name);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

module.exports = { createFakeClaude, createClosedStdinCommand, argvFile, recordedArgv };