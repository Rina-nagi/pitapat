const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class ConversationExport {
  constructor({ dialog, connection, mainWindow, fetchImpl = globalThis.fetch, files = fs.promises }) {
    this.dialog = dialog;
    this.connection = connection;
    this.mainWindow = mainWindow;
    this.fetch = fetchImpl;
    this.files = files;
    this.busy = false;
  }

  _validate(event, input, window) {
    const contents = window?.webContents;
    if (!contents || window.isDestroyed() || contents.isDestroyed()
        || event?.sender !== contents || event.senderFrame !== contents.mainFrame) {
      return { ok: false, error: { code: 'forbidden', message: '只能从主窗口导出原话。' } };
    }
    const keys = input?.kind === 'workspace' ? ['kind', 'workspaceId'] : ['kind', 'windowId', 'localSessionId'];
    if (!input || !['workspace', 'session'].includes(input.kind)
        || Object.keys(input).some(key => !keys.includes(key))
        || keys.some(key => typeof input[key] !== 'string' || !input[key].trim())) {
      return { ok: false, error: { code: 'invalid_scope', message: '请选择要导出的工作区或会话。' } };
    }
    if (this.busy) return { ok: false, error: { code: 'export_busy', message: '还有一份原话正在导出，请等它结束。' } };
    return null;
  }

  _failure(stage) {
    const errors = {
      read: ['archive_unavailable', '原话库没能读到，请检查连接后再试。'],
      empty: ['archive_empty', '这个范围没有可导出的原话。'],
      dialog: ['save_dialog_failed', '没能打开存文件框，请稍后再试。'],
      write: ['export_write_failed', '原话没有保存成功，原文件未改动。请检查可用空间、目录权限或文件是否被占用。'],
      cleanup: ['export_cleanup_failed', '导出没有完整收尾，临时文件未能清理，请检查目标目录权限。'],
    };
    const [code, message] = errors[stage];
    return Object.assign(new Error(), { exportFailure: { code, message } });
  }

  _source(input) {
    const route = input.kind === 'workspace'
      ? `/api/workspaces/${encodeURIComponent(input.workspaceId)}/conversation-export`
      : `/api/agents/${encodeURIComponent(input.windowId)}/sessions/${encodeURIComponent(input.localSessionId)}/conversation-export`;
    const { baseUrl, token } = this.connection();
    return { url: `${baseUrl}${route}`, cursors: new Set(),
      options: { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', redirect: 'error' } };
  }

  async _readPage(source, cursor) {
    try {
      const query = new URLSearchParams({ limit: '200' });
      if (cursor !== null) { source.cursors.add(cursor); query.set('cursor', cursor); }
      const response = await this.fetch(`${source.url}?${query}`, source.options);
      const data = await response.json();
      if (!response.ok) {
        if (typeof data?.code !== 'string' || !data.code) throw this._failure('read');
        throw Object.assign(new Error(), { exportFailure: { code: data.code,
          message: data.error || '原话库没能读到，请稍后再试。' } });
      }
      if (!Array.isArray(data?.entries) || typeof data.name !== 'string'
          || (data.nextCursor !== null && typeof data.nextCursor !== 'string')
          || source.cursors.has(data.nextCursor)) throw this._failure('read');
      return data;
    } catch (error) {
      throw error.exportFailure ? error : this._failure('read');
    }
  }

  async _advance(source, cursor) {
    source.page = null;
    source.page = await this._readPage(source, cursor);
  }

  async _firstPage(source) {
    await this._advance(source, null);
    const name = source.page.name;
    while (!source.page.entries.length && source.page.nextCursor !== null) await this._advance(source, source.page.nextCursor);
    if (!source.page.entries.length) throw this._failure('empty');
    return name;
  }

  async _destination(window, rawName) {
    const name = rawName.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').slice(0, 80).replace(/[. ]+$/, '') || '原话';
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    try {
      return await this.dialog.showSaveDialog(window, {
        title: '导出原话', buttonLabel: '保存', defaultPath: `${name}-${day}.jsonl`,
        filters: [{ name: '原话 JSONL', extensions: ['jsonl'] }], properties: ['showOverwriteConfirmation'],
      });
    } catch { throw this._failure('dialog'); }
  }

  async _writePages(file, source) {
    let count = 0;
    for (;;) {
      if (source.page.entries.length) await file.writeFile(source.page.entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
      count += source.page.entries.length;
      if (source.page.nextCursor === null) return count;
      await this._advance(source, source.page.nextCursor);
    }
  }

  async _save(filePath, source) {
    const temporary = path.join(path.dirname(filePath), `.mousecrew-export-${randomUUID()}.tmp`);
    let pending = false;
    try {
      const file = await this.files.open(temporary, 'wx', 0o600);
      pending = true;
      let count, failure;
      try { count = await this._writePages(file, source); await file.sync(); }
      catch (error) { failure = error; }
      try { await file.close(); }
      catch (error) { failure ||= error; }
      if (failure) throw failure;
      await this.files.rename(temporary, filePath);
      pending = false;
      return count;
    } catch (error) {
      throw error.exportFailure ? error : this._failure('write');
    } finally {
      if (pending) {
        try { await this.files.unlink(temporary); }
        catch (error) { if (error.code !== 'ENOENT') throw this._failure('cleanup'); }
      }
    }
  }

  async export(event, input) {
    const window = this.mainWindow();
    const invalid = this._validate(event, input, window);
    if (invalid) return invalid;
    this.busy = true;
    try {
      const source = this._source(input);
      const name = await this._firstPage(source);
      const result = await this._destination(window, name);
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      const count = await this._save(result.filePath, source);
      return { ok: true, count };
    } catch (error) {
      return { ok: false, error: error.exportFailure || this._failure('read').exportFailure };
    } finally {
      this.busy = false;
    }
  }
}

module.exports = ConversationExport;
