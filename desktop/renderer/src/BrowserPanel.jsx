import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import { avatarFor } from './avatars.js';
import { observeInNodeWindow } from './portalResizeObservers.js';
import { BrowserIcon } from '@phosphor-icons/react/dist/csr/Browser';
import { CircleNotchIcon } from '@phosphor-icons/react/dist/csr/CircleNotch';
import Tooltip from './Tooltip.jsx';

// Presentation only: approval identity and decisions remain owned by the runtime.
export function browserApprovalTitle(request, name) {
  if (request.source !== 'mcp' || request.server !== 'mousecrew_browser') return null;
  const prefix = ['mcp__mousecrew_browser__', 'mousecrew_browser_'].find(value => request.tool?.startsWith(value));
  if (!prefix) return null;
  const tool = request.tool.slice(prefix.length);
  if (tool === 'navigate') {
    let input = request.input;
    try { if (typeof input === 'string') input = JSON.parse(input); } catch { input = null; }
    try {
      const url = new URL(input?.url);
      if (['http:', 'https:'].includes(url.protocol)) return `${name}想打开 ${url.host}`;
    } catch { /* Truncated or invalid arguments still have a useful generic title. */ }
    return `${name}想打开网页`;
  }
  const labels = { back: '想返回上一页', click: '想点击网页上的元素', fill: '想填写网页内容', type: '想在网页中输入文字', press: '想在网页中按键', snapshot: '想读取网页', screenshot: '想截取网页', state: '想查看当前网页信息' };
  return labels[tool] ? `${name}${labels[tool]}` : null;
}

