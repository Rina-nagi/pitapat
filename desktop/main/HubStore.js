const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');

class HubStore {
  constructor(file, logger, privateFiles = process.platform === 'win32' ? getWindowsPrivateFiles() : null) {
    this.file = file;
    this.privateFiles = privateFiles;
    try {
      if (privateFiles) {
        try { privateFiles.assert(file); }
        catch (error) {
          if (error.code === 'ENOENT') throw error;
          if (error.code === 'PRIVATE_FILE_UNSAFE') {
            try {
              privateFiles.protectFile(file);
              logger('中枢记录的权限已收紧，别的普通用户读不到了');
            } catch (repairError) { logger(`中枢记录的权限没修好，照常读：${repairError.message}`); }
          } else logger(`中枢记录的权限判不出来，照常读：${error.message}`);
        }
      } else if ((fs.statSync(file).mode & 0o777) !== 0o600) {
        fs.chmodSync(file, 0o600);
        logger('中枢记录的权限已修正为 0600');
      }
      this.value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (this.value?.version !== 1 || !this.value.members || !this.value.ports
          || !(this.value.homeDeviceId === null || typeof this.value.homeDeviceId === 'string')) {
        throw new Error('中枢记录读不出来');
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        let backup = `${file}.corrupt-${Date.now()}`;
        let suffix = 0;
        while (fs.existsSync(backup)) {
          suffix += 1;
          backup = `${file}.corrupt-${Date.now()}-${suffix}`;
        }
        fs.renameSync(file, backup);
        logger(`中枢记录读不出来，原文件已另存到 ${backup}，按未设家启动`);
      }
    }
    this.value = { version: 1, homeDeviceId: null, ports: {}, members: {}, transaction: null, cleanup: [] };
  }

  save(value) {
    const directory = path.dirname(this.file);
    if (this.privateFiles) {
      if (!this.directoryReady || !fs.existsSync(directory)) {
        this.directoryReady = false;
        this.privateFiles.ensureDirectory(directory);
        this.directoryReady = true;
      }
    } else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
      syncFile(temporary);
      fs.renameSync(temporary, this.file);
      syncDirectory(directory, process.platform);
      this.value = value;
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }
}

module.exports = HubStore;
