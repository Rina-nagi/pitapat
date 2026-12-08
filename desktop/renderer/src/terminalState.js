export const DEVICE_TERMINAL_OWNER = Symbol('device-terminal');

export function deviceTerminalOffline(device) {
  if (device?.kind === 'local') return false;
  return device?.kind !== 'ssh' || !['ready', 'backend_down'].includes(device.state);
}

export function terminalOffline(device) {
  return device?.kind === 'ssh' && device.state !== 'ready';
}

export function terminalError(error) {
  if (error?.code === 'device_offline') return '那台设备没连上，连上以后可以重新开一个终端。';
  if (error?.code === 'unknown_device') return '那台设备已不在清单里，请重新添加设备后再开终端。';
  if (error?.code === 'cwd_unavailable') return '工位的文件夹不在了，请检查后再试。';
  if (error?.code === 'home_unavailable') return '这台电脑的家目录打不开，请检查后再试。';
  if (error?.code === 'too_many') return '开着的终端太多了，请先关掉几个。';
  if (error?.code === 'unknown_terminal') return '这个终端已经结束了，可以重新开一个。';
  if (error?.code === 'spawn_failed') return `终端起不来：${error.message || '请稍后再试。'}`;
  return error?.message ? `终端暂时无法使用：${error.message}` : '终端暂时无法使用，请稍后再试。';
}

