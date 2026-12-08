const contextMenu = require('./contextMenu');
const browserLoadWait = require('./browserLoadWait');

const INTERACTIVE_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem', 'option', 'radio',
  'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem',
]);

const PARTITION = 'persist:mousecrew-browser';
const ABORTED_TEXT = 'net::ERR_ABORTED';

function text(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim();
}

class BrowserController {
  constructor({ createView, onState }) {
    this.createView = createView;
    this.onState = onState;
    this.view = null;
    this.window = null;
    this.visible = false;
    this.bounds = { x: 0, y: 0, width: 1, height: 1 };
    this.refs = new Map();
    this.refVersion = 0;
    this.nextRef = 1;
  }

  attachWindow(window) {
    if (this.window === window) return;
    this.detachWindow();
    const view = this.ensureView();
    this.window = window;
    window.contentView.addChildView(view);
    view.setBounds(this.bounds);
    view.setVisible(this.visible);
    this.emitState();
  }

  detachWindow() {
    if (!this.window || !this.view) return;
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(this.view);
    this.window = null;
  }

  destroy() {
    this.detachWindow();
    if (!this.view) return;
    const contents = this.view.webContents;
    if (contents.debugger.isAttached()) contents.debugger.detach();
    if (!contents.isDestroyed()) contents.close();
    this.view = null;
    this.invalidateRefs();
  }

  show() {
    this.visible = true;
    this.ensureView().setVisible(true);
    return this.emitState();
  }

  hide() {
    this.visible = false;
    this.ensureView().setVisible(false);
    return this.emitState();
  }

