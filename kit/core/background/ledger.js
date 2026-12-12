const fs = require('node:fs');
const path = require('node:path');

class BackgroundLedger {
  static isTaskId(value) {
    return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
  }

  constructor(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
      throw new TypeError('background ledger path must be absolute');
    }
    this.file = file;
  }

  read() {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error(`background ledger read failed: ${error.code || 'invalid JSON'}`);
    }
    if (!value || value.version !== 1 || !Array.isArray(value.tasks)) {
      throw new Error('background ledger has an invalid schema');
    }
    if (Object.keys(value).sort().join(',') !== 'tasks,version' || value.tasks.length > 4) {
      throw new Error('background ledger has an invalid schema');
    }
    const ids = new Set();
    const pids = new Set();
    return value.tasks.map((task) => {
      const windows = task && Object.hasOwn(task, 'windowsGroupId');
      const keys = windows ? 'id,pid,startedAt,windowsGroupId,windowsMarker' : 'id,pid,startedAt';
      if (!task || !BackgroundLedger.isTaskId(task.id)
          || !Number.isInteger(task.pid) || task.pid < 2
          || typeof task.startedAt !== 'string' || !Number.isFinite(Date.parse(task.startedAt))
          || Object.keys(task).sort().join(',') !== keys
          || (windows && ((task.windowsGroupId !== null && (!Number.isSafeInteger(task.windowsGroupId) || task.windowsGroupId < 2))
            || typeof task.windowsMarker !== 'string' || !/^[a-f0-9-]{36}$/.test(task.windowsMarker)))
          || ids.has(task.id) || pids.has(task.pid)) {
        throw new Error('background ledger contains an invalid task');
      }
      ids.add(task.id);
      pids.add(task.pid);
      return { id: task.id, pid: task.pid, startedAt: new Date(task.startedAt).toISOString(),
        ...(windows ? { windowsGroupId: task.windowsGroupId, windowsMarker: task.windowsMarker } : {}) };
    });
  }

  write(tasks) {
    const directory = path.dirname(this.file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = path.join(directory, `.${path.basename(this.file)}.${process.pid}.tmp`);
    const content = `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
    try {
      fs.writeFileSync(temp, content, { mode: 0o600 });
      fs.renameSync(temp, this.file);
      fs.chmodSync(this.file, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw new Error(`background ledger write failed: ${error.message}`);
    }
  }

  claim() {
    const tasks = this.read();
    this.write([]);
    return tasks;
  }
}

module.exports = BackgroundLedger;
