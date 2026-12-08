const fs = require('node:fs');

const MAX_SOURCE_BYTES = 1024 * 1024;

function readWakeSource(file, name, failures) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) {
    const code = error.code || 'read_failed';
    failures.report(`file:${name}:read`, `lstat:${code}`, 'warn',
      `拍醒文件读取失败，留待下一拍：${name}（${code}）`);
    return null;
  }
  if (!stat.isFile()) return failures.unsupported(name, stat, '不是普通文件');
  if (stat.size > MAX_SOURCE_BYTES) return failures.unsupported(name, stat, '大于1MiB');

  let descriptor;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
    descriptor = fs.openSync(file, flags);
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile()) return failures.unsupported(name, opened, '不是普通文件');
    if (opened.size > MAX_SOURCE_BYTES) return failures.unsupported(name, opened, '大于1MiB');
    const bytes = Buffer.allocUnsafe(MAX_SOURCE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fs.readSync(descriptor, bytes, length, bytes.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_SOURCE_BYTES) return failures.unsupported(name, opened, '大于1MiB');
    failures.clear(`file:${name}:read`);
    failures.clear(`file:${name}:unsupported`);
    return bytes.subarray(0, length).toString('utf8');
  } catch (error) {
    const code = error.code || 'read_failed';
    failures.report(`file:${name}:read`, failures.signature(stat, code), 'warn',
      `拍醒文件读取失败，留待下一拍：${name}（${code}）`);
    return null;
  } finally {
    if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
  }
}

function removeWakeSource(file, name, failures) {
  try {
    fs.unlinkSync(file);
    failures.clear(`file:${name}:delete`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    const code = error.code || 'delete_failed';
    failures.report(`file:${name}:delete`, failures.fileSignature(file, code), 'warn', `拍醒源文件删除失败，下一拍重试：${name}（${code}）`);
    return false;
  }
}

module.exports = { readWakeSource, removeWakeSource };
