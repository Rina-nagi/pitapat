'use strict';

const fs = require('node:fs');
const path = require('node:path');
const archivePath = require('./archivePath');
const conversationScope = require('./conversationScope');

class ConversationArchive {
  constructor({ directory, repository, getOrigins, onReport }) {
    this.directory = path.resolve(directory);
    this.repository = repository;
    this.getOrigins = getOrigins;
    this.onReport = onReport;
    this.ready = false;
  }

  fileFor(workspaceId, device) {
    const scope = conversationScope({ workspace: workspaceId, bridged: device !== undefined,
      bridgedDevice: device, workspaceIdentity: { id: workspaceId } });
    const directory = scope?.partition ? path.join(this.directory, 'bridged', scope.partition) : this.directory;
    return archivePath(directory, workspaceId);
  }

  record(row, window) {
    const scope = conversationScope(window);
    if (!scope) return false;
    return this.repository.bind(row, window, scope);
  }

  remember(window) {
    const scope = conversationScope(window);
    if (!scope) {
      const rows = this.repository.unknownWindows(new Set()).get(window.id) || 0;
      if (rows) {
        this.onReport('error', `原话归档未开始：unknown_workspace，未知归属 1 窗 ${rows} 行`);
        throw Object.assign(new Error('unknown_workspace'), { code: 'unknown_workspace' });
      }
    }
    return this.repository.remember(window, scope);
  }

  sourceFor(window) {
    const scope = conversationScope(window);
    if (!scope) throw new Error('no_workspace');
    if (!this.ready && this.repository.hasMoved(scope))
      throw Object.assign(new Error('部分原话已搬进家，旧档不能回读；请先完成原话导回'), { code: 'archive_not_ready' });
    return this.ready ? this.repository.entries(scope)
      : this.fileFor(scope.workspaceId, window.bridged ? window.bridgedDevice : undefined);
  }

  before(window, windowIds, cursor) {
    if (!this.ready) return { entries: [], nextBefore: null };
    return this.repository.before(conversationScope(window), windowIds, cursor);
  }

  exportFor(window, localSessionId) {
    if (!this.ready) throw Object.assign(new Error('原话库还没从旧 archive 切换完成，现在不能导出。'), { code: 'archive_not_ready' });
    if (localSessionId !== undefined) throw new Error('session export requires pagination');
    return this.sourceFor(window);
  }

  exportPage(window, localSessionId, page) {
    if (!this.ready) throw Object.assign(new Error('原话库还没从旧 archive 切换完成，现在不能导出。'), { code: 'archive_not_ready' });
    const filter = localSessionId === undefined ? null : { windowId: window.id, localSessionId };
    return this.repository.exportPage(conversationScope(window), filter, page);
  }

  exportBounds(window, localSessionId) {
    if (!this.ready) throw Object.assign(new Error('原话库还没从旧 archive 切换完成，现在不能导出。'), { code: 'archive_not_ready' });
    const filter = localSessionId === undefined ? null : { windowId: window.id, localSessionId };
    return this.repository.exportBounds(conversationScope(window), filter);
  }

  _names(directory) {
    try { fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return fs.readdirSync(directory, { withFileTypes: true });
  }

  _files() {
    const files = [];
    const add = (directory, partition) => {
      for (const entry of this._names(directory)) {
        if (!entry.name.endsWith('.jsonl')) continue;
        files.push({ file: path.join(directory, entry.name),
          scope: { partition, workspaceId: entry.name.slice(0, -6) } });
      }
    };
    add(this.directory, '');
    const bridged = path.join(this.directory, 'bridged');
    for (const entry of this._names(bridged)) {
      if (/^[a-f0-9]{64}$/.test(entry.name)) add(path.join(bridged, entry.name), entry.name);
    }
    return files;
  }

  _read({ file, scope }) {
    const stats = { ...scope, lines: 0, imported: 0, duplicate: 0, collision: 0, invalid: 0, unreadable: null };
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) { stats.unreadable = this._code(error); return { stats, entries: [] }; }
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      stats.lines += 1;
      let entry;
      try { entry = JSON.parse(line); } catch { stats.invalid += 1; continue; }
      if (!entry || !Number.isSafeInteger(entry.messageId) || entry.messageId < 1
          || typeof entry.windowId !== 'string' || !entry.windowId
          || typeof entry.content !== 'string' || typeof entry.speaker !== 'string'
          || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))
          || !['App', 'TG'].includes(entry.source)) {
        stats.invalid += 1;
        continue;
      }
      entries.push(entry);
    }
    return { stats, entries };
  }

  _code(error) {
    return typeof error.code === 'string' && /^[A-Za-z_]+$/.test(error.code) ? error.code : 'unknown';
  }

  backfill(backup) {
    this.ready = false;
    if (!backup?.created && backup?.skipped !== 'today' && backup?.pruned !== false) {
      this.onReport('error', '原话导回未开始：当天备份未成功，仍读旧 archive');
      return { ready: false, workspaces: [] };
    }
    let files = [];
    try {
      files = this._files().map(file => this._read(file));
      if (!files.some(({ stats }) => stats.unreadable)) {
        this.repository.transaction(() => {
          for (const { stats, entries } of files) {
            for (const entry of entries) stats[this.repository.import(entry, stats)] += 1;
          }
          const withoutWorkspace = new Set();
          for (const window of this.getOrigins()) {
            const scope = conversationScope(window);
            if (!scope) withoutWorkspace.add(window.id);
            this.repository.remember(window, scope);
          }
          const unknown = this.repository.unknownWindows(withoutWorkspace);
          if (unknown.size) throw Object.assign(new Error('unknown workspace'), {
            code: 'unknown_workspace', windows: unknown.size, rows: [...unknown.values()].reduce((a, b) => a + b, 0),
          });
        });
        this.ready = true;
      }
      for (const { stats } of files) {
        const name = /^[A-Za-z0-9_-]+$/.test(stats.workspaceId) ? stats.workspaceId : 'invalid';
        this.onReport(stats.unreadable ? 'error' : 'info',
          `原话导回 ${name} ${stats.partition ? '成员' : '本机'}：archive ${stats.lines}，导回 ${stats.imported + stats.collision}，`
          + `跳过 ${stats.duplicate + stats.invalid}（已在 ${stats.duplicate}，坏行 ${stats.invalid}），碰号另存 ${stats.collision}`
          + (stats.unreadable ? `，整份读不了 ${stats.unreadable}` : ''));
      }
      if (!this.ready) this.onReport('error', '原话导回未切换：有文件读不了，仍读旧 archive');
    } catch (error) {
      this.onReport('error', `原话导回未切换：${this._code(error)}`
        + (error.code === 'unknown_workspace' ? `，未知归属 ${error.windows} 窗 ${error.rows} 行` : '') + '，仍读旧 archive');
    }
    return { ready: this.ready, workspaces: files.map(({ stats }) => stats) };
  }
}

module.exports = ConversationArchive;
