'use strict';

// remote-wait.js — wait (briefly) for a remote window to come back rather than
// failing the moment it blips. The manager binds this onto its remotes map.

function waitForRemote(emitter, remotes, id, timeoutMs) {
  return new Promise((resolve) => {
    const r = remotes.get(id);
    if (r && r.online) return resolve(true);
    const timer = setTimeout(() => { emitter.off('remote:online', onUp); resolve(false); }, timeoutMs);
    if (timer.unref) timer.unref();
    const onUp = ({ agent }) => {
      if (agent !== id) return;
      clearTimeout(timer);
      emitter.off('remote:online', onUp);
      resolve(true);
    };
    emitter.on('remote:online', onUp);
  });
}

module.exports = { waitForRemote };
