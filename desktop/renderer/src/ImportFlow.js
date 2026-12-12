import { createPagedSelection } from './pagedSelection.js';
import { windowWorkspace, workspaceWindowIds } from './sideWindows.js';

const supportedRunner = window => window && ['pi', 'claude'].includes(window.runner);
const keyOf = item => item.uuid || item.sessionId;
const pageRows = page => page.items;
const emptyPage = { items: [], total: null, nextCursor: null, skippedFiles: 0, selected: [], plans: {}, results: [] };
const errorText = error => error?.message || String(error);
const fileName = filePath => filePath.split(/[\\/]/).at(-1);
const filesLabel = filePaths => filePaths.length > 1 ? `${fileName(filePaths[0])} 等 ${filePaths.length} 个文件` : fileName(filePaths[0]);
const failure = result => ({
  kind: result?.code || 'error',
  text: /agent is busy/i.test(result?.error || '') ? `这扇窗口正忙，请稍后重试。${result.error}` : result?.error || (result?.code === 'unsupported' ? '暂不支持这种导入方式，请选择其他来源。' : '尚未确认导入成功，请先查看窗口的会话记录。'),
});

function readPage(bridge, listing, cursor) {
  const pending = listing.source === 'web'
    ? bridge.listWebConversations(listing.filePaths, cursor)
    : bridge.listCliSessions(listing.source, listing.windowId, cursor);
  return pending.then((result) => {
    if (result && result.code) throw Object.assign(new Error(result.error || ''), { code: result.code, reply: result });
    if (!Array.isArray(result && result.items)) throw new Error('The conversation list was not returned.');
    return result;
  });
}

