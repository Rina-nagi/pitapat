import { BROWSER_DEFAULT_WIDTH, PANEL_MIN_WIDTH, clampBrowserWidth } from './sidePanelLayout.js';

export const SIDE_PANEL_FILE_LIMIT = 10;
export const SIDE_PANEL_FILES_KEY = 'mousecrew:side-panel-files:v1';
export const SIDE_PANEL_PREFERENCES_KEY = 'mousecrew:side-panel-preferences:v1';
export const SIDE_PANEL_WIDTH_KEY = 'mousecrew:side-panel-width-px:v2';

export function emptySidePanelState() {
  return { width: BROWSER_DEFAULT_WIDTH, devices: {} };
}

export function normalizeFileRequest(value) {
  const deviceId = typeof value?.deviceId === 'string' ? value.deviceId.trim() : '';
  const location = typeof value?.location === 'string' ? value.location.trim() : typeof value?.location?.id === 'string' ? value.location.id.trim() : '';
  const path = typeof value?.path === 'string' ? value.path : '';
  const line = Number.isInteger(value?.line) && value.line > 0 ? value.line : null;
  const name = typeof value?.name === 'string' && value.name.trim() ? value.name : undefined;
  if (!deviceId || !location || !path.trim() || path.includes('\0')) throw new Error('打开文件要指定设备、位置和路径。');
  return { deviceId, location, path, line, ...(name ? { name } : {}) };
}

export function fileTabKey(value) {
  const tab = normalizeFileRequest(value);
  return JSON.stringify([tab.deviceId, tab.location, tab.path]);
}

export function fileTabName(path) {
  return path.split('/').filter(Boolean).at(-1) || path;
}

export function devicePanel(state, deviceId) {
  return state.devices[deviceId] || { open: false, active: null, tabs: [] };
}

export function recentPanelTabs(panel) {
  return [...panel.tabs].sort((a, b) => a.lastViewed - b.lastViewed);
}

function nextVisit(panel) {
  return Math.max(0, ...panel.tabs.map(tab => tab.lastViewed)) + 1;
}

function replaceDevice(state, deviceId, panel) {
  return { ...state, devices: { ...state.devices, [deviceId]: panel } };
}

export function panelLayout(state, deviceId) {
  return devicePanel(state, deviceId).layout || { mode: 'docked', rect: null, beforeFull: null };
}

export function setPanelMode(state, deviceId, mode) {
  const current = panelLayout(state, deviceId);
  if (mode === current.mode) return state;
  const layout = mode === 'full' ? { ...current, mode, beforeFull: { mode: current.mode, rect: current.rect } }
    : mode === 'restore' ? { ...current.beforeFull, beforeFull: null }
      : { mode, rect: current.rect, beforeFull: null };
  return replaceDevice(state, deviceId, { ...devicePanel(state, deviceId), layout });
}

export function setPanelRect(state, deviceId, rect) {
  const current = panelLayout(state, deviceId);
  if (current.rect && ['x', 'y', 'width', 'height'].every(key => current.rect[key] === rect[key])) return state;
  return replaceDevice(state, deviceId, { ...devicePanel(state, deviceId), layout: { ...current, rect } });
}

export function setPanelPopout(state, deviceId, open) {
  const current = devicePanel(state, deviceId);
  if (Boolean(current.popout) === Boolean(open)) return state;
  return replaceDevice(state, deviceId, { ...current, popout: Boolean(open) });
}

export function setPanelOpen(state, deviceId, open) {
  if (!open && !devicePanel(state, deviceId).popout && panelLayout(state, deviceId).mode === 'full') state = setPanelMode(state, deviceId, 'restore');
  return replaceDevice(state, deviceId, { ...devicePanel(state, deviceId), open: Boolean(open) });
}

export function selectBrowserTab(state, deviceId) {
  return replaceDevice(state, deviceId, { ...devicePanel(state, deviceId), open: true, active: 'browser' });
}

export function openFileTab(state, value) {
  const request = normalizeFileRequest(value), key = fileTabKey(request), current = devicePanel(state, request.deviceId);
  const existing = current.tabs.find(tab => tab.key === key), lastViewed = nextVisit(current);
  if (existing) {
    const updated = { ...existing, line: request.line, name: request.name || fileTabName(request.path), requestId: existing.requestId + 1, lastViewed };
    const tabs = current.tabs.map(tab => tab.key === key ? updated : tab);
    return { state: replaceDevice(state, request.deviceId, { ...current, open: true, active: key, tabs }), tab: updated, evicted: null };
  }
  let tabs = [...current.tabs], evicted = null;
  if (tabs.filter(tab => tab.type === 'file').length >= SIDE_PANEL_FILE_LIMIT) {
    evicted = recentPanelTabs(current).find(tab => tab.type === 'file' && tab.key !== current.active);
    tabs = tabs.filter(tab => tab.key !== evicted.key);
  }
  const tab = { ...request, type: 'file', key, name: request.name || fileTabName(request.path), persistable: true, requestId: 1, lastViewed };
  tabs.push(tab);
  return { state: replaceDevice(state, request.deviceId, { ...current, open: true, active: key, tabs }), tab, evicted };
}

export function openTaskTab(state, { deviceId, windowId, scope, task }) {
  const current = devicePanel(state, deviceId), key = JSON.stringify(['task', deviceId, windowId, scope, task.taskId]);
  const tab = { type: 'task', key, deviceId, windowId, scope, task, lastViewed: nextVisit(current) };
  const tabs = current.tabs.some(item => item.key === key) ? current.tabs.map(item => item.key === key ? tab : item) : [...current.tabs, tab];
  return replaceDevice(state, deviceId, { ...current, open: true, active: key, tabs });
}

