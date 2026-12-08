'use strict';

const inspector = require('node:inspector');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function post(session, method) {
  return new Promise((resolve, reject) => {
    try { session.post(method, error => error ? reject(new Error(`${method}: ${error.message}`)) : resolve()); }
    catch (error) { reject(new Error(`${method}: ${error.message}`)); }
  });
}

function pauseAndResume(session) {
  return new Promise((resolve, reject) => {
    session.once('Debugger.paused', event => {
      // 主线程停住时 worker 退出不会放行，任何处理帧的代码都排在 resume 回话之后。
      try {
        const at = Date.now();
        session.post('Debugger.resume', error => {
          try {
            if (error) throw new Error(`Debugger.resume: ${error.message}`);
            resolve({ at, frames: event.params.callFrames });
          } catch (failure) { reject(failure); }
        });
      } catch (error) { reject(new Error(`paused/resume: ${error.message}`)); }
    });
    try { session.post('Debugger.pause', error => { if (error) reject(new Error(`Debugger.pause: ${error.message}`)); }); }
    catch (error) { reject(new Error(`Debugger.pause: ${error.message}`)); }
  });
}

function frameText(frame, urls) {
  const url = frame.url || urls.get(frame.location.scriptId) || '(unknown)';
  const file = url.startsWith('file:') ? fileURLToPath(url) : url;
  const relative = path.isAbsolute(file) ? path.relative(path.resolve(__dirname, '../..'), file) : file;
  return `${frame.functionName || '(anonymous)'} ${relative.replaceAll(path.sep, '/')}:${frame.location.lineNumber + 1}`;
}

async function capture() {
  const session = new inspector.Session();
  const urls = new Map();
  const requestedAt = Date.now();
  let result;
  let failure;
  try {
    try { session.connectToMainThread(); }
    catch (error) { throw new Error(`connectToMainThread: ${error.message}`); }
    session.on('Debugger.scriptParsed', event => urls.set(event.params.scriptId, event.params.url));
    const enabled = post(session, 'Debugger.enable');
    [, result] = await Promise.all([enabled, pauseAndResume(session)]);
    await post(session, 'Debugger.disable');
  } catch (error) { failure = error; }
  finally {
    try { session.disconnect(); }
    catch (error) { failure = new Error(`${failure ? failure.message + '; ' : ''}disconnect: ${error.message}`); }
  }
  if (failure) throw failure;
  try { return { pauseMs: result.at - requestedAt, frames: result.frames.slice(0, 8).map(frame => frameText(frame, urls)) }; }
  catch (error) { throw new Error(`frames: ${error.message}`); }
}

module.exports = { capture };
