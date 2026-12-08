'use strict';

const fs = require('node:fs');
const sessions = require('./runners/retract-sessions');
const { capabilitiesFor } = require('./runner-capabilities');

function capture(runtime) {
  const cfg = runtime.cfg;
  if (cfg.transport !== 'local' || cfg.bridged || !capabilitiesFor(cfg.runner).retract) return null;
  const reader = sessions[cfg.runner || 'claude'];
  const sessionId = runtime.sessionId;
  const pipeline = runtime._activeTurn?.()?.roundBoundary;
  if (pipeline) {
    if (pipeline.unavailable) return null;
    return { runner: cfg.runner || 'claude', boundary: pipeline, sessionId };
  }
  const sessionFile = runtime.currentSessionFile();
  if (!sessionFile) {
    if (runtime.currentSessionHasContent() || (cfg.runner === 'pi' && !sessionId)) {
      throw Object.assign(new Error('无法记录当前会话的撤回切点'), { code: 'session_missing' });
    }
    const boundary = cfg.runner === 'pi' ? { sessionId, entryId: null } : { uuid: null };
    return { runner: cfg.runner || 'claude', boundary, sessionId: sessionId || null };
  }
  try {
    return { runner: cfg.runner || 'claude', boundary: reader.capture(fs.readFileSync(sessionFile)), sessionId };
  } catch (error) {
    if (error.code === 'ENOENT' && !runtime.currentSessionHasContent()) {
      const boundary = cfg.runner === 'pi' ? { sessionId, entryId: null } : { uuid: null };
      return { runner: cfg.runner || 'claude', boundary, sessionId: sessionId || null };
    }
    const code = error.code === 'ENOENT' ? 'session_missing'
      : ['EACCES', 'EPERM'].includes(error.code) ? 'session_denied' : 'session_unrecognized';
    throw Object.assign(new Error('无法记录当前会话的撤回切点'), { code });
  }
}

module.exports = { capture };
