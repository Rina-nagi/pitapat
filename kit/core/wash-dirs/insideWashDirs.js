const fs = require('node:fs');
const path = require('node:path');

// Resolve without any string-folding: the raw path (already guaranteed free of
// `..` by the caller's gate) is walked up to the nearest existing ancestor,
// that ancestor is realpath'd (symlinks followed), and the untouched remainder
// is joined back. An unresolvable component (a dangling or looping symlink,
// or an unreadable directory) makes the landing point unconfirmable: null,
// i.e. ask the human.
function resolveFully(target, fsImpl) {
  let existing = target;
  const rest = [];
  for (;;) {
    try {
      const real = fsImpl.realpathSync(existing);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
      try {
        fsImpl.lstatSync(existing);
        return null;
      } catch (lstatError) {
        if (!['ENOENT', 'ENOTDIR'].includes(lstatError.code)) return null;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return existing;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

function contains(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// Is `candidate` inside this window's own handoff or compaction-block directory?
// Gates first, resolution second — because the WRITER is not always the kernel:
// the pi write/edit tools rewrite `~`/`@`/`file:` prefixes and string-fold `..`
// without following symlinks (dist/utils/paths.js), while bash mkdir walks the
// real components. No single judgement matches both, so anything the tools
// reinterpret — a leading `~`, `@`, or `file:`, or any `..` segment — goes to
// the human. What's left is resolved raw (never pre-folded by path.resolve /
// path.join): nearest existing ancestor realpath'd, remainder joined back — so
// /var and /private/var are the same place, and a symlink pointing out of the
// directory means out. Relative candidates resolve against the window's
// workDir; the concatenation stays unfolded on purpose.
// fsImpl is injectable for tests; the decision itself is one function, used by
// the Pi approval extension and the Claude and ACP runners — written nowhere else.
module.exports = function insideWashDirs(candidate, dirs, fsImpl = fs) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (!dirs || typeof dirs.handoff !== 'string' || typeof dirs.compact !== 'string') return false;
  if (candidate.startsWith('~') || candidate.startsWith('@') || candidate.startsWith('file:')) return false;
  if (candidate.split(/[/\\]/).includes('..')) return false;
  const absolute = path.isAbsolute(candidate)
    ? candidate
    : path.resolve(dirs.workDir) + path.sep + candidate;
  const resolved = resolveFully(absolute, fsImpl);
  if (resolved === null) return false;
  return [dirs.handoff, dirs.compact].some((directory) => {
    const realDirectory = resolveFully(directory, fsImpl);
    return realDirectory !== null && contains(realDirectory, resolved);
  });
};
