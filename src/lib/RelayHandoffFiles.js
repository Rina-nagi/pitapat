'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const MouseBodies = require('./mouse-bodies');

class RelayHandoffFiles {
  constructor(say) { this.say = say; }

  read(file) {
    if (!file) return null;
    try {
      const value = JSON.parse(fs.readFileSync(`${file}.relay.json`, 'utf8'));
      if (value?.version !== 1 || !MouseBodies.validMouse(value.mouse)
        || typeof value.scope !== 'string' || !/^[a-f0-9]{32}$/.test(value.scope)
        || typeof value.epoch !== 'string' || !/^[a-f0-9]{32}$/.test(value.epoch)
        || typeof value.source?.windowId !== 'string' || !value.source.windowId
        || value.source.device !== null && !MouseBodies.validDevice(value.source.device)
        || typeof value.sent !== 'boolean'
        || !Number.isSafeInteger(value.boundary?.sinceId) || value.boundary.sinceId < 0
        || value.boundary.homeDmId !== undefined && (typeof value.boundary.homeDmId !== 'string' || !value.boundary.homeDmId.trim()
          || typeof value.boundary.windowId !== 'string' || !value.boundary.windowId.trim())) throw new TypeError();
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', `本机交接的切点读不了，按文件时间处理：${error.code || error.name}`);
      return null;
    }
  }

  remember(file, value) {
    if (!value) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(fs, `${file}.relay.json`, JSON.stringify(value));
  }

  forget(file) {
    try { fs.unlinkSync(`${file}.relay.json`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

module.exports = RelayHandoffFiles;
