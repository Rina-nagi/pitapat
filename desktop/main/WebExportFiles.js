const fs = require('node:fs');
const path = require('node:path');

function statKey(filePath, stat) {
  return [filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\u0000');
}

function sortTime(row) {
  const time = Date.parse(row.updatedAt || row.createdAt || '');
  return Number.isNaN(time) ? 0 : time;
}

function describe(filePath, stat) {
  return { title: path.parse(filePath).name, modifiedAt: stat.mtime.toISOString() };
}

class WebExportFiles {
  constructor(kit) {
    this.kit = kit;
    this.files = new Map();
  }

  _withFile(filePath, use) {
    const handle = fs.openSync(filePath, 'r');
    try {
      return use(handle, fs.fstatSync(handle));
    } finally {
      fs.closeSync(handle);
    }
  }

  _rows(filePath, handle, stat) {
    const key = statKey(filePath, stat);
    const cached = this.files.get(filePath);
    if (cached?.key === key) return cached.rows;
    const read = this.kit.readWebExport(handle, describe(filePath, stat));
    const rows = read && read.map((row) => ({ ...row, filePath, uuid: row.id ?? `${filePath}#${row.index}` }));
    this.files.set(filePath, { key, rows });
    return rows;
  }

  list(filePaths) {
    const byId = new Map();
    const unnamed = [];
    for (const filePath of filePaths) {
      const rows = this._withFile(filePath, (handle, stat) => this._rows(filePath, handle, stat));
      if (!rows) return { unsupported: path.basename(filePath) };
      for (const row of rows) {
        const kept = row.id === null ? null : byId.get(row.id);
        if (row.id === null) unnamed.push(row);
        else if (!kept || sortTime(row) > sortTime(kept)) byId.set(row.id, row);
      }
    }
    for (const filePath of this.files.keys()) if (!filePaths.includes(filePath)) this.files.delete(filePath);
    return { rows: [...byId.values(), ...unnamed].sort((left, right) => sortTime(right) - sortTime(left)) };
  }

  conversation(filePath, uuid) {
    return this._withFile(filePath, (handle, stat) => {
      const row = this._rows(filePath, handle, stat)?.find((candidate) => candidate.uuid === uuid);
      if (!row) throw new Error(`在所选导出文件中找不到会话 ${uuid}。`);
      const messages = this.kit.readWebExportConversation(handle, row, describe(filePath, stat));
      if (!messages) throw new Error('所选导出文件刚刚变过，请重新选一次这条会话。');
      return { title: row.title, messages };
    });
  }
}

module.exports = WebExportFiles;
