const path = require('node:path');

// 打进 asar 时 __dirname、require.resolve 给的是包里那条路：Electron 的 fs 把这个条目报成打包时那份的权限
// （0644），而要执行的是 app.asar.unpacked 里那个真文件。判「执行位够不够」、起进程都要对着真文件。
function unpackedPath(file) {
  const parts = file.split(path.sep);
  const packed = parts.indexOf('app.asar');
  if (packed < 0) return file;
  return [...parts.slice(0, packed), 'app.asar.unpacked', ...parts.slice(packed + 1)].join(path.sep);
}

module.exports = unpackedPath;
