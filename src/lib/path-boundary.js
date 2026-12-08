const fs = require('node:fs');
const path = require('node:path');

class PathBoundaryError extends Error {
  constructor(message, code, statusCode) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function identityOf(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function sameIdentity(left, right) {
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function relativeSegments(requestedPath) {
  if (typeof requestedPath !== 'string') {
    throw new PathBoundaryError('path must be a string', 'invalid_path', 400);
  }
  if (requestedPath.includes('\0')) {
    throw new PathBoundaryError('path cannot contain a null byte', 'invalid_path', 400);
  }
  if (path.posix.isAbsolute(requestedPath) || path.win32.isAbsolute(requestedPath)) {
    throw new PathBoundaryError('absolute paths are outside the selected location', 'outside_root', 403);
  }
  const segments = requestedPath.replaceAll('\\', '/').split('/').filter(segment => segment && segment !== '.');
  if (segments.includes('..')) {
    throw new PathBoundaryError('path traversal is outside the selected location', 'outside_root', 403);
  }
  return segments;
}

function resolveInsideRoot(root, requestedPath = '') {
  const requestedRoot = path.resolve(root);
  let resolvedRoot;
  try {
    resolvedRoot = fs.realpathSync(requestedRoot);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new PathBoundaryError('selected location is unavailable', 'location_unavailable', 404);
    }
    throw error;
  }
  const rootStat = fs.statSync(resolvedRoot, { bigint: true });
  if (!rootStat.isDirectory()) {
    throw new PathBoundaryError('selected location is not a directory', 'location_unavailable', 404);
  }

  const segments = relativeSegments(requestedPath);
  const candidate = path.join(resolvedRoot, ...segments);
  let resolved;
  try {
    resolved = fs.realpathSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new PathBoundaryError('path does not exist in the selected location', 'path_not_found', 404);
    }
    throw error;
  }
  if (!isInside(resolvedRoot, resolved)) {
    throw new PathBoundaryError('path resolves outside the selected location', 'outside_root', 403);
  }
  return {
    requestedRoot,
    root: resolvedRoot,
    rootIdentity: identityOf(rootStat),
    target: resolved,
    relative: path.relative(resolvedRoot, resolved),
    requested: segments.join('/'),
  };
}

function revalidateOpenedPath(boundary, openedStat) {
  const refreshed = resolveInsideRoot(boundary.requestedRoot, boundary.requested);
  if (!sameIdentity(boundary.rootIdentity, refreshed.rootIdentity)) {
    throw new PathBoundaryError(
      'selected location changed while the path was being opened',
      'path_changed',
      409,
    );
  }
  const targetStat = fs.statSync(refreshed.target, { bigint: true });
  if (!sameIdentity(openedStat, targetStat)) {
    throw new PathBoundaryError('path changed while it was being opened', 'path_changed', 409);
  }
  return refreshed;
}

module.exports = { PathBoundaryError, isInside, resolveInsideRoot, revalidateOpenedPath };
