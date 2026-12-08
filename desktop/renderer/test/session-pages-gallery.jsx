import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import SessionHistoryDialog from '../src/SessionHistoryDialog.jsx';
import MobileHistory from '../mobile/MobileHistory.jsx';
import MobileApp from '../mobile/MobileApp.jsx';
import { useSubmit } from '../src/useSubmit.js';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import UsageDetails from '../src/UsageDetails.jsx';
import '../src/theme.css';
import '../src/typography.css';
import '../src/device-page.css';
import '../mobile/mobile.css';
import '../mobile/mobile-window.css';
import '../mobile/mobile-dashboard.css';
import '../mobile/mobile-controls.css';
import '../mobile/page-transition.css';

const settings = new URLSearchParams(location.search);
const kind = settings.get('kind'), baseline = settings.has('baseline');
const sessions = Array.from({ length: 120 }, (_, i) => ({
  localSessionId: `local-${i}`, sessionId: `cli-${i}`, runner: 'pi',
  title: i === 53 ? `记录 ${i + 1} · ${'这一段的长题目'.repeat(10)}${'LongWord'.repeat(12)}` : `记录 ${i + 1}`,
  lastActiveAt: '2026-11-20T20:00:00Z',
}));
const state = window.pagesFixture = { calls: [], fail: true };
async function api(route, { signal } = {}) {
  const url = new URL(route, location.href), q = url.searchParams.get('q') || '', cursor = url.searchParams.get('cursor');
  state.calls.push({ q, cursor });
  if (baseline) return { sessions, currentLocalSessionId: 'local-53' };
  if (kind === 'desktop' && cursor === '50' && !q && state.fail) {
    state.fail = false;
    throw Object.assign(new Error('invalid cursor'), { code: 'invalid_cursor' });
  }
  const rows = q === '旧词' || q === '稀疏' ? (cursor ? [sessions[80]] : []) : q === '新词' ? [sessions[119]] : sessions;
  const offset = q ? 0 : Number(cursor), next = q === '旧词' || q === '稀疏' ? (cursor ? null : 'continue')
    : q || offset + 50 >= sessions.length ? null : String(offset + 50);
  const reply = { sessions: rows.slice(offset, offset + 50), currentLocalSessionId: 'local-53', total: sessions.length, nextCursor: next };
  if (q === '旧词' && cursor) return new Promise(resolve => { state.finishOld = () => resolve(reply); state.oldSignal = signal; });
  return reply;
}
const crew = { api, rooms: { sample: {} }, agents: { sample: { state: 'idle', runner: 'pi' } }, changeSession: async () => true,
  ...(baseline ? { sessions: { sample: { sessions, currentLocalSessionId: 'local-53' } } } : {}),
};
function HistoryActions() {
  const [room, setRoom] = useState({}), [version, setVersion] = useState(0);
  const [completed, setCompleted] = useState(0);
  state.setRoom = setRoom;
  state.empty = () => { state.noRows = true; setVersion(1); };
  state.completed = completed;
  const actions = { ...crew, rooms: { sample: room }, api: readActions, changeSession: (id, session) => {
    (state.changes ||= []).push([id, session === undefined ? 'new-session' : session]);
    return new Promise(resolve => { state.finishChange = resolve; });
  } };
  const submit = useSubmit();
  const change = session => submit.run(() => actions.changeSession('sample', session), {
    onSuccess: changed => { if (changed) setCompleted(n => n + 1); },
  });
  return <div className="mobile-shell"><MobileHistory key={version} crew={actions} selected="sample" connected onChangeSession={change} switching={submit.pending} /></div>;
}
async function readActions(route) {
  const cursor = new URL(route, location.href).searchParams.get('cursor');
  state.calls.push(cursor);
  return { currentLocalSessionId: 'current', nextCursor: !state.noRows && cursor === null ? 'more' : null, sessions: state.noRows ? [] : (
    cursor === null ? [{ localSessionId: 'current', sessionId: 'first', runner: 'pi' }, { sessionId: 'no-local', runner: 'pi' },
      { localSessionId: 'claude', sessionId: 'wrong-runner', runner: 'claude' }] : [{ localSessionId: 'other', sessionId: 'second', title: 'Other title', runner: 'pi' }]
  ).map(row => ({ ...row, lastActiveAt: 1 })) };
}
const seat = { displayName: '合成小机', runner: 'pi', workspace: 'desk' };
const fakeDeviceReplies = {
  '/healthz': { capabilities: [] }, '/api/group/history': { messages: [] }, '/api/orders/meta/states': { states: [] }, '/api/orders': { orders: [], nextCursor: null },
  '/api/meetings': { meetings: [] }, '/api/meeting-requests': { requests: [] }, '/api/meeting-requests/resolved': { requests: [] },
  '/api/agents/status': { sample: { state: 'idle', runner: 'pi', transport: 'local' } }, '/api/agents/sample/seat': seat,
  '/api/workspaces': { workspaces: [{ id: 'desk', displayName: '桌面', windows: ['sample'] }] },
  '/api/profile': { name: '合成用户', version: '1', avatarRevision: null }, '/api/agent/sample/history': { messages: [], older: null },
  '/api/agents/sample/rounds': { rounds: [] }, '/api/group-names': { app: null, home: null },
};
function mobileSource() {
  const origin = 'http://127.0.0.1:7766';
  window.fetch = async (address, options = {}) => {
    const url = new URL(address);
    if (url.origin !== origin) throw new Error(`Unexpected test destination ${url.origin}`);
    if (options.headers?.Accept === 'text/event-stream') {
      return new Response(new ReadableStream({ start(controller) {
        options.signal.addEventListener('abort', () => controller.close(), { once: true });
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/api/agents/sample/sessions') {
      if (options.signal) return Response.json(await api(url.pathname + url.search, options));
      if (!state.holdLegacy || state.finishLegacy) return Response.json({ sessions: [], nextCursor: null });
      return new Promise(resolve => { state.finishLegacy = () => resolve(Response.json({ sessions: [{ ...sessions[0], title: '旧请求晚回' }] })); });
    }
    if (url.pathname.endsWith('/avatar')) return new Response(null, { status: 404 });
    return Response.json(fakeDeviceReplies[url.pathname] || {});
  };
  return { ...mobileSourceFixture(), localBridge: () => null, connection: async () => ({ baseUrl: origin, token: 'synthetic-fixture' }) };
}
const usageRow = { ts: '2026-11-20T20:00:00Z', agent: 'sample', model: '合成模型', input: 100, output: 50, cacheRead: 50, listPriceUsd: 0.5 };
function Usage() {
  const [done, setDone] = useState(false);
  return <section className="device-page device-usage"><h2>用量明细</h2><UsageDetails enabled loading={false} agents={{ sample: { displayName: '合成小机' } }}
    data={{ rows: Array(15).fill(usageRow), total: usageRow, nextCursor: done ? null : 17 }}
    onMore={() => { state.usageRequested = true; setDone(true); }} /></section>;
}
const noop = () => {};
createRoot(document.getElementById('root')).render(kind === 'actions' ? <HistoryActions /> : kind === 'mobile'
  ? baseline ? <div className="mobile-shell"><MobileHistory crew={crew} selected="sample" connected onChangeSession={noop} switching={false} /></div> : <MobileApp source={mobileSource()} />
  : kind === 'usage' ? <Usage /> : <SessionHistoryDialog api={api} windowId="sample" runner="pi" onSwitch={noop} onClose={noop} />);
