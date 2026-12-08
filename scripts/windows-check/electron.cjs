const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow } = require('electron');

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Windows only');
const mode = process.env.CHECK_ELECTRON_MODE;
const directory = process.env.CHECK_RESULT_DIR;
const home = process.env.CHECK_HOME;
app.setPath('home', home);
app.setPath('userData', path.join(home, 'electron-data'));
app.commandLine.appendSwitch('disable-gpu');
const result = { ok: false, mode, stage: 'electron-ready', electron: process.versions.electron, node: process.versions.node };
let terminal;
let window;
let timer;
let finished = false;
function writeResult() {
  fs.writeFileSync(path.join(directory, `terminal-${mode}.json`), JSON.stringify(result, null, 2));
}
function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (error) result.error = error.stack || String(error);
  result.ok = !error;
  writeResult();
  console.log(JSON.stringify(result, null, 2));
  app.exit(error ? 1 : 0);
}
process.on('uncaughtException', finish);
process.on('unhandledRejection', finish);
app.whenReady().then(() => {
  result.home = app.getPath('home');
  result.userData = app.getPath('userData');
  if (mode === 'window') {
    result.stage = 'electron-window';
    window = new BrowserWindow({ width: 480, height: 320, show: true });
    window.loadURL('data:text/html,<title>Windows check</title>');
  }
  result.stage = 'native-load';
  const pty = require(path.resolve(__dirname, '../../desktop/node_modules/node-pty'));
  result.ptyVersion = require('../../desktop/node_modules/node-pty/package.json').version;
  result.powershellMode = 'NoProfile NonInteractive';
  result.stage = 'powershell-start';
  terminal = pty.spawn(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive'], {
    name: 'xterm-256color', cols: 100, rows: 30, cwd: home, env: process.env, useConpty: true,
  });
  result.ptyPid = terminal.pid;
  result.stage = 'pty-readback';
  const nonce = crypto.randomUUID();
  const marker = `mou596-${nonce}`;
  const command = `[Console]::WriteLine(('mou596-' + '${nonce}'))`;
  result.marker = marker;
  result.command = command;
  result.markerRead = false;
  writeResult();
  let output = '';
  terminal.onData(data => {
    fs.appendFileSync(path.join(directory, `terminal-${mode}.output.log`), data);
    output += data;
    const plain = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    if (!result.commandSent && /PS [^\r\n]*> /.test(plain)) {
      result.win32InputMode = output.includes('\x1b[?9001h');
      result.commandSent = true;
      result.commandSentAt = new Date().toISOString();
      terminal.write(`${command}\r`);
    }
    if (result.commandSent && !result.markerRead && plain.includes(marker)) {
      result.markerRead = true;
      result.markerReadAt = new Date().toISOString();
      writeResult();
      terminal.write('exit\r');
    }
  });
  terminal.onExit(({ exitCode }) => {
    result.ptyClosed = true;
    result.ptyExitCode = exitCode;
    result.exitedAt = new Date().toISOString();
    finish(result.markerRead && exitCode === 0 ? null : new Error('PowerShell exited without the unique marker read back'));
  });
  timer = setTimeout(() => {
    result.deadlineExceededAt = new Date().toISOString();
    finish(new Error(result.commandSent ? 'Marker was not read back within the 30s deadline' : 'PowerShell prompt was not read within the 30s deadline'));
  }, 30000);
}).catch(finish);
