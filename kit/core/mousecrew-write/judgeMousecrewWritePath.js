const fs = require('node:fs');
const path = require('node:path');

function samePath(left, right) {
  const first = path.resolve(left);
  const second = path.resolve(right);
  return process.platform === 'win32'
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

// Can this workspace hold the app's own directory under that name? The workspace's
// .mousecrew/ — and every level below it that a caller is about to write — has to be a
// real directory, not a link, and it has to read back where it sits. A user's repository
// can carry a .mousecrew that points somewhere else; writing through it would drop a
// `*` .gitignore, an avatar or a session record into a directory that is not ours.
//
// The caller re-judges before every write: the link can be replaced while the app runs.
// Nothing here is remembered, cached or logged; refusals are described, never printed.
function judgeMousecrewWritePath(workDir, { levels = [], fs: fsImpl = fs } = {}) {
  const chain = ['.mousecrew', ...levels];
  const at = (index) => chain.slice(0, index + 1).join(path.posix.sep);
  let parent;
  try {
    parent = fsImpl.realpathSync(workDir);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true };
    return { ok: false, why: 'unreadable', at: '.mousecrew', detail: error.code };
  }
  for (let index = 0; index < chain.length; index += 1) {
    const target = path.join(parent, chain[index]);
    let stat;
    try {
      stat = fsImpl.lstatSync(target);
    } catch (error) {
      if (error.code === 'ENOENT') return { ok: true };
      return { ok: false, why: 'unreadable', at: at(index), detail: error.code };
    }
    if (stat.isSymbolicLink()) return { ok: false, why: 'symlink', at: at(index) };
    if (!stat.isDirectory()) return { ok: false, why: 'not-directory', at: at(index) };
    let resolved;
    try {
      resolved = fsImpl.realpathSync(target);
    } catch (error) {
      return { ok: false, why: 'unreadable', at: at(index), detail: error.code };
    }
    if (!samePath(resolved, target)) return { ok: false, why: 'elsewhere', at: at(index) };
    parent = target;
  }
  return { ok: true };
}

module.exports = judgeMousecrewWritePath;