  setBounds(bounds) {
    if (!bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isInteger(bounds[key]))) {
      throw new TypeError('browser bounds must contain integer x, y, width, and height');
    }
    if (bounds.x < 0 || bounds.y < 0 || bounds.width < 1 || bounds.height < 1) {
      throw new RangeError('browser bounds must use non-negative positions and positive dimensions');
    }
    this.bounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    this.ensureView().setBounds(this.bounds);
    return this.emitState();
  }

  getState() {
    const contents = this.view?.webContents;
    return {
      visible: this.visible,
      bounds: { ...this.bounds },
      url: contents && !contents.isDestroyed() ? contents.getURL() : '',
      title: contents && !contents.isDestroyed() ? contents.getTitle() : '',
      canGoBack: Boolean(contents && !contents.isDestroyed()
        && contents.navigationHistory?.canGoBack()),
      loading: Boolean(contents && !contents.isDestroyed() && contents.isLoading?.()),
    };
  }

  async navigate(url) {
    const target = this.validUrl(url);
    this.invalidateRefs();
    const load = this.waitForLoad();
    try {
      const sent = this.send('Page.navigate', { url: target });
      const result = await Promise.race([sent, load.promise]);
      if (result?.errorText === ABORTED_TEXT) load.aborted();
      else if (result?.errorText) {
        const error = new Error(`Navigation failed: ${result.errorText}`);
        error.code = String(result.errorText).replace(/^net::/, '');
        throw error;
      }
      await load.promise;
    } catch (error) {
      load.cancel();
      throw error;
    }
    return this.emitState();
  }

  async back() {
    this.invalidateRefs();
    const history = await this.send('Page.getNavigationHistory');
    if (!history || history.currentIndex < 1) return this.getState();
    const entry = history.entries[history.currentIndex - 1];
    const load = this.waitForLoad();
    try {
      const sent = this.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      await Promise.race([sent, load.promise]);
      await load.promise;
    } catch (error) {
      load.cancel();
      throw error;
    }
    return this.emitState();
  }

  async snapshot() {
    const refVersion = this.refVersion;
    const { nodes = [] } = await this.send('Accessibility.getFullAXTree');
    if (refVersion !== this.refVersion) {
      throw new Error('Browser snapshot became stale during navigation');
    }
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const roots = nodes.filter((node) => !node.parentId || !byId.has(node.parentId));
    const refs = new Map();
    const lines = [];

    const visit = (node, depth) => {
      const role = text(node.role?.value || 'unknown');
      const name = text(node.name?.value);
      const value = text(node.value?.value);
      const focusable = node.properties?.some((property) => (
        property.name === 'focusable' && property.value?.value === true
      ));
      const interactive = Boolean(node.backendDOMNodeId
        && (INTERACTIVE_ROLES.has(role) || focusable));
      let ref = null;
      if (interactive) {
        ref = `e${this.nextRef}`;
        this.nextRef += 1;
        refs.set(ref, node.backendDOMNodeId);
      }
      if (!node.ignored && (name || value || role !== 'generic')) {
        const fields = [role || 'unknown'];
        if (name) fields.push(`"${name}"`);
        if (ref) fields.push(`[ref=${ref}]`);
        if (value) fields.push(`value="${value}"`);
        lines.push(`${'  '.repeat(depth)}- ${fields.join(' ')}`);
        depth += 1;
      }
      for (const childId of node.childIds || []) {
        const child = byId.get(childId);
        if (child) visit(child, depth);
      }
    };
    for (const root of roots) visit(root, 0);
    this.refs = refs;
    return { ...this.getState(), text: lines.join('\n') };
  }

  async click(ref) {
    const target = this.refTarget(ref);
    const { model } = await this.sendForRef(target, 'DOM.getBoxModel', {
      backendNodeId: target.backendNodeId,
    });
    if (!model?.content || model.content.length < 8) throw new Error(`Element ${ref} has no clickable box`);
    const xs = model.content.filter((_value, index) => index % 2 === 0);
    const ys = model.content.filter((_value, index) => index % 2 === 1);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    await this.sendForRef(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.sendForRef(target, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', clickCount: 1,
    });
    await this.sendForRef(target, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
    });
    return this.getState();
  }

  async fill(ref, value) {
    if (typeof value !== 'string') throw new TypeError('browser fill value must be a string');
    const target = this.refTarget(ref);
    await this.sendForRef(target, 'DOM.focus', { backendNodeId: target.backendNodeId });
    await this.sendForRef(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'],
    });
    await this.sendForRef(target, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4,
    });
    await this.sendForRef(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Backspace', code: 'Backspace',
    });
    await this.sendForRef(target, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Backspace', code: 'Backspace',
    });
    await this.sendForRef(target, 'Input.insertText', { text: value });
    return this.getState();
  }

  async type(ref, value) {
    if (typeof value !== 'string') throw new TypeError('browser type value must be a string');
    const target = this.refTarget(ref);
    await this.sendForRef(target, 'DOM.focus', { backendNodeId: target.backendNodeId });
    await this.sendForRef(target, 'Input.insertText', { text: value });
    return this.getState();
  }

  async press(key) {
    if (typeof key !== 'string' || !key || key.length > 32) {
      throw new TypeError('browser key must be a non-empty string of at most 32 characters');
    }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
    return this.getState();
  }

  async screenshot() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    if (!data) throw new Error('Browser screenshot returned no image data');
    return { mimeType: 'image/png', data };
  }

  async capturePreview() {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      return { ok: false, error: { code: 'browser_unavailable', message: '当前没有可截取的网页。' } };
    }
    try {
      const image = await contents.capturePage();
      if (image.isEmpty()) {
        return { ok: false, error: { code: 'capture_empty', message: '这次没有截到网页画面。' } };
      }
      return { ok: true, value: image.toDataURL() };
    } catch {
      return { ok: false, error: { code: 'capture_failed', message: '这次没能截取网页，仍可继续拖动。' } };
    }
  }

  ensureView() {
    if (this.view) return this.view;
    this.view = this.createView({
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const contents = this.view.webContents;
    contextMenu(contents);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
      'did-start-loading', 'did-stop-loading']) {
      contents.on(event, () => this.emitState());
    }
    contents.on('did-start-navigation', () => { this.invalidateRefs(); });
    this.view.setBounds(this.bounds);
    this.view.setVisible(this.visible);
    return this.view;
  }

  async send(method, params = {}) {
    const contents = this.ensureView().webContents;
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
    return contents.debugger.sendCommand(method, params);
  }

  refTarget(ref) {
    if (typeof ref !== 'string' || !this.refs.has(ref)) {
      throw new Error(`Unknown or stale browser ref: ${String(ref)}`);
    }
    return { ref, backendNodeId: this.refs.get(ref), refVersion: this.refVersion };
  }

  assertRefTarget(target) {
    if (target.refVersion !== this.refVersion
        || this.refs.get(target.ref) !== target.backendNodeId) {
      throw new Error(`Browser action became stale during navigation: ${target.ref}`);
    }
  }

  async sendForRef(target, method, params) {
    this.assertRefTarget(target);
    const result = await this.send(method, params);
    this.assertRefTarget(target);
    return result;
  }

  invalidateRefs() {
    this.refVersion += 1;
    this.refs.clear();
  }

  validUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw this.invalidUrl();
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw this.invalidUrl();
    }
    return url.href;
  }

  invalidUrl() {
    const error = new TypeError('browser URL must be an absolute HTTP(S) URL without credentials');
    error.code = 'ERR_INVALID_URL';
    return error;
  }

  waitForLoad() {
    this.pendingLoad?.aborted();
    const load = browserLoadWait(this.ensureView().webContents);
    this.pendingLoad = load;
    load.promise.catch(() => {}).finally(() => {
      if (this.pendingLoad === load) this.pendingLoad = null;
    });
    return load;
  }

  async reload() {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) return this.emitState();
    const url = contents.getURL();
    if (!url || url === 'about:blank') return this.emitState();
    this.invalidateRefs();
    const load = this.waitForLoad();
    try {
      contents.reload();
      await load.promise;
    } catch (error) {
      load.cancel();
      throw error;
    }
    return this.emitState();
  }

  stop() {
    const contents = this.view?.webContents;
    if (contents && !contents.isDestroyed()) contents.stop();
    return this.emitState();
  }

  emitState() {
    const state = this.getState();
    this.onState(state);
    return state;
  }
}

module.exports = BrowserController;
