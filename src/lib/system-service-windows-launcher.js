// system-service-windows-launcher.js — the VBS launcher the scheduled task
// runs, and what it leaves behind about the restarts it did.
//
// The task scheduler's own restart-on-failure only covers a task that could not
// be started; a backend process that exits is never started again (measured on
// the Windows box 2026-11-16 — a backend killed outright stayed down for five
// minutes, and a task whose action exits 1 was left alone by RestartOnFailure).
// So the launcher is the supervisor, and this file is one place: what the loop
// looks like, the numbers it uses, and the state file `status` reads back.
//
const fs = require('node:fs');
const path = require('node:path');
const { serviceDirectory, vbsText } = require('./system-service-windows-task');

const LAUNCHER_STATE_NAME = 'launcher-state.json';

// What "the backend keeps dying" means to the loop: an exit sooner than a
// minute counts as quick, five in a row stop it (systemd's default burst is the
// same five), and a start that follows a failure waits five seconds.
const QUICK_EXIT_SECONDS = 60;
const GIVE_UP_AFTER_QUICK_FAILURES = 5;
const RESTART_DELAY_MS = 5000;

function launcherStatePath(ctx) {
  return path.join(serviceDirectory(ctx), LAUNCHER_STATE_NAME);
}

// What the launcher loop recorded: how many times it started the backend again
// after it died, the exit code it last saw, and how many quick failures it is
// on. The launcher is the only writer — the task scheduler does not count
// restarts of a process that exited on its own.
function readLauncherState(ctx) {
  let text;
  try {
    text = fs.readFileSync(launcherStatePath(ctx), 'utf8');
  } catch {
    return null;
  }
  const restarts = numberField(text, 'restarts');
  if (restarts === null) return null;
  return { restarts, lastExit: numberField(text, 'lastExit'), quick: numberField(text, 'quick') };
}

function numberField(text, name) {
  const match = new RegExp(`"${name}"\\s*:\\s*(-?\\d+)`).exec(text);
  return match ? Number.parseInt(match[1], 10) : null;
}

// The person the task belongs to, in the form this box's task scheduler reads
// back (measured: COMPUTERNAME\USERNAME resolves; a bare user name does not).
// The box answers with the account name alone when the account is local: a
// task whose XML includes the computer prefix reads back as the username alone
// (measured 2026-11-16 on the Windows box). Compare accounts, not strings —

// Two things VBScript does not have the way it looks: no single-quoted strings
// (a ' starts a comment), and `stop` is a keyword, so a counter cannot be called
// that — measured on the box, where a launcher that died on `stop = at` left the
// task "Running" with nothing started and no state file written.
function renderLauncher({ nodePath, binPath, dataDir, home, statePath }) {
  const command = `${vbsText(nodePath, 'node 路径')} ${vbsText(binPath, '脚本路径')} run --data-dir ${vbsText(dataDir, '数据目录')}`;
  // Window style 0 keeps the console window off the desktop; waiting (True)
  // keeps the task instance alive for as long as the backend runs. The exit
  // code is handed back on purpose: wscript exits 0 on its own, and a task
  // that always "succeeded" is never picked back up by RestartOnFailure.
  // VBScript takes the return value of a call only in parenthesised form —
  // `code = shell.Run "x", 0, True` is a syntax error the host never runs.
  //
  // The task starts under the person's own account, so the backend would read
  // their real home and seed factory seats there. Pass down the home install
  // was given instead (USERPROFILE is what node's os.homedir() reads on
  // Windows; HOME is what everything else reads), the same way the macOS plist
  // does — a live check then stays inside its temporary home.
  //
  // The loop is the supervisor: a scheduled task's RestartOnFailure covers a
  // task that could not be started, not a process that exited on its own
  // (measured on the Windows box 2026-11-16 — a backend killed outright was
  // never started again, and a task whose action exits 1 was left alone). Exit
  // code 0 is a clean stop and the loop ends; anything else is a crash or a
  // kill and one more start comes five seconds later. Five quick failures in a
  // row stop the loop, and the count is left in the state file for `status`.
  return `' mousecrew-server — written by \`mousecrew-server service install\`; reinstall to refresh.
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set env = shell.Environment("PROCESS")
env("HOME") = ${vbsText(home, 'HOME')}
env("USERPROFILE") = ${vbsText(home, 'HOME')}
statePath = ${vbsText(statePath, '状态文件')}
restarts = ReadNumber(statePath, "restarts")
quick = 0
code = 0
Do
  If code <> 0 Then
    restarts = restarts + 1
    WriteState statePath, restarts, code, quick
  End If
  started = Now
  code = shell.Run(${vbsText(command, '启动命令')}, 0, True)
  If code = 0 Then Exit Do
  If DateDiff("s", started, Now) < ${QUICK_EXIT_SECONDS} Then
    quick = quick + 1
  Else
    quick = 0
  End If
  WriteState statePath, restarts, code, quick
  If quick >= ${GIVE_UP_AFTER_QUICK_FAILURES} Then Exit Do
  WScript.Sleep ${RESTART_DELAY_MS}
Loop
WScript.Quit code

Function ReadNumber(path, name)
  ReadNumber = 0
  On Error Resume Next
  If Not fso.FileExists(path) Then Exit Function
  text = fso.OpenTextFile(path, 1).ReadAll()
  key = """" & name & """:"
  at = InStr(text, key)
  If at = 0 Then Exit Function
  at = at + Len(key)
  stopAt = at
  Do While stopAt <= Len(text)
    ch = Mid(text, stopAt, 1)
    If ch = "," Or ch = "}" Then Exit Do
    stopAt = stopAt + 1
  Loop
  ReadNumber = CLng(Trim(Mid(text, at, stopAt - at)))
End Function

Sub WriteState(path, restarts, lastExit, quick)
  On Error Resume Next
  Set file = fso.CreateTextFile(path, True)
  file.Write "{" & """" & "restarts" & """" & ":" & restarts & "," & """" & "lastExit" & """" & ":" & lastExit & "," & """" & "quick" & """" & ":" & quick & "}"
  file.Close
End Sub
`;
}

// The data directory this installed task actually runs with, read back from

module.exports = {
  GIVE_UP_AFTER_QUICK_FAILURES,
  RESTART_DELAY_MS,
  launcherStatePath,
  readLauncherState,
  renderLauncher,
};