export function browserUrl(value) {
  const input = value.trim();
  if (!input) throw new Error('请填写网址。');
  let url;
  try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`); } catch { throw new Error('找不到这个网站，看看网址有没有打错。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请填写不含账号密码的 http 或 https 网址。');
  return url.href;
}

// Round inward and clip to the content viewport: native pixels must stay in the slot.
export function browserBounds(rect, width, height) {
  const x = Math.max(0, Math.ceil(rect.left)), y = Math.max(0, Math.ceil(rect.top));
  const right = Math.min(Math.floor(width), Math.floor(rect.right));
  const bottom = Math.min(Math.floor(height), Math.floor(rect.bottom));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

// Coalesce layout changes while IPC is in flight. Every new position is hidden first;
// an old setBounds response may never show a now-closed or obscured native view.
export function browserLayout(bridge, onError) {
  let desired = { visible: false, bounds: null }, key = '', revision = 0, completed = 0, running = false, disposed = false;
  async function flush() {
    if (running) return;
    running = true;
    try {
      while (completed !== revision) {
        const at = revision, target = desired;
        try {
          await bridge.hideBrowser();
          if (at !== revision) continue;
          if (target.visible && target.bounds) {
            await bridge.setBrowserBounds(target.bounds);
            if (at !== revision) continue;
            await bridge.showBrowser();
          }
          if (!disposed && at === revision) onError('');
        } catch (error) { if (!disposed && at === revision) onError(error.message || '浏览器布局同步失败，请重试。'); }
        completed = at;
      }
    } finally { running = false; }
  }
  function update(next, force = false) {
    if (disposed) return;
    const nextKey = JSON.stringify(next);
    if (!force && nextKey === key) return;
    key = nextKey; desired = next; revision++; void flush();
  }
  return { update, dispose() { disposed = true; desired = { visible: false, bounds: null }; revision++; void flush(); } };
}

export function BrowserOwner({ state, agents = {}, avatars = {}, onOpen }) {
  if (!state?.available || !state.owner) return null;
  const name = agents[state.owner]?.displayName || state.displayName || state.owner;
  const content = <><img src={avatars[state.owner] || avatarFor(state.owner, undefined, name)} alt="" /><span>{name}正在浏览{onOpen ? ' · 查看' : ''}</span></>;
  return onOpen ? <Tooltip><Button variant="secondary" size="compact" className="browser-owner browser-notice" onClick={onOpen} aria-label={`${name}正在浏览，展开查看`}>{content}</Button></Tooltip> : <Tooltip text={`${name}正在浏览`}><span className="browser-owner" role="status">{content}</span></Tooltip>;
}

function observeBrowserSlot(slot, measure) {
  return observeInNodeWindow(slot, view => {
    const host = slot.ownerDocument, cancelFrame = view.cancelAnimationFrame.bind(view), removeListener = view.removeEventListener.bind(view);
    let frame = null;
    const schedule = () => { if (frame === null) frame = view.requestAnimationFrame(() => { frame = null; measure(); }); };
    const resize = new view.ResizeObserver(schedule);
    resize.observe(host.documentElement);
    resize.observe(slot);
    const changes = new view.MutationObserver(schedule);
    changes.observe(host.getElementById('root') || host.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'class', 'style', 'hidden', 'aria-expanded'] });
    view.addEventListener('resize', schedule);
    host.addEventListener('visibilitychange', schedule);
    host.addEventListener('toggle', schedule, true);
    host.addEventListener('scroll', schedule, true);
    schedule();
    return () => {
      resize.disconnect(); changes.disconnect();
      if (frame !== null) cancelFrame(frame);
      removeListener('resize', schedule); host.removeEventListener('visibilitychange', schedule);
      host.removeEventListener('toggle', schedule, true); host.removeEventListener('scroll', schedule, true);
    };
  });
}

const REQUIRED = ['getBrowserState', 'showBrowser', 'hideBrowser', 'setBrowserBounds', 'navigateBrowser', 'goBackBrowser', 'reloadBrowser', 'stopBrowser', 'onBrowserState'];

export default function BrowserPanel({ bridge, state, stateError, actions, active, preview, layoutKey, owner, agents, avatars, hostWindow }) {
  const [address, setAddress] = useState(''), [layoutError, setLayoutError] = useState('');
  const supported = REQUIRED.every(method => typeof bridge?.[method] === 'function');
  const { notice, run, dismiss } = actions;
  const viewport = useRef(null);
  const current = useRef({ active, preview, url: state.url }), mounted = useRef(false), editing = useRef(false), addressUrl = useRef(null);
  current.current = { active, preview, url: state.url };
  const refresh = useRef(() => {});
  useEffect(() => {
    if (addressUrl.current !== state.url && !editing.current) setAddress(state.url === 'about:blank' ? '' : state.url || '');
    addressUrl.current = state.url;
  }, [state.url]);
  useEffect(() => {
    if (!supported) return undefined;
    mounted.current = true;
    const synchronizer = browserLayout(bridge, message => { if (mounted.current) setLayoutError(message); });
    const slot = viewport.current;
    let lastHost = slot.ownerDocument;
    const measure = (force = false) => {
      const document = slot.ownerDocument, window = document.defaultView;
      const blocked = [...document.querySelectorAll('dialog[open], [aria-modal="true"], :popover-open:not(.ui-tooltip), .popup, .choice-popover, .model-popover')]
        .some(node => node.getClientRects().length && window.getComputedStyle(node).visibility !== 'hidden');
      const bounds = browserBounds(slot.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      const visible = Boolean(current.current.active && !current.current.preview && /^https?:/.test(current.current.url) && bounds && !blocked && !document.hidden);
      synchronizer.update({ visible, bounds: visible ? bounds : null }, force || lastHost !== document);
      lastHost = document;
    };
    refresh.current = measure;
    const disconnect = observeBrowserSlot(slot, measure);
    measure();
    return () => {
      mounted.current = false; disconnect();
      refresh.current = () => {}; synchronizer.dispose();
    };
  }, [bridge, hostWindow, supported]);
  useEffect(() => { refresh.current(); }, [active, preview, state.url, layoutKey]);
  // The slot is always mounted, including when collapsed, so its observer survives reopening.
  const page = /^https?:/.test(state.url);
  const fault = !supported ? '当前 App 尚不支持内置浏览器，请更新 App。' : stateError || layoutError;
  return <section hidden={!active} className="browser-content" aria-label="内置浏览器">
      <form className="browser-addressbar" onSubmit={event => { event.preventDefault(); if (supported) void run(() => bridge.navigateBrowser(browserUrl(address))); }}>
        <Tooltip text="后退"><IconButton type="button" aria-label="网页后退" disabled={!supported || !state.canGoBack} onClick={() => run(() => bridge.goBackBrowser())}><Icon name="back" size={15} /></IconButton></Tooltip>
        <Tooltip><IconButton type="button" aria-label={state.loading ? '停止载入' : '刷新'} disabled={!supported || (!state.loading && !page)} onClick={() => run(() => state.loading ? bridge.stopBrowser() : bridge.reloadBrowser())}><Icon name={state.loading ? 'close' : 'forge'} size={14} /></IconButton></Tooltip>
        <div className="browser-address-input">{state.loading && <CircleNotchIcon className="browser-spinner" size={14} aria-hidden="true" />}<input aria-label="网址" value={address} placeholder="输入网址" autoComplete="off" spellCheck={false} onFocus={() => { editing.current = true; dismiss(); }} onPointerDown={dismiss} onBlur={() => { editing.current = false; }} onChange={event => { dismiss(); setAddress(event.target.value); }} /></div>
        <BrowserOwner state={owner} agents={agents} avatars={avatars} />
      </form>
      {notice && <div className="browser-float"><ErrorState as="p">{notice}</ErrorState></div>}
      {fault && <div className="browser-read-feedback"><ErrorState as="span">{fault}</ErrorState>{supported && !stateError && layoutError && <Button size="compact" onClick={() => refresh.current(true)}>重新同步</Button>}</div>}
      <div ref={viewport} className="browser-viewport">{preview?.image && <img className="browser-drag-preview" src={preview.image} alt="" />}{!state.loading && (!state.url || state.url === 'about:blank') && <div className="browser-start"><EmptyState as="div"><BrowserIcon size={29} weight="thin" aria-hidden="true" /><p>从一个网址开始</p><p>在上方输入网址，就能在这里浏览。</p></EmptyState></div>}</div>
    </section>;
}
