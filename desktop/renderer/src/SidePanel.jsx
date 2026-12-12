import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Button from './Button.jsx';
import SidePanelTabs from './SidePanelTabs.jsx';
import SidePanelActions from './SidePanelActions.jsx';
import BrowserPanel from './BrowserPanel.jsx';
import FileTabContent, { FileTabIdle } from './FileTabContent.jsx';
import BackgroundTaskDetail from './BackgroundTaskDetail.jsx';
import {
  closePanelTab,
  devicePanel,
  emptySidePanelState,
  markFileTabPersistable,
  openFileTab,
  openTaskTab,
  panelLayout,
  readSidePanelState,
  recentPanelTabs,
  retainTaskScope,
  selectBrowserTab,
  selectPanelTab,
  setPanelMode,
  setPanelOpen,
  setPanelPopout,
  setPanelRect,
  setPanelWidth,
  writeSidePanelState,
} from './sidePanelTabs.js';
import { clampPanelRect, dividerAria, dividerKeyWidth, dockedPanelRect, movePanelRect, panelArea, resizePanelRect } from './sidePanelLayout.js';
import useBrowserDivider from './useBrowserDivider.js';
import { movePortal } from './portalResizeObservers.js';
import { createBrowserStateReader } from './browserStateReader.js';
import useBrowserState from './useBrowserState.js';
import { useBrowserActions } from './browserActions.js';
import { DotsSixVerticalIcon } from '@phosphor-icons/react/dist/csr/DotsSixVertical';
import Tooltip from './Tooltip.jsx';
import './side-panel.css';

const listeners = new Set(), handlers = new Map();
let sharedState;
const storage = () => { try { return globalThis.localStorage; } catch { return undefined; } };
const snapshot = () => sharedState ||= readSidePanelState(storage());
function update(change) {
  const result = change(snapshot()), next = result?.state || result || emptySidePanelState();
  if (next !== sharedState) { sharedState = next; writeSidePanelState(storage(), sharedState); listeners.forEach(listener => listener(sharedState)); }
  return result?.state ? result : { state: next };
}
export function subscribeSidePanel(listener) { listeners.add(listener); return () => listeners.delete(listener); }

export function sidePanelWidth() {
  return snapshot().width;
}

export function sidePanelIsOpen(deviceId) {
  return devicePanel(snapshot(), deviceId).open;
}

export function setSidePanelVisible(deviceId, open) {
  update(state => setPanelOpen(state, deviceId, open));
}

export function openBrowserInSidePanel(deviceId) {
  update(state => selectBrowserTab(state, deviceId));
  handlers.get(deviceId)?.activate();
}

export function browseInSidePanel(deviceId, start) {
  openBrowserInSidePanel(deviceId);
  return handlers.get(deviceId)?.browse(start);
}

export function openFileInSidePanel(value) {
  const opened = update(state => openFileTab(state, value)), handle = handlers.get(opened.tab.deviceId);
  handle?.activate();
  if (opened.evicted) handle?.notify(`已移除最久没看的 ${opened.evicted.name}`);
  return { ok: true, tab: { deviceId: opened.tab.deviceId, location: opened.tab.location, path: opened.tab.path, line: opened.tab.line }, evicted: opened.evicted?.name || null };
}

export function openBackgroundTaskInSidePanel(value) {
  update(state => openTaskTab(state, value));
  handlers.get(value.deviceId)?.activate();
}

if (typeof globalThis.window !== 'undefined') globalThis.window.openFileInSidePanel = openFileInSidePanel;

