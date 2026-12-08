// 测试里「照小机的命令行起一条命令」只在这里判。
// POSIX：照原样直接起（脚本自己带 shebang，原来的测试就是这么起的）。
// win32：小机在 Windows 上的命令行是 Git Bash（pi 在那里只认它），所以经 Git Bash 起。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFile } = require('node:child_process');

const WINDOWS = process.platform === 'win32';

function findBash() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return null;
}

const bash = WINDOWS ? findBash() : null;
const skip = WINDOWS && !bash
  ? 'Git Bash 不在（小机在 Windows 上的命令行就是 Git Bash），这条在 Windows 上验不了'
  : false;

// 没有 Git Bash 就停在起命令这一层：只导出理由、却把 null 交给 spawn 的话，被测的东西会在
// 一个不存在的 shell 上起，跳过理由永远不会被用到。
function windowsBash() {
  if (!bash) throw new Error(skip);
  return bash;
}

// 交给 Git Bash 的 PATH 用它的写法：C:\a\b → /c/a/b。
function toShellPath(value) {
  if (!WINDOWS) return value;
  return String(value).replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replace(/\\/g, '/');
}

function hostPathEntries() {
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean);
}

function shellPath(...entries) {
  return entries.filter(Boolean).map(toShellPath).join(':');
}

function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function commandLine(command, args) {
  // 交给 Git Bash 的那一行用它的路径写法：Windows 写法（D:\a\b）进 bash 会被当成带反斜杠的名字。
  return [WINDOWS ? toShellPath(command) : command, ...args].map(quote).join(' ');
}

function shellEnv(env) {
  if (!env || typeof env.PATH !== 'string') return env;
  return { ...env, PATH: env.PATH.split(path.delimiter).map(toShellPath).join(':') };
}

// 一整行交给 Git Bash 时落成脚本文件再跑：Windows 上 `bash -c <一行>` 长过八千来个字符就被截断
// （recall 那条带一百个路径的命令就撞上了），文件没有这个长度墙，stdin 也留给被测的东西。
let scripts = 0;

function scriptFile(line) {
  const file = path.join(os.tmpdir(), `agent-shell-${process.pid}-${scripts++}.sh`);
  fs.writeFileSync(file, `${line}\n`);
  return file;
}

function removeScript(file) {
  try { fs.unlinkSync(file); } catch { /* 已经被清理过 */ }
}

// Windows 上经 Git Bash 起的东西，文本模式的 stdout/stderr 是 \r\n：断言比的是那几行字，
// 不是 Python 的换行翻译，所以这里统一收成 \n（POSIX 原样返回）。
function stripCrlf(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value;
}

function normalized(result) {
  if (!WINDOWS || !result) return result;
  return { ...result, stdout: stripCrlf(result.stdout), stderr: stripCrlf(result.stderr) };
}

// file + args 起一条命令（照小机敲的那一行）。
function spawnSyncInShell(command, args, options = {}) {
  if (!WINDOWS) return spawnSync(command, args, options);
  const shell = windowsBash();
  const file = scriptFile(commandLine(command, args));
  try {
    return normalized(spawnSync(shell, [toShellPath(file)], { ...options, env: shellEnv(options.env) }));
  } finally {
    removeScript(file);
  }
}

function execFileInShell(command, args, options, callback) {
  if (!WINDOWS) return execFile(command, args, options, callback);
  const shell = windowsBash();
  const file = scriptFile(commandLine(command, args));
  return execFile(shell, [toShellPath(file)], { ...options, env: shellEnv(options.env) },
    (error, stdout, stderr) => {
      removeScript(file);
      callback(error, stripCrlf(stdout), stripCrlf(stderr));
    });
}

// 已经写好的一整行命令（recall 的 runCommand 拿的是小机照抄的命令）。
function shellSync(text, options = {}) {
  if (!WINDOWS) return spawnSync('/bin/sh', ['-c', text], options);
  const shell = windowsBash();
  const file = scriptFile(text);
  try {
    return normalized(spawnSync(shell, [toShellPath(file)], { ...options, env: shellEnv(options.env) }));
  } finally {
    removeScript(file);
  }
}

module.exports = {
  bash, skip, toShellPath, shellPath, hostPathEntries, quote, spawnSyncInShell, execFileInShell, shellSync,
};