const fs = require('node:fs');
const path = require('node:path');

// The file page opens .mousecrew read-only, limited to the VIEWABLE
// directories (the session-wash handoff/ and compact/, and hooks-backup/
// where a Hook move keeps the original settings files); everything else
// inside stays locked.
// The request-shape gate, the listing filter and the complete protected-path
// decision all come from this one judgement; the names exist nowhere else.
//
// ONE thing decides release: the real path on disk — the .native (catalog)
// realpath of the target relative to the .native realpath of the location
// root. Released: the target is '.mousecrew' itself verbatim (listable only)
// or sits under '.mousecrew/<a VIEWABLE name>' verbatim with no further
// .mousecrew segment (name-folded) deeper. A symlink into the
// viewable trees is released — the real target was already viewable —
// whatever the link is called. The request spelling never releases anything:
// a request segment carrying the .mousecrew name whose real target is not
// released is refused, as is a real path segment carrying that name or a
// target inside the protected root.
//
// '.mousecrew' is a NAME rule (case- and fold-insensitive); the VIEWABLE
// names are exact disk names — on a case-sensitive volume a real 'HANDOFF'
// is a different object and is not released.
const VIEWABLE = new Set(['handoff', 'compact', 'hooks-backup']);

// Name rules compare folded names: NFKC folds ſ→s (and ligatures) before
// lowercasing, so a file literally named 'credentialſ.json' or a directory
// named '.mouſecrew' still matches the rule on any volume. is-protected-
// file-path shares this one fold. The VIEWABLE names never fold — they are
// exact disk names.
function foldEntryName(name) {
  return name.normalize('NFKC').toLowerCase();
}

function isMousecrewName(name) {
  return foldEntryName(name) === '.mousecrew';
}

function mousecrewFileView() {
  return {
    // Real-path coordinates the judgement and credential-name checks share:
    // .native realpaths (catalog names — APFS folds case and ſ, realpathSync
    // does not) and the relative path between them.
    real(root, target) {
      const realRoot = fs.realpathSync.native(root);
      const realTarget = fs.realpathSync.native(target);
      const relative = path.relative(realRoot, realTarget);
      return {
        root: realRoot,
        target: realTarget,
        relative,
        segments: relative.split(path.sep).filter(Boolean),
      };
    },
    // The protected root of a location root, or null when absent — always
    // the .native (catalog) spelling so a folded or mis-cased .mousecrew on
    // disk is still recognized.
    protectedRoot(root) {
      try {
        return fs.realpathSync.native(path.join(root, '.mousecrew'));
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      }
    },
    // The request-shape gate (runs before the target exists, so it also
    // covers paths that would 404): only '.mousecrew' itself or
    // '.mousecrew/<viewable>/…' spelled at the root may proceed; any other
    // request carrying a .mousecrew segment is refused by spelling alone.
    request(segments) {
      return isMousecrewName(segments[0] || '')
        && (segments.length === 1 || VIEWABLE.has(foldEntryName(segments[1] || '')))
        && !segments.slice(1).some(isMousecrewName);
    },
    // One entry name inside a listing of the protected root itself: only the
    // viewable directories survive the filter. Exact match — a stored
    // 'HANDOFF' is not the viewable directory.
    entry(name) {
      return VIEWABLE.has(name);
    },
    // The complete protected-path decision — the one judgement resolve and
    // directory listings share. Inputs: requestSegs the raw request segments,
    // realSegs the .native target relative to the .native location root,
    // target the .native target, protectedRoot the .native location's
    // .mousecrew (null when absent), viewable only on workspace roots.
    // Returns 'open' when the path is untouched or released, 'list-only'
    // when it is the protected root itself (a directory), 'refused'
    // otherwise. Release is the real path's alone — but a request that
    // reached it by spelling .mousecrew outside the released shape (e.g. a
    // second .mousecrew deeper in the path) is still refused, matching the
    // pre-resolution gate.
    decide({ protectedRoot, requestSegs, realSegs, target, viewable, isDirectory }) {
      const requestNamed = requestSegs.some(isMousecrewName);
      const released = viewable
        && realSegs[0] === '.mousecrew'
        && (realSegs.length === 1 || VIEWABLE.has(realSegs[1]))
        && !realSegs.slice(1).some(isMousecrewName);
      if (released && (!requestNamed || this.request(requestSegs))) {
        if (realSegs.length === 1) return isDirectory ? 'list-only' : 'refused';
        return 'open';
      }
      const touches = requestNamed
        || realSegs.some(isMousecrewName)
        || (protectedRoot !== null && (target === protectedRoot
            || target.startsWith(protectedRoot + path.sep)));
      return touches ? 'refused' : 'open';
    },
  };
}

mousecrewFileView.foldEntryName = foldEntryName;
module.exports = mousecrewFileView;