export default function SidePanel({ client, bridge, owner, agents, avatars, active, narrow, room, onOpenChange, onActivate, onRetryDevice, layoutKey, taskScope, taskRoom, taskDisconnected, taskDisabled, onTaskSend }) {
  const deviceId = client.deviceId;
  const [state, setState] = useState(snapshot), [notice, setNotice] = useState('');
  const [area, setArea] = useState(null), [preview, setPreview] = useState(null);
  const remoteDevice = client.device()?.kind === 'ssh';
  const panel = devicePanel(retainTaskScope(state, deviceId, taskScope), deviceId), browserAvailable = !remoteDevice && typeof bridge?.navigateBrowser === 'function';
  const layout = panelLayout(state, deviceId);
  const activeTab = panel.active === 'browser' && browserAvailable ? 'browser' : panel.tabs.find(tab => tab.key === panel.active)?.key || recentPanelTabs(panel).at(-1)?.key || (browserAvailable ? 'browser' : null);
  const tabs = panel.tabs.map(tab => {
    if (tab.type !== 'task') return tab;
    const recent = taskRoom?.messages?.findLast(message => message.backgroundTask?.taskId === tab.task.taskId && message.backgroundTask?.sessionId === tab.task.sessionId)?.backgroundTask;
    const live = tab.task.sessionId === taskRoom?.backgroundTasks?.sessionId ? taskRoom.backgroundTasks.tasks?.find(task => task.taskId === tab.task.taskId) : null;
    return { ...tab, task: { ...tab.task, ...recent, ...live }, activeTask: live };
  });
  const selectedTab = tabs.find(tab => tab.key === activeTab), selectedFile = selectedTab?.type === 'file' ? selectedTab : null;
  const panelNode = useRef(null), dragging = useRef(null), reading = useRef(new Map()), measuredArea = useRef(null);
  const anchor = useRef(null), [portal, setPortal] = useState(null), browser = useBrowserState(browserAvailable ? bridge : null, portal?.ownerDocument.defaultView), browserActions = useBrowserActions(browser.state.loading);
  const divide = useBrowserDivider({ room, width: state.width, onWidth: (width, roomWidth) => update(value => setPanelWidth(value, width, roomWidth)) });
  const popoutAction = action => Promise.resolve().then(action).then(result => {
    if (!result.ok) setNotice(result.error.message);
  }).catch(error => setNotice(error.message || '浏览区操作没有完成，请重试。'));
  useLayoutEffect(() => {
    const node = document.createElement('div'); node.className = 'side-panel-portal';
    anchor.current.append(node); setPortal(node);
    return () => node.remove();
  }, []);
  const finish = event => {
    const drag = dragging.current;
    dragging.current = null; setPreview(null);
    if (drag) {
      if (event?.type === 'pointerup' && drag.moved && drag.edge === 'move' && event.clientX >= drag.area.right - 24) update(value => setPanelMode(value, deviceId, 'docked'));
      if (drag.target.hasPointerCapture?.(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
    }
  };
  const finishRef = useRef(finish); finishRef.current = finish;
  useEffect(() => subscribeSidePanel(setState), []);
  useEffect(() => { update(value => retainTaskScope(value, deviceId, taskScope)); }, [deviceId, taskScope]);
  useEffect(() => { onOpenChange(panel.open); }, [panel.open, onOpenChange]);
  useEffect(() => {
    if (!portal || !browserAvailable || typeof bridge.getBrowserPopoutState !== 'function') return undefined;
    const reader = createBrowserStateReader(deviceId, async () => {
      const result = await bridge.getBrowserPopoutState();
      if (!result.ok) throw result.error;
      return result.value;
    }, value => {
      if (!value.open && portal.ownerDocument !== document) movePortal(portal, anchor.current);
      update(current => setPanelPopout(current, deviceId, value.open));
    }, error => setNotice(error.message));
    const unsubscribe = bridge.onBrowserPopoutState(reader.receive);
    const returning = bridge.onBrowserPopoutReturn(({ id }) => {
      movePortal(portal, anchor.current);
      void popoutAction(() => bridge.finishBrowserPopoutReturn(id));
    });
    void reader.start();
    return () => { reader.dispose(); unsubscribe(); returning(); };
  }, [bridge, browserAvailable, deviceId, portal]);
  useEffect(() => {
    const handle = { activate: () => { finishRef.current(); onActivate(); if (devicePanel(snapshot(), deviceId).popout) void popoutAction(() => bridge.focusBrowserPopout()); }, notify: setNotice, browse: browserActions.run };
    handlers.set(deviceId, handle);
    return () => { if (handlers.get(deviceId) === handle) handlers.delete(deviceId); };
  }, [deviceId, onActivate, bridge]);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const end = event => finishRef.current(event), key = event => { if (event.key === 'Escape') end(); };
    window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end); window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end); window.removeEventListener('keydown', key); end();
    };
  }, []);
  useEffect(() => { finishRef.current(); divide.end(); }, [active, deviceId, taskScope, activeTab, panel.open, divide.end]);
  useEffect(() => {
    const workspace = anchor.current?.parentElement;
    if (!workspace || !active || !panel.open || panel.popout) return undefined;
    const inputSelector = '.composer-stack, .desktop-private-attachments .attachment-list, .board-composer, .conversation-footer';
    const measure = () => {
      const bounds = workspace.getBoundingClientRect();
      const inputs = [...workspace.querySelectorAll(inputSelector)].filter(node => node.getClientRects().length);
      const inputTop = Math.min(bounds.bottom, ...inputs.map(node => node.getBoundingClientRect().top));
      const next = panelArea(bounds, inputTop, narrow);
      if (!measuredArea.current || ['left', 'top', 'right', 'bottom'].some(key => measuredArea.current[key] !== next[key])) {
        finishRef.current(); measuredArea.current = next; setArea(next);
      }
      const current = panelLayout(snapshot(), deviceId);
      if (current.mode === 'floating' && current.rect) update(value => setPanelRect(value, deviceId, clampPanelRect(current.rect, next)));
    };
    const resize = () => { finishRef.current(); measure(); };
    const observer = new ResizeObserver(measure), conversation = workspace.querySelector('.conversation-pane');
    let observedInputs = [];
    const observeInputs = () => {
      const inputs = [...workspace.querySelectorAll(inputSelector)];
      if (inputs.length === observedInputs.length && inputs.every((node, index) => node === observedInputs[index])) return;
      for (const node of observedInputs) if (!inputs.includes(node)) observer.unobserve(node);
      for (const node of inputs) if (!observedInputs.includes(node)) observer.observe(node, { box: 'border-box' });
      observedInputs = inputs; measure();
    };
    observer.observe(workspace);
    const replacements = new MutationObserver(observeInputs);
    if (conversation) { observer.observe(conversation); replacements.observe(conversation, { childList: true, subtree: true }); }
    observeInputs(); window.addEventListener('resize', resize); measure();
    return () => { replacements.disconnect(); observer.disconnect(); window.removeEventListener('resize', resize); finishRef.current(); };
  }, [active, panel.open, panel.popout, narrow, deviceId, layoutKey]);
  useEffect(() => {
    const openTabs = Object.entries(state.devices).flatMap(([id, value]) => id === deviceId ? tabs : value.tabs);
    for (const key of reading.current.keys()) if (!openTabs.some(tab => key === (tab.type === 'file' ? tab.key : `${tab.key}:${tab.task.runId}`))) reading.current.delete(key);
  }, [state.devices, deviceId, taskRoom]);
  const readingKey = selectedTab ? selectedFile ? selectedFile.key : `${selectedTab.key}:${selectedTab.task.runId}` : null;
  if (readingKey && (!reading.current.has(readingKey) || (selectedFile && reading.current.get(readingKey).requestId !== selectedFile.requestId))) reading.current.set(readingKey, {
    requestId: selectedFile?.requestId,
    htmlMode: reading.current.get(readingKey)?.htmlMode,
    formatted: reading.current.get(readingKey)?.formatted,
  });
  const chooseTab = key => { finish(); update(value => selectPanelTab(value, deviceId, key)); };
  const closeTab = key => { finish(); update(value => closePanelTab(value, deviceId, key)); };
  const markPersistable = (key, value) => update(current => markFileTabPersistable(current, deviceId, key, value));
  const mode = value => { finish(); update(current => setPanelMode(current, deviceId, value)); };
  const popout = () => {
    finish();
    if (typeof bridge.getBrowserPopoutState !== 'function') { setNotice('当前 App 尚不支持弹出浏览区，请更新 App。'); return; }
    const child = window.open('about:blank', 'mousecrew-browser-popout');
    if (!child) {
      bridge.getBrowserPopoutState().then(result => { if (!result.ok || !result.value.open) setNotice(result.error?.message || '浏览区没有弹出，请重试。'); }).catch(error => setNotice(error.message));
      return;
    }
    const target = child.document;
    target.title = '浏览区'; target.documentElement.className = document.documentElement.className;
    target.body.className = 'browser-popout-root';
    for (const source of document.querySelectorAll('link[rel="stylesheet"], style')) {
      const copy = target.importNode(source, true);
      if (source.tagName === 'LINK') copy.href = source.href;
      else copy.nonce = source.nonce;
      target.head.append(copy);
    }
    movePortal(portal, target.body);
    void popoutAction(() => bridge.focusBrowserPopout());
  };
  const recall = () => { finish(); void popoutAction(() => bridge.recallBrowserPopout()); };
  const begin = (event, edge) => {
    if (event.button !== 0 || panel.popout || layout.mode === 'full' || !area || (edge === 'move' && event.target.closest('button'))) return;
    event.preventDefault(); finish();
    const bounds = panelNode.current.getBoundingClientRect();
    const drag = { target: event.currentTarget, pointerId: event.pointerId, x: event.clientX, y: event.clientY, edge, area, moved: false, rect: clampPanelRect({ x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height }, area) };
    dragging.current = drag;
    if (browserAvailable && activeTab === 'browser') {
      try {
        bridge.captureBrowserPreview().then(result => { if (dragging.current === drag && result.ok) setPreview({ image: result.value }); }).catch(() => {});
      } catch {}
    }
    setPreview({ image: null });
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = event => {
    const drag = dragging.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    const rect = drag.edge === 'move' ? movePanelRect(drag.rect, dx, dy, drag.area) : resizePanelRect(drag.rect, drag.edge, dx, dy, drag.area);
    update(value => setPanelRect(setPanelMode(value, deviceId, 'floating'), deviceId, rect));
  };
  const floating = layout.mode === 'floating', full = layout.mode === 'full', overlay = floating && !full;
  const rect = area && (floating ? clampPanelRect(layout.rect || dockedPanelRect(area, 640), area) : dockedPanelRect(area, state.width));
  const style = !panel.popout && overlay && rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined;
  const content = <>
    <div ref={divide.divider} hidden={!panel.open || panel.popout || floating || full} className="side-panel-divider" role="separator" tabIndex={0} aria-label="调整右栏宽度" aria-orientation="vertical" {...dividerAria(state.width, room.current?.clientWidth)}
      {...divide.handlers}
      onKeyDown={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); update(value => setPanelWidth(value, dividerKeyWidth(event.key, value.width), room.current?.clientWidth)); } }} />
    <aside ref={panelNode} hidden={!panel.open && !panel.popout} className={`side-panel${panel.popout ? ' is-popout' : `${overlay ? ' is-overlay' : ''}${floating ? ' is-floating' : ''}${full ? ' is-full' : ''}${floating || full ? '' : ' is-docked'}`}`} aria-label="浏览器和最近文件" style={style}>
      <header className="side-panel-titlebar" onPointerDown={event => begin(event, 'move')} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
        <Tooltip text="按住拖动浏览区"><span className="side-panel-grip"><DotsSixVerticalIcon size={14} weight="bold" aria-hidden="true" /></span></Tooltip>
        <SidePanelTabs remoteDevice={remoteDevice} browserAvailable={browserAvailable} browserPage={browser.state.title || (/^https?:/.test(browser.state.url) ? browser.state.url : '')} activeTab={activeTab} tabs={tabs} onOpenBrowser={() => openBrowserInSidePanel(deviceId)} onChooseTab={chooseTab} onCloseTab={closeTab} />
        <SidePanelActions popout={panel.popout} floating={floating} full={full} canPopout={browserAvailable} onRecall={recall} onMode={mode} onPopout={popout} onHide={() => { finish(); setSidePanelVisible(deviceId, false); }} />
      </header>
      <div className="side-panel-content">
        {browserAvailable && <BrowserPanel bridge={bridge} state={browser.state} stateError={browser.error} actions={browserActions} owner={owner} agents={agents} avatars={avatars} hostWindow={portal?.ownerDocument.defaultView} active={(active || panel.popout) && (panel.open || panel.popout) && activeTab === 'browser' && !divide.resizing} preview={preview} layoutKey={`${layoutKey}:${state.width}:${activeTab}:${layout.mode}:${Boolean(panel.popout)}`} />}
        {selectedFile && activeTab === selectedFile.key && <FileTabContent key={selectedFile.key} tab={selectedFile} readingPosition={reading.current.get(readingKey)} client={client} connected={client.device()?.state === 'ready' && client.device()?.enabled !== false} capabilities={client.device()?.capabilities || []} onClose={() => closeTab(selectedFile.key)} onOpenFile={openFileInSidePanel} onPersistable={markPersistable} onRetryDevice={onRetryDevice} />}
        {selectedTab?.type === 'task' && <BackgroundTaskDetail key={`${selectedTab.key}:${selectedTab.task.runId}`} readingPosition={reading.current.get(readingKey)} api={client.api} windowId={selectedTab.windowId} task={selectedTab.task} activeTask={selectedTab.activeTask} disconnected={taskDisconnected} disabled={taskDisabled} onSend={text => onTaskSend(selectedTab.windowId, text)} />}
        {!activeTab && <FileTabIdle />}
      </div>
      {floating && !panel.popout && ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'].map(edge => <div key={edge} className={`side-panel-resize edge-${edge}`} role="separator" aria-label={`调整浏览区 ${edge}`} tabIndex={0} onPointerDown={event => begin(event, edge)} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={event => {
        if (!area || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault(); update(value => setPanelRect(value, deviceId, resizePanelRect(rect, edge, event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0, event.key === 'ArrowUp' ? -16 : event.key === 'ArrowDown' ? 16 : 0, area)));
      }} />)}
      {notice && <p className="side-panel-toast" role="status">{notice}</p>}
    </aside>
  </>;
  return <>
    <div ref={anchor} className="side-panel-anchor">{portal && createPortal(content, portal)}</div>
    {panel.popout && <div className="side-panel-placeholder" hidden={!panel.open}><span>已弹出 ·</span><Button variant="link" size="compact" className="side-panel-placeholder-recall" onClick={recall}>收回</Button></div>}
  </>;
}
