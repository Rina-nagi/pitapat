const fs = require('node:fs');
const path = require('node:path');

module.exports = function once(sessionId, stateDirectory) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('Wake state requires a non-empty session id');
  }
  if (typeof stateDirectory !== 'string' || stateDirectory.length === 0) {
    throw new Error('Wake state requires a state directory');
  }

  const marker = path.join(stateDirectory, `${Buffer.from(sessionId).toString('base64url')}.done`);
  let injected = false;
  try {
    injected = fs.statSync(marker).isFile();
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to read wake state for session "${sessionId}": ${reason}`);
    }
  }

  return {
    injected,
    mark() {
      try {
        fs.mkdirSync(stateDirectory, { recursive: true });
        fs.writeFileSync(marker, 'injected\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error && error.code === 'EEXIST') return;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Unable to record wake state for session "${sessionId}": ${reason}`);
      }
    },
  };
};
