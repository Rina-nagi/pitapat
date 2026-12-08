// Windows 上按名字判的那几条：Node 在 Windows 上的 fs 调用会把路径换成 `\\?\` 开头的写法
// （11-12 在那台量过：`mkdir "safe."` 建出来就是一个真叫 `safe.` 的目录，`lstat "plain."`
// 回 ENOENT），所以尾点、尾空格、设备名都不会被系统顺手规范化，只能按名字先挡。
const fs = require('node:fs');
const path = require('node:path');

// 微软命名文档列的保留名，外加控制台的 CONIN$ / CONOUT$。带不带扩展名、大小写都算；
// COM10 这类不算（文档只到 COM9），上标 ¹²³ 算。
const DEVICE_NAMES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

function isDeviceName(value) {
  return DEVICE_NAMES.test(value);
}

function deviceNamePrefix(value) {
  return isDeviceName(value) ? `_${value}` : value;
}

function unsafeSegment(value, { windows = process.platform === 'win32' } = {}) {
  if (!windows) return false;
  return /[ .]$/.test(value) || value.includes(':') || isDeviceName(value);
}

// 8.3 短名（或别的别名）指到根里已经有的文件夹：两个名字是同一个文件索引。只差大小写的不算
// ——那是同一个名字，照今天认。只比根下第一层：要认的只是「建 / 绑一个文件夹」那一下。
//
// 回 `{ alias, unknown }`：`alias` 是那个已经存在的名字；`unknown` 是认不出时的原因。看不了的时候
// ⛔ 当成「不是别名」接着建 / 绑——那正好是别名漏过去的样子，所以要拿 unknown 让调用方拒。
// 只有「这个名字根本没有」（ENOENT）和「列完目录又没了」算没有。
function aliasOfExistingEntry(root, name) {
  const missing = { alias: null, unknown: null };
  let stat;
  try {
    // 文件号按 bigint 读：Windows 的 file ID 有 64 位、过 2^53 的话 Number 会丢精度，两个不同的
    // 文件夹可能算成同一个号（或者同一个算不出来），别名就漏过去了。
    stat = fs.lstatSync(path.join(root, name), { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return missing;
    return { alias: null, unknown: `cannot look up "${name}": ${error.code || error.message}` };
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return missing;
  if (!stat.ino) return { alias: null, unknown: `"${name}" has no file number` };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name === name || entry.name.toLowerCase() === name.toLowerCase()) continue;
    let other;
    try {
      other = fs.lstatSync(path.join(root, entry.name), { bigint: true });
    } catch (error) {
      // 列完目录那一下这个条目又没了：不是别名，接着看下一个
      if (error.code === 'ENOENT') continue;
      return { alias: null, unknown: `cannot look up "${entry.name}": ${error.code || error.message}` };
    }
    if (!other.ino) return { alias: null, unknown: `"${entry.name}" has no file number` };
    if (other.ino === stat.ino && other.dev === stat.dev) return { alias: entry.name, unknown: null };
  }
  return missing;
}

module.exports = { DEVICE_NAMES, isDeviceName, deviceNamePrefix, unsafeSegment, aliasOfExistingEntry };