export function createTerminalStore(bridge, getDevice) {
  const remote = getDevice?.()?.kind === 'ssh';
  const windows = new Map(), tabs = new Map(), byId = new Map(), early = new Map(), listeners = new Set();
  let sequence = 0, unsubscribe, unsubscribeDevice, disposed = false, opening = 0;
  const emit = () => { if (!disposed) for (const listener of listeners) listener(); };
  const owner = id => windows.get(id);
  const fail = (tab, error) => {
    if (disposed || !tabs.has(tab.key)) return;
    tab.error = terminalError(error);
    if (error?.code === 'unknown_terminal' || tab.status === 'opening') {
      tab.status = 'ended'; tab.surface?.disable();
    }
    emit();
  };
  const receive = event => {
    if (disposed || !event || !['data', 'exit'].includes(event.type)) return;
    const tab = byId.get(event.id);
    if (!tab) {
      if (opening) { const events = early.get(event.id) || []; events.push(event); early.set(event.id, events); }
      return;
    }
    if (tab.status === 'ended') return;
    if (event.type === 'data' && typeof event.data === 'string') tab.surface?.write(event.data);
    if (event.type === 'exit') {
      tab.status = 'ended'; tab.exitCode = event.exitCode; tab.signal = event.signal;
      const device = getDevice?.();
      if (remote && !tab.closing && (event.exitCode === 255 || !device || ['offline', 'disabled'].includes(device.state))) tab.error = '和那台设备的连接断了，这个终端结束了，连上以后可以重新开一个。';
      tab.surface?.disable(); emit();
    }
  };
  const store = {
    bridge, windows, tabs,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    connect() {
      if (!unsubscribe && typeof bridge?.onTerminalEvent === 'function') unsubscribe = bridge.onTerminalEvent(receive);
      if (!unsubscribeDevice && typeof bridge?.onDeviceTerminalsClosed === 'function') unsubscribeDevice = bridge.onDeviceTerminalsClosed(() => {
        for (const id of windows.keys()) store.closeWindow(id);
      });
    },
    visible(id) { return owner(id)?.visible === true; },
    show(id, cwd, name) {
      if (disposed) return;
      let current = owner(id);
      if (!current) { current = { id, cwd, name, visible: true, selected: null, count: 0 }; windows.set(id, current); }
      current.visible = true; current.cwd = cwd; current.name = name;
      if (![...tabs.values()].some(tab => tab.windowId === id)) store.add(id);
      else emit();
    },
    prefill(id, name, data) {
      if (disposed) return;
      if (!owner(id)) store.show(id, undefined, name);
      else store.add(id);
      const tab = tabs.get(owner(id).selected);
      tab.initialInput = data;
      emit();
      return tab;
    },
    hide(id) { if (owner(id)) { owner(id).visible = false; emit(); } },
    add(id) {
      const current = owner(id);
      if (!current || disposed) return;
      const key = `terminal-${++sequence}`;
      const tab = { key, windowId: id, cwd: current.cwd, label: `终端 ${++current.count}`, status: 'opening', started: false, id: null, surface: null, cols: 80, rows: 24, error: '', closing: false };
      tabs.set(key, tab); current.selected = key; current.visible = true; emit(); return tab;
    },
    select(key) { const tab = tabs.get(key); if (tab) { owner(tab.windowId).selected = key; emit(); } },
    async attach(key, surface, cols, rows) {
      const tab = tabs.get(key);
      if (!tab || tab.started || disposed) return;
      tab.surface = surface; tab.cols = cols; tab.rows = rows; tab.started = true;
      opening++;
      try {
        const result = await bridge.openTerminal({ cols, rows, scope: 'device' });
        if (disposed || !tabs.has(key)) {
          try { await bridge.closeTerminal(result.id); }
          catch (error) { if (!disposed) tab.onCloseError?.(error); }
          return;
        }
        tab.id = result.id; tab.status = 'running'; byId.set(result.id, tab); tab.surface?.enable();
        for (const event of early.get(result.id) || []) receive(event);
        early.delete(result.id);
        if (tab.status === 'running' && (tab.cols !== cols || tab.rows !== rows)) store.resize(key, tab.cols, tab.rows, true);
        if (tab.status === 'running' && tab.initialInput !== undefined) {
          const data = tab.initialInput; delete tab.initialInput;
          await bridge.writeTerminal(tab.id, data);
        }
        emit();
      } catch (error) { fail(tab, error); }
      finally { if (!--opening) early.clear(); }
    },
    fail(key, error) { const tab = tabs.get(key); if (tab) fail(tab, error); },
    write(key, data) {
      const tab = tabs.get(key);
      if (!tab || tab.status !== 'running' || tab.closing || disposed) return;
      Promise.resolve().then(() => {
        if (tab.status === 'running' && !tab.closing && !disposed && tabs.has(key)) return bridge.writeTerminal(tab.id, data);
      }).catch(error => fail(tab, error));
    },
    resize(key, cols, rows, force = false) {
      const tab = tabs.get(key);
      if (!tab || disposed || (!force && tab.cols === cols && tab.rows === rows)) return;
      tab.cols = cols; tab.rows = rows;
      if (tab.status === 'running' && !tab.closing) Promise.resolve().then(() => {
        if (tab.status === 'running' && !tab.closing && !disposed && tabs.has(key)) return bridge.resizeTerminal(tab.id, cols, rows);
      }).catch(error => fail(tab, error));
    },
    closeWindow(id, onError) {
      for (const tab of tabs.values()) if (tab.windowId === id) {
        tab.onCloseError = onError; tab.surface = null;
        store.close(tab.key);
        tabs.delete(tab.key); if (tab.id) byId.delete(tab.id);
      }
      windows.delete(id); emit();
    },
    async close(key) {
      const tab = tabs.get(key);
      if (!tab || tab.closing) return;
      tab.closing = true; emit();
      try {
        if (tab.id) await bridge.closeTerminal(tab.id);
        tabs.delete(key); if (tab.id) byId.delete(tab.id);
        const current = owner(tab.windowId), remaining = [...tabs.values()].filter(item => item.windowId === tab.windowId);
        if (current?.selected === key) current.selected = remaining.at(-1)?.key || null;
        if (current && !remaining.length) current.visible = false;
        emit();
      } catch (error) {
        tab.closing = false;
        if (!disposed && tab.onCloseError) tab.onCloseError(error);
        else fail(tab, error);
      }
    },
    dispose() {
      disposed = true; unsubscribe?.(); unsubscribe = null; unsubscribeDevice?.(); unsubscribeDevice = null;
      for (const tab of tabs.values()) if (tab.id) Promise.resolve().then(() => bridge.closeTerminal(tab.id)).catch(() => {});
      tabs.clear(); byId.clear(); windows.clear(); early.clear(); listeners.clear();
    },
  };
  return store;
}