export function selectPanelTab(state, deviceId, key) {
  const current = devicePanel(state, deviceId);
  if (!current.tabs.some(tab => tab.key === key)) return state;
  const lastViewed = nextVisit(current);
  return replaceDevice(state, deviceId, { ...current, open: true, active: key, tabs: current.tabs.map(tab => tab.key === key ? { ...tab, lastViewed } : tab) });
}

function remainingTabs(current, tabs) {
  const active = current.active === 'browser' || tabs.some(tab => tab.key === current.active) ? current.active : recentPanelTabs({ tabs }).at(-1)?.key || null;
  return { ...current, active, tabs };
}

export function closePanelTab(state, deviceId, key) {
  const current = devicePanel(state, deviceId);
  return replaceDevice(state, deviceId, remainingTabs(current, current.tabs.filter(tab => tab.key !== key)));
}

export function retainTaskScope(state, deviceId, scope) {
  const current = devicePanel(state, deviceId), tabs = current.tabs.filter(tab => tab.type !== 'task' || tab.scope === scope);
  return tabs.length === current.tabs.length ? state : replaceDevice(state, deviceId, remainingTabs(current, tabs));
}

export function markFileTabPersistable(state, deviceId, key, persistable) {
  const current = devicePanel(state, deviceId);
  if (!current.tabs.some(tab => tab.type === 'file' && tab.key === key)) return state;
  return replaceDevice(state, deviceId, { ...current, tabs: current.tabs.map(tab => tab.key === key ? { ...tab, persistable: Boolean(persistable) } : tab) });
}

export function setPanelWidth(state, value, roomWidth) {
  return { ...state, width: clampBrowserWidth(value, roomWidth) };
}

function parsed(storage, key, fallback) {
  try {
    const value = storage?.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch { return fallback; }
}

export function readStoredFileTabs(storage, key = SIDE_PANEL_FILES_KEY) {
  let state = emptySidePanelState();
  const files = parsed(storage, key, []);
  if (Array.isArray(files)) for (const value of files) {
    try {
      const opened = openFileTab(state, value);
      state = opened.state;
      if (Number.isSafeInteger(value.lastViewed) && value.lastViewed > 0) {
        const panel = devicePanel(state, opened.tab.deviceId);
        state = replaceDevice(state, opened.tab.deviceId, { ...panel, tabs: panel.tabs.map(tab => tab.key === opened.tab.key ? { ...tab, lastViewed: value.lastViewed } : tab) });
      }
    } catch {}
  }
  for (const [deviceId, panel] of Object.entries(state.devices)) state = replaceDevice(state, deviceId, { ...panel, active: recentPanelTabs(panel).at(-1)?.key || null });
  return state;
}

export function readSidePanelState(storage) {
  let state = readStoredFileTabs(storage);
  const preferences = parsed(storage, SIDE_PANEL_PREFERENCES_KEY, {});
  const open = Array.isArray(preferences?.open) ? new Set(preferences.open.filter(value => typeof value === 'string')) : new Set();
  const browser = Array.isArray(preferences?.browser) ? new Set(preferences.browser.filter(value => typeof value === 'string')) : new Set();
  for (const deviceId of new Set([...Object.keys(state.devices), ...open, ...browser])) {
    const current = devicePanel(state, deviceId), active = browser.has(deviceId) ? 'browser' : current.active;
    state = replaceDevice(state, deviceId, { ...current, open: open.has(deviceId), active });
  }
  if (preferences?.layouts && typeof preferences.layouts === 'object' && !Array.isArray(preferences.layouts)) {
    for (const [deviceId, saved] of Object.entries(preferences.layouts)) {
      if (!saved || !['docked', 'floating'].includes(saved.mode)) continue;
      const rect = saved.rect && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(saved.rect[key])) && saved.rect.width > 0 && saved.rect.height > 0
        ? { x: saved.rect.x, y: saved.rect.y, width: saved.rect.width, height: saved.rect.height } : null;
      state = replaceDevice(state, deviceId, { ...devicePanel(state, deviceId), layout: { mode: saved.mode, rect, beforeFull: null } });
    }
  }
  const width = Number(parsed(storage, SIDE_PANEL_WIDTH_KEY, BROWSER_DEFAULT_WIDTH));
  return { ...state, width: Number.isFinite(width) && width >= PANEL_MIN_WIDTH ? width : BROWSER_DEFAULT_WIDTH };
}

export function storedSidePanelFiles(state) {
  return Object.values(state.devices).flatMap(panel => panel.tabs.filter(tab => tab.type === 'file' && tab.persistable).map(({ deviceId, location, path, line, name, lastViewed }) => ({ deviceId, location, path, line, name, lastViewed })));
}

export function writeStoredFileTabs(storage, state, key = SIDE_PANEL_FILES_KEY) {
  try {
    storage?.setItem(key, JSON.stringify(storedSidePanelFiles(state)));
    return true;
  } catch { return false; }
}

export function writeSidePanelState(storage, state) {
  if (!writeStoredFileTabs(storage, state)) return false;
  try {
    storage?.setItem(SIDE_PANEL_PREFERENCES_KEY, JSON.stringify({
      open: Object.entries(state.devices).filter(([, panel]) => panel.open).map(([deviceId]) => deviceId),
      browser: Object.entries(state.devices).filter(([, panel]) => panel.active === 'browser').map(([deviceId]) => deviceId),
      layouts: Object.fromEntries(Object.entries(state.devices).filter(([, panel]) => panel.layout).map(([deviceId, panel]) => {
        const layout = panel.layout.mode === 'full' ? panel.layout.beforeFull : panel.layout;
        return [deviceId, { mode: layout.mode, rect: layout.rect }];
      })),
    }));
    storage?.setItem(SIDE_PANEL_WIDTH_KEY, String(state.width));
    return true;
  } catch { return false; }
}
