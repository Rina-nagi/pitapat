const fs = require('node:fs');
const path = require('node:path');

function findGitBash() {
  const candidates = [];
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[key]) candidates.push(path.join(process.env[key], 'Git', 'bin', 'bash.exe'));
  }
  const pathKey = Object.keys(process.env).sort().find(key => key.toUpperCase() === 'PATH');
  for (const directory of (process.env[pathKey] || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(directory.replace(/^"(.*)"$/, '$1'), 'bash.exe'));
  }
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.F_OK);
      return candidate;
    } catch {}
  }
  throw new Error('没找到 Git Bash。请安装 Git for Windows：https://git-scm.com/download/win，或将 bash.exe 所在目录加入 PATH。');
}

module.exports = findGitBash;
