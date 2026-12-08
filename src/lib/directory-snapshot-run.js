const path = require('node:path');
const childProcess = require('node:child_process');

const LIST_LIMIT = 200;
const DIRECTORY_SNAPSHOT = path.join(__dirname, 'directory-snapshot.js');

function nodeRuntime() {
  if (!process.versions.electron) return { executable: process.execPath, env: {} };
  let executable = process.execPath;
  if (process.platform === 'darwin') {
    // Utility processes expose the non-launchable Helper here, not the App executable.
    const frameworks = `${path.sep}Contents${path.sep}Frameworks${path.sep}`;
    const bundleEnd = executable.indexOf(frameworks);
    if (bundleEnd !== -1) {
      const bundle = executable.slice(0, bundleEnd);
      executable = path.join(bundle, 'Contents', 'MacOS', path.basename(bundle, '.app'));
    }
  }
  return { executable, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

// The child reports a listing it could not do as { failure: { step, code } } on
// stdout — the step it stopped at and the errno name, nothing else. Only the code
// travels on: the same sanitizeFsError translates it, and the child never gets a
// say in the status code (a statusCode here would be passed through untouched).
function listingFailure(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const code = parsed && parsed.failure && parsed.failure.code;
  return typeof code === 'string' && code ? code : null;
}

function directorySnapshot(directory, root, protectedRoot, requested, viewable) {
  const runtime = nodeRuntime();
  const result = childProcess.spawnSync(
    runtime.executable,
    [DIRECTORY_SNAPSHOT, root, protectedRoot || '', String(LIST_LIMIT), requested, viewable ? '1' : ''],
    { cwd: directory, encoding: 'utf8', env: runtime.env, maxBuffer: 8 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // Only the child's own failure exit — status 1, no signal — carries a report
    // worth reading. Killed by a signal (status null), any other status, or past
    // maxBuffer keeps the raw text, which sanitizeFsError refuses to read a code
    // off — a signal must not turn into a 403 or a 404.
    const code = result.status === 1 && result.signal == null ? listingFailure(result.stdout) : null;
    if (!code) {
      throw new Error(`could not list directory: ${result.stderr.trim() || `exit ${result.status}`}`);
    }
    const error = new Error('could not list directory');
    error.code = code;
    throw error;
  }
  return JSON.parse(result.stdout);
}

module.exports = { directorySnapshot, LIST_LIMIT };