export default class ImportFlow {
  constructor({ bridge, windows, workspaces = [], sides = [], windowId = '', readSessions, onImported = () => {} }) {
    this.bridge = bridge;
    this.readSessions = readSessions;
    this.onImported = onImported;
    this.listeners = new Set();
    this.generation = 0;
    this.disposed = false;
    this.state = { ...emptyPage, windows, workspaces, sides, windowId, source: 'web', filePaths: [], filename: '', step: 0, busy: '', error: null, sessions: null, sessionError: '', compression: null };
    this.pages = null;
  }
  snapshot = () => this.state;
  subscribe = listener => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  patch(update) { if (!this.disposed) { this.state = { ...this.state, ...update }; this.listeners.forEach(listener => listener()); } }
  dispose() {
    this.stopRequested = true;
    this.decision?.('stop'); this.decision = null;
    if (this.compressionRunning) this.cancelCompression();
    if (!this.compressionRunning) { this.unsubscribeImport?.(); this.unsubscribeImport = null; }
    this.disposed = true; this.generation++; this.disposePages(); this.listeners.clear();
  }
  setCompressionConsent(consent) {
    if (this.state.compression?.phase === 'consent') this.patch({ compression: { ...this.state.compression, consent: !!consent } });
  }
  agreeCompression() {
    if (!this.decision || !this.state.compression?.consent || this.state.compression.phase !== 'consent') return false;
    this.patch({ compression: { ...this.state.compression, phase: 'running' } });
    const decide = this.decision; this.decision = null; decide('compress'); return true;
  }
  skipCompression() {
    if (!this.decision) return;
    const decide = this.decision; this.decision = null; this.patch({ compression: null }); decide('skip');
  }
  async cancelCompression() {
    this.stopRequested = true;
    if (this.decision) {
      const decide = this.decision; this.decision = null; this.patch({ compression: null }); decide('stop'); return;
    }
    if (!this.compressionRunning) return;
    this.cancelRequested = true;
    this.patch({ compression: { ...this.state.compression, phase: 'cancelling', error: '' } });
    return this.sendCancel();
  }
  async sendCancel() {
    if (this.cancelInFlight) { this.retryCancelAfterFlight = true; return; }
    this.cancelInFlight = true;
    try { await this.bridge.cancelImportCompression(); }
    catch (error) { if (this.state.compression) this.patch({ compression: { ...this.state.compression, error: errorText(error) } }); }
    finally {
      this.cancelInFlight = false;
      if (this.retryCancelAfterFlight) {
        this.retryCancelAfterFlight = false;
        if (this.compressionRunning) this.sendCancel();
      }
    }
  }
  async compress(args) {
    this.compressionRunning = true; this.cancelRequested = false;
    try {
      this.unsubscribeImport = this.bridge.onImportEvent(event => {
        if (!this.compressionRunning || event.type !== 'compression_progress') return;
        if (!['started', 'completed'].includes(event.phase) || !Number.isInteger(event.chunk) || !Number.isInteger(event.totalChunks) || event.chunk < 1 || event.chunk > event.totalChunks) return;
        if (this.cancelRequested) this.sendCancel();
        if (this.disposed) return;
        const previous = this.state.compression;
        this.patch({ compression: { ...previous, chunk: event.chunk, totalChunks: event.totalChunks,
          completed: Math.max(previous.completed, event.phase === 'completed' ? event.chunk : event.chunk - 1) } });
        // Cancel may have arrived while the main process was still planning.
        // Its first progress event is the point at which it owns an abort controller.
      });
      return await this.bridge.importConversation({ ...args, compress: true });
    } finally {
      this.compressionRunning = false;
      this.unsubscribeImport?.(); this.unsubscribeImport = null;
      this.patch({ compression: null });
    }
  }
  disposePages() { this.pages?.dispose(); this.pages = null; }
  startPages() {
    this.disposePages();
    const listing = this.state;
    let skipped = 0;
    const own = createPagedSelection(
      cursor => readPage(this.bridge, listing, cursor).then((page) => { skipped += page.skippedFiles || 0; return page; }),
      { rowsOf: pageRows, keyOf },
    );
    this.pages = own;
    own.subscribe(view => { if (this.pages === own) this.applyPage(view, skipped); });
    return own;
  }
  setWorkspaces(workspaces, sides = this.state.sides) {
    this.patch({ workspaces, sides });
    if (!this.state.busy && this.state.windowId && !this.canChoose(this.state.windowId)) {
      this.generation++; this.patch({ ...emptyPage, windowId: '', step: 0 });
    }
  }
  windowIds(workspace) { return workspaceWindowIds(workspace, this.state.sides).filter(id => this.state.windows[id]); }
  canChoose(id) { return !!windowWorkspace(this.state.workspaces, this.state.sides, id) && supportedRunner(this.state.windows[id]); }
  setWindows(windows) {
    if (this.state.windows === windows) return;
    const previous = this.state.windows[this.state.windowId];
    const next = windows[this.state.windowId];
    if (this.state.busy !== 'importing' && this.state.windowId && (!supportedRunner(next) || previous?.runner !== next?.runner)) {
      this.generation++;
      this.disposePages();
      this.patch({ ...emptyPage, windows, windowId: '', step: 0, busy: '', error: { kind: 'window_changed', text: '窗口已变更，请重新选择窗口再导入。' } });
    } else this.patch({ windows });
  }
  chooseWindow(id) {
    if (this.state.busy || !this.canChoose(id)) return false;
    this.generation++;
    this.disposePages();
    this.patch({ ...emptyPage, windowId: id, error: null, sessions: null, sessionError: '' });
    return true;
  }
  chooseSource(source) {
    if (this.state.busy || !['web', 'claude-code', 'codex', 'pi'].includes(source)) return;
    this.generation++;
    this.disposePages();
    this.patch({ ...emptyPage, source, filePaths: [], filename: '', error: null });
  }
  back() {
    if (this.state.busy || this.state.step === 4) return;
    this.generation++;
    this.disposePages();
    this.patch({ step: Math.max(0, this.state.step - 1), error: null });
  }
  async next() {
    if (this.state.busy) return;
    if (this.state.step === 0 && this.canChoose(this.state.windowId)) this.patch({ step: 1, error: null });
    else if (this.state.step === 1) this.patch({ step: 2, error: null });
    else if (this.state.step === 2) await this.loadPage(false);
  }
  async pickFile() {
    if (this.state.busy) return;
    const generation = ++this.generation;
    this.patch({ busy: 'picking', error: null });
    try {
      const filePaths = await this.bridge.pickImportFiles();
      if (this.disposed || generation !== this.generation) return;
      if (filePaths?.length) { this.disposePages(); this.patch({ ...emptyPage, filePaths, filename: filesLabel(filePaths) }); }
    } catch (error) { if (generation === this.generation) this.patch({ error: failure({ error: errorText(error) }) }); }
    finally { if (generation === this.generation) this.patch({ busy: '' }); }
  }
  loadPage(more) {
    if (this.state.busy || !this.canChoose(this.state.windowId)) return;
    const { source, filePaths } = this.state;
    if (source === 'web' && !filePaths.length) return;
    this.patch(more ? { busy: 'listing', error: null } : { ...emptyPage, busy: 'listing', error: null });
    if (more) return this.pages?.more();
    return this.startPages().start();
  }
  applyPage({ data, loading, error }, skipped) {
    if (this.disposed) return;
    if (error) { this.patch({ busy: '', error: failure(error.reply ?? { code: error.code, error: errorText(error) }) }); return; }
    if (!data) { if (loading) this.patch({ busy: 'listing', error: null }); return; }
    this.patch({ items: data.rows, total: data.page.total ?? null, nextCursor: data.page.nextCursor ?? null,
      skippedFiles: skipped, busy: '', error: null, step: 3 });
  }
  async toggle(item) {
    if (this.state.busy) return;
    const id = keyOf(item);
    if (this.state.selected.includes(id)) { this.patch({ selected: this.state.selected.filter(value => value !== id) }); return; }
    this.patch({ selected: [...this.state.selected, id] });
    if (this.state.plans[id]) return;
    const generation = this.generation;
    const { source, windowId } = this.state;
    this.patch({ plans: { ...this.state.plans, [id]: { pending: true } } });
    try {
      const result = await this.bridge.planImport({ source, windowId, ...(source === 'web' ? { filePath: item.filePath, uuid: id } : { path: item.path, title: item.title }) });
      if (!this.disposed && generation === this.generation) this.patch({ plans: { ...this.state.plans, [id]: result } });
    } catch (error) {
      if (generation === this.generation) this.patch({ plans: { ...this.state.plans, [id]: { error: errorText(error) } } });
    }
  }
  canImport() {
    return !this.state.busy && this.canChoose(this.state.windowId) && this.state.selected.length > 0
      && !this.state.selected.some(id => this.state.plans[id]?.pending);
  }
  async importSelected() {
    if (!this.canImport()) return;
    const { windowId, source, selected, items } = this.state;
    const chosen = items.filter(item => selected.includes(keyOf(item)));
    this.stopRequested = false;
    this.patch({ step: 4, busy: 'importing', error: null, compression: null, results: chosen.map(item => ({ id: keyOf(item), title: item.title || '未命名会话', kind: 'waiting', text: '等待导入' })) });
    const update = (id, result) => this.patch({ results: this.state.results.map(row => row.id === id ? { ...row, ...result } : row) });
    let successful = false;
    for (const item of chosen) {
      if (this.disposed || this.stopRequested) break;
      const id = keyOf(item);
      update(id, { kind: 'running', text: '正在导入…' });
      try {
        const args = { source, windowId, ...(source === 'web' ? { filePath: item.filePath, uuid: id } : { path: item.path, title: item.title }) };
        let compressed = false;
        let result = await this.bridge.importConversation(args);
        if (this.disposed) break;
        if (result.needsCompression) {
          update(id, { kind: 'compression', text: '等待同意或跳过，尚未导入。' });
          const choice = await new Promise(resolve => {
            this.decision = resolve;
            this.patch({ compression: { id, compressCount: result.compressCount, keepCount: result.keepCount, compressCalls: result.compressCalls,
              phase: 'consent', consent: false, chunk: 0, totalChunks: result.compressCalls, completed: 0, error: '' } });
          });
          if (choice !== 'compress' || this.disposed || this.stopRequested) {
            this.patch({ compression: null });
            update(id, { kind: choice === 'skip' ? 'skipped' : 'cancelled', text: choice === 'skip' ? '已跳过，尚未导入。' : '已取消，什么都没写。' });
            continue;
          }
          update(id, { kind: 'running', text: '正在压缩并导入…' });
          try { compressed = true; result = await this.compress(args); }
          catch (error) {
            const cancelled = error?.code === 'compression_cancelled' || /会话压缩已取消。$/.test(errorText(error));
            update(id, { kind: cancelled ? 'cancelled' : 'error', text: cancelled ? '已取消，什么都没写。' : errorText(error) });
            continue;
          }
        }
        if (result.ok) { successful = true; update(id, { kind: 'success', text: '导入成功。' }); }
        else update(id, compressed && result.error ? { kind: result.code || 'error', text: result.error } : failure(result));
      } catch (error) { update(id, failure({ error: errorText(error) })); }
    }
    if (this.stopRequested) this.patch({ results: this.state.results.map(row => row.kind === 'waiting' ? { ...row, kind: 'skipped', text: '已停止后续导入。' } : row) });
    if (successful && !this.disposed) {
      try {
        this.onImported(windowId);
        const sessions = await this.readSessions(windowId);
        this.patch({ sessions });
      } catch (error) { this.patch({ sessionError: `未能刷新会话记录，请稍后到窗口重新读取。${errorText(error)}` }); }
    }
    this.patch({ busy: '' });
  }
}
