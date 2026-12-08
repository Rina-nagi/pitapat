import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceHarness, flush } from './device-harness.mjs';

const GROUP_DOWN = '设备连接断开了，正在重新连接。', WINDOW_DOWN = '窗口连接断开了，正在重新连接。';
const text = node => node === undefined ? '' : typeof node === 'string' ? node : [node.props?.children].flat(Infinity).map(child => typeof child === 'object' && child ? text(child) : String(child ?? '')).join('');

async function noticeHarness() {
  const h = await deviceHarness(); await h.choose('A');
  const notice = () => text(h.nodes('A').find(node => node.props.className === 'live-notice'));
  const write = value => {
    h.nodes('A').find(node => node.type.name === 'ConnectionMenu').props.onSelect('A'); h.nodes('A');
    h.nodes('A').find(node => node.type.name === 'DevicePage').props.setNotice(value);
  };
  const group = async (state, detail) => { h.streams.get('A:/api/group/events').onState(state, detail); await flush(); };
  const feed = () => h.streams.get('A:/api/agents/events');
  const windowDown = async detail => { feed().onState('reconnecting', detail); await flush(); };
  const windowUp = async () => { feed().onEvent({ type: 'hello', server: 'fixture-A', seq: 0, reset: false }, '0'); await flush(); };
  const device = async detail => h.roster(['A', 'B'].map(id => ({ id, name: id, kind: 'ssh', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'], ...(id === 'A' && detail ? { detail } : {}) })));
  return { h, notice, write, group, windowDown, windowUp, device };
}

test('群通道断开带原因提示中文、连上撤掉；断开后别处又写了提示，连上不撤那句', async t => {
  const n = await noticeHarness(); t.after(n.h.close);
  await n.group('reconnecting', 'socket closed');
  assert.match(n.notice(), new RegExp(GROUP_DOWN));
  await n.group('connected');
  assert.equal(n.notice(), '');
  await n.group('reconnecting', 'socket closed again');
  n.write('先停下后台任务，再撤回。');
  await n.group('connected');
  assert.match(n.notice(), /先停下后台任务，再撤回。/);
});

test('三个写入方只撤自己最后写的那句：窗口通道重连不清掉设备状态的归属，群通道连上不撤窗口通道那句', async t => {
  const n = await noticeHarness(); t.after(n.h.close);
  await n.device('这台设备的后台版本太旧');
  assert.match(n.notice(), /这台设备的后台版本太旧/);
  await n.windowDown(); await n.windowUp();
  await n.device(null);
  assert.equal(n.notice(), '');
  await n.group('reconnecting', 'socket closed');
  await n.windowDown('feed closed');
  assert.match(n.notice(), new RegExp(WINDOW_DOWN));
  await n.group('connected');
  assert.match(n.notice(), new RegExp(WINDOW_DOWN));
  await n.windowUp();
  assert.equal(n.notice(), '');
});
