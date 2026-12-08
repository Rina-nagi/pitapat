const fs = require('node:fs');
const path = require('node:path');
const isProtectedFilePath = require('./is-protected-file-path');
const { isInside } = require('./path-boundary');
const mousecrewFileView = require('../../kit/core/wash-dirs/mousecrewFileView');

// One judgement for resolve() and this listing (kit mousecrewFileView):
// release is decided by the .native real target relative to the .native
// location root — request spellings only touch, they never release.
const root = process.argv[2];
const protectedRoot = process.argv[3] || null;
const limit = Number(process.argv[4]);
const requested = (process.argv[5] || '').split('/').filter(Boolean);
// '1' only on workspace roots: the viewable exemption does not apply under
// projects/disk/home or any nested .mousecrew.
const viewableLocation = process.argv[6] === '1';
const MOUSECREW_VIEW = mousecrewFileView();
// 逐项之前这几下失败时，只把「停在哪一步、什么码」写一行到 stdout 让父进程认；
// 父进程拿这个码过 sanitizeFsError 翻状态码，其余的一律不带（⛔ 报错原文、路径、状态码）。
// writeSync 而不是 process.stdout.write：紧跟着就 exit，管道上的异步写会被截掉。
function failListing(step, action) {
  try {
    return action();
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : null;
    fs.writeSync(1, JSON.stringify({ failure: { step, code } }));
    process.exit(1);
  }
}

const realRoot = failListing('root', () => fs.realpathSync.native(root));

function entryFor(dirent) {
  const linkStat = fs.lstatSync(dirent.name);
  let resolved;
  try {
    // .native: the catalog name — folded spellings and mis-cased disk names
    // converge on the objects resolve() judges.
    resolved = fs.realpathSync.native(dirent.name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {
      name: dirent.name,
      kind: 'file',
      size: linkStat.size,
      modifiedAt: linkStat.mtime.toISOString(),
      restricted: true,
      symbolicLink: true,
    };
  }
  // A symlink whose JS realpath leaves the spelled root is what resolve()
  // refuses (a link target or workDir casing the disk does not use) — the
  // entry shows the same verdict. The question must ask the same path
  // resolve() does — spelled location root + request segments + the entry
  // name — never dirent.name alone: the child's cwd carries the disk's
  // spelling, so a mis-cased workDir config or a target whose literal ..
  // crosses another link would disagree with read(). ENOENT is the same
  // miss resolve() answers path_not_found for (a literal path that does
  // not exist), so the entry locks like the .native miss above; other
  // errors follow that catch. Plain entries never leave the root this
  // way, and .mousecrew itself carries its name in the JS spelling, so
  // the JS check runs on links only.
  let jsOutside = false;
  if (linkStat.isSymbolicLink()) {
    try {
      jsOutside = !isInside(root, fs.realpathSync(path.join(root, ...requested, dirent.name)));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      jsOutside = true;
    }
  }
  if (!isInside(realRoot, resolved) || jsOutside) {
    return {
      name: dirent.name,
      kind: 'file',
      size: linkStat.size,
      modifiedAt: linkStat.mtime.toISOString(),
      restricted: true,
      symbolicLink: true,
    };
  }
  const stat = fs.statSync(dirent.name);
  const realRelative = path.relative(realRoot, resolved);
  const credential = isProtectedFilePath(dirent.name) || isProtectedFilePath.real(realRelative);
  // The one judgement resolve() makes, applied to this entry: the listing's
  // raw request path plus its own name touches; its .native real path
  // decides.
  const verdict = MOUSECREW_VIEW.decide({
    protectedRoot,
    requestSegs: [...requested, dirent.name],
    realSegs: realRelative.split(path.sep).filter(Boolean),
    target: resolved,
    viewable: viewableLocation,
    isDirectory: stat.isDirectory(),
  });
  // 'list-only' is the protected root itself: clickable, its listing is
  // filtered to the viewable names — only a refused path is locked.
  const restricted = verdict === 'refused' || credential;
  return {
    name: dirent.name,
    kind: stat.isDirectory() ? 'directory' : 'file',
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    restricted,
    symbolicLink: linkStat.isSymbolicLink(),
  };
}

const directoryStat = failListing('cwd-stat', () => fs.statSync('.', { bigint: true }));
let entries = failListing('cwd-readdir', () => fs.readdirSync('.', { withFileTypes: true }));
// Listing the protected root itself shows only its viewable directories —
// entry names compare exactly, a stored 'HANDOFF' does not exempt.
let listingProtectedRoot = false;
if (protectedRoot !== null && viewableLocation) {
  try { listingProtectedRoot = fs.realpathSync.native('.') === protectedRoot; } catch { /* unreachable below */ }
}
if (listingProtectedRoot) entries = entries.filter(dirent => MOUSECREW_VIEW.entry(dirent.name));
entries = entries.map(entryFor);
entries.sort((left, right) => {
  if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
});
process.stdout.write(JSON.stringify({
  identity: { dev: String(directoryStat.dev), ino: String(directoryStat.ino) },
  entries: entries.slice(0, limit),
  total: entries.length,
}));
