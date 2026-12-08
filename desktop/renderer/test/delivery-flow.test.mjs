import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { testElectron } from './test-electron.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const entry = `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import DeliveryFlowSettings from './src/DeliveryFlowSettings.jsx';
import InspectorOrders from './src/InspectorOrders.jsx';
import Inspector from './src/Inspector.jsx';
import useOrderNotifications from './src/useOrderNotifications.js';
import MobileCrewHeader from './mobile/MobileCrewHeader.jsx';
const workspaces = [{ id: 'architect', displayName: '主鼠', windows: ['developer'] }, { id: 'auditor', displayName: '审计', windows: [] }];
const cells = value => Object.fromEntries(Object.entries(value).map(([key, who]) => [key, { who }]));
const userFlow = cells({ review: 'user', merge: 'main', after_merge: 'main' });
const state = { flow: { default: null, projects: {} }, requests: [], readFailure: false, writeFailure: false, stale: false, held: null,
  detailFailure: false, holdDetail: false, detailReads: 0, notifications: [], shownNotices: [], notificationErrors: [],
  order: { id: 'APP-1', title: '验收示例', assignee: 'developer', status: 'submitted', audit_revision: 1, delivery_flow: userFlow, description: '核对真实入口', plan: [{ text: '保留原计划', done: false }], timeline: [{ status: 'submitted', comment: '本版交付说明' }], logs: [] } };
const api = async (route, options = {}) => {
  state.requests.push({ route, method: options.method || 'GET', body: options.body });
  if (state.held && options.method) await new Promise(resolve => { state.release = () => { state.held = null; resolve(); }; });
  if (options.method && state.writeFailure) throw TypeError('Failed to fetch');
  if (route === '/api/projects') return [{ id: 'project', name: '示例项目' }];
  if (route === '/api/threads') return [];
  if (route === '/api/asks') return { asks: [] };
  if (route === '/api/user-notifications') return { notifications: structuredClone(state.notifications) };
  if (route === '/api/delivery-flow') { if (state.readFailure) throw Error('暂时断开'); return structuredClone(state.flow); }
  if (route === '/api/main-agent/delivery-flow') {
    const { project, clear, ...value } = options.body;
    if (project) { if (clear) delete state.flow.projects[project]; else state.flow.projects[project] = cells(value); }
    else state.flow.default = cells(value);
    return {};
  }
  if (route.startsWith('/api/orders?')) return { orders: [structuredClone(state.order)], nextCursor: null };
  if (route === '/api/orders/meta/states') return { states: ['submitted', 'auditing', 'accepted', 'closed'] };
  if (route === '/api/orders/APP-1/accept') { state.order.status = 'auditing'; return { order: structuredClone(state.order) }; }
  if (route === '/api/orders/APP-1/transition') {
    if (state.stale) { const error = Error('you reviewed revision 1; the current revision is 2'); state.order.audit_revision = 2; throw error; }
    state.order.status = options.body.to_status;
    state.order.timeline.push({ status: state.order.status, actor: 'user', comment: options.body.comment, ts: '2026-01-01T01:00:00Z' });
    return {};
  }
  if (route === '/api/main-agent/orders/APP-1/flow') { state.order.delivery_flow = cells(options.body); return {}; }
  if (route === '/api/orders/APP-1?full=1') {
    state.detailReads++;
    if (state.holdDetail) await new Promise(resolve => { state.releaseDetail = () => { state.holdDetail = false; state.releaseDetail = null; resolve(); }; });
    if (state.detailFailure) throw Error('first read failed');
  }
  if (route.startsWith('/api/orders/APP-1')) return structuredClone(state.order);
  throw Error('Unexpected fixture route: ' + route);
};
const listeners = new Set(), client = { api, device: () => ({ kind: 'local', state: 'ready' }), bridge: { focusMainWindow() {} }, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
window.Notification = class { constructor(title, options) { this.title = title; this.options = options; state.shownNotices.push(this); } close() { this.closed = true; this.onclose?.(); } };
function NotificationNavigation() {
  const [open, setOpen] = useState(false);
  const { request, consume } = useOrderNotifications({ client, agents: {}, onOpen() {}, onError: message => state.notificationErrors.push(message), onReveal: () => setOpen(true) });
  return <><button id="open-inspector" onClick={() => setOpen(true)}>手动打开侧栏</button><Inspector api={api} client={client} open={open} connected workspaces={workspaces} agents={{}} orderRequest={request} onOrderRequestOpened={consume} onClose={() => setOpen(false)} providers={[]} /></>;
}
const root = createRoot(document.getElementById('root'));
window.flowTest = { state, notify() {
  state.notifications = [{ id: 'review:APP-1:' + state.shownNotices.length, kind: 'approval', windowId: null, orderId: 'APP-1', title: 'APP-1 等你验收', body: '查看这一版', closed: false, revision: 1 }];
  listeners.forEach(listener => listener());
}, show(view, connected = true) {
  root.render(view === 'notifications' ? <NotificationNavigation /> : view === 'settings' ? <DeliveryFlowSettings key={view} api={api} workspaces={workspaces} disabled={!connected} /> : view === 'crew' ?
    <MobileCrewHeader name="工单群" crew={{ ordersReady: true, orders: [state.order], agents: {}, rooms: {}, avatars: {} }} connected={connected} /> :
    <InspectorOrders key={view} api={api} workspaces={workspaces} agents={{ developer: { displayName: '开发鼠' } }} open connected={connected} providers={[]} />);
} };
window.flowTest.show('settings');`;

const driver = `const { app, BrowserWindow, dialog } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
app.setPath('home', process.env.HOME); app.setPath('appData', path.join(process.env.HOME, 'app-data')); app.setPath('userData', path.join(process.env.HOME, 'user-data'));
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
dialog.showSaveDialog = async () => ({ canceled: true });
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const errors = [];
  win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  const js = source => win.webContents.executeJavaScript(source, true).catch(error => { throw Error(source + '\\n' + errors.join('\\n') + '\\n' + error.message); });
  const until = async source => { const end = Date.now() + 5000; while (Date.now() < end) { if (await js(source)) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw Error('Waiting for: ' + source); };
  const click = text => js('(()=>{const button=[...document.querySelectorAll("button")].filter(node=>node.textContent.trim()===' + JSON.stringify(text) + ').at(-1);if(!button||button.disabled)throw Error("Missing enabled button: "+' + JSON.stringify(text) + ');button.click();return true})()');
  const text = () => js('document.body.innerText');
  const input = (selector, value) => js('(()=>{const node=document.querySelector(' + JSON.stringify(selector) + ');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),"value").set.call(node,' + JSON.stringify(value) + ');node.dispatchEvent(new Event(node.tagName==="SELECT"?"change":"input",{bubbles:true}));return true})()');
  await win.loadFile(path.join(__dirname, 'index.html'));
  await until('document.querySelectorAll(".delivery-flow-fields select").length===3');
  assert.match(await text(), /头一回派单/);
  await click('你自己把关'); await until('document.querySelector(".delivery-flow-fields select").value==="user"');
  await js('flowTest.state.held=true;true');
  await js('[...document.querySelectorAll("button")].find(node=>node.textContent==="保存默认").click();[...document.querySelectorAll("button")].find(node=>node.textContent==="保存默认").click();true');
  await until('typeof flowTest.state.release==="function"');
  assert.equal(await js('flowTest.state.requests.filter(row=>row.method==="PUT").length'), 1);
  await js('flowTest.state.release();true');
  await until('document.querySelectorAll(".delivery-flow-fields select")[0].value==="user" && !document.querySelector("button[aria-busy=true]")');
  assert.equal(await js('flowTest.state.requests.at(-1).route'), '/api/delivery-flow');
  await click('给项目单独存一套'); await until('!!document.querySelector("#delivery-project")');
  await input('#delivery-project', 'project'); await until('document.querySelector("#delivery-project").value==="project"');
  await click('为这个项目保存'); await until('!document.querySelector("dialog")');
  assert.equal(await js('flowTest.state.flow.projects.project.review.who'), 'user');
  await click('恢复跟默认'); await until('!!document.querySelector("dialog")');
  await click('恢复跟默认'); await until('!document.querySelector("dialog")');
  assert.equal(await js('Object.keys(flowTest.state.flow.projects).length'), 0);
  await js('flowTest.show("orders");true'); await until('!!document.querySelector(".order-card-open")');
  await click('退回'); await until('!!document.querySelector("textarea")');
  assert.equal(await js('[...document.querySelectorAll("button")].find(node=>node.textContent==="写好理由再退回").disabled'), true);
  await input('textarea', '请补上恢复证据'); await until('document.querySelector("textarea").value==="请补上恢复证据"');
  await js('flowTest.state.writeFailure=true;true'); await click('退回给开发');
  await until('document.body.innerText.includes("操作没成功，请重新读取后再试。")');
  assert.equal(await js('document.querySelector("textarea").value'), '请补上恢复证据');
  assert.equal(await js('flowTest.state.order.status'), 'submitted');
  await js('flowTest.state.writeFailure=false;true'); await click('退回给开发');
  await until('document.body.innerText.includes("待修改")');
  assert.equal(await js('flowTest.state.order.timeline.at(-1).comment'), '请补上恢复证据');
  await js('flowTest.state.order.status="submitted";flowTest.show("reset");true');
  await until('!!document.querySelector(".order-card-open")');
  await js('document.querySelector(".order-card-open").click();true'); await until('!!document.querySelector(".order-detail")');
  assert.match(await text(), /本版交付说明/); assert.match(await text(), /保留原计划/); assert.match(await text(), /开发鼠/);
  await click('通过'); await until('document.body.innerText.includes("通过了")');
  const sent = await js('flowTest.state.requests.filter(row=>row.route.endsWith("/transition")).at(-1)');
  assert.deepEqual(sent.body, { to_status: 'accepted', audit_revision: 1 });
  assert.match(await text(), /等 主 agent 合/); assert.match(await text(), /通过不等于合好了/);
  assert.equal(await js('[...document.querySelectorAll("button")].filter(node=>["通过","退回"].includes(node.textContent)).length'), 0);
  await js('flowTest.show("crew");true'); await until('!!document.querySelector(".mobile-active-orders")');
  assert.equal(await js('document.querySelector(".mobile-active-orders").textContent'), 'APP-1 · 已通过 · 等合并');
  await js('flowTest.state.order.status="auditing";flowTest.state.order.timeline=[];flowTest.show("stale");true');
  await until('!!document.querySelector(".order-card-open")');
  await js('document.querySelector(".order-card-open").click();true'); await until('!!document.querySelector(".order-detail")');
  await click('改这张'); await until('document.querySelectorAll(".delivery-flow-fields select").length===3');
  assert.equal(await js('document.querySelector(".delivery-flow-fields select").disabled'), true);
  await click('取消'); await js('flowTest.state.stale=true;true'); await click('通过');
  await until('document.body.innerText.includes("现在是第 2 版")');
  assert.equal(await js('flowTest.state.order.status'), 'auditing');
  await js('flowTest.state.order.status="closed";flowTest.show("closed");true'); await until('!!document.querySelector(".order-card-open")');
  await js('document.querySelector(".order-card-open").click();true'); await until('!!document.querySelector(".order-detail")');
  assert.equal(await js('[...document.querySelectorAll("button")].filter(node=>["通过","退回","改这张"].includes(node.textContent)).length'), 0);
  await js('flowTest.state.readFailure=true;flowTest.show("settings");true'); await until('document.body.innerText.includes("交付流程没能读到")');
  assert.match(await text(), /这不代表还没定/);
  assert.equal(await js('[...document.querySelectorAll("button")].filter(node=>node.textContent==="保存默认").length'), 0);
  await js('flowTest.state.order.status="submitted";flowTest.state.stale=false;flowTest.show("detail-recovery");true');
  await until('!!document.querySelector(".order-card-open")');
  await js('document.querySelector(".order-card-open").click();true'); await until('!!document.querySelector(".order-detail")');
  await click('改这张'); await js('flowTest.state.detailFailure=true;true'); await click('保存这张');
  await until('!!document.querySelector(".board-view > .ui-state-error") && ![...document.querySelectorAll("button")].find(node=>node.textContent==="重新读取").disabled');
  const actions = '[...document.querySelectorAll(".order-detail button")].filter(node=>["通过","退回","改这张"].includes(node.textContent))';
  assert.equal(await js(actions + '.length'), 3);
  assert.equal(await js(actions + '.every(node=>node.disabled)'), true);
  const failedReads = await js('flowTest.state.detailReads');
  await click('重新读取');
  await until('flowTest.state.detailReads>' + failedReads + ' && ![...document.querySelectorAll("button")].find(node=>node.textContent==="重新读取").disabled');
  assert.equal(await js(actions + '.every(node=>node.disabled)'), true);
  await js('flowTest.state.detailFailure=false;flowTest.state.holdDetail=true;flowTest.state.order.title="重读成功的新详情";true');
  await click('重新读取'); await until('typeof flowTest.state.releaseDetail==="function"');
  assert.equal(await js(actions + '.every(node=>node.disabled)'), true);
  await js('flowTest.state.releaseDetail();true');
  await until('document.querySelector(".order-detail h3")?.textContent==="重读成功的新详情" && !flowTest.state.releaseDetail');
  assert.equal(await js('!!document.querySelector(".board-view > .ui-state-error")'), false);
  assert.equal(await js(actions + '.every(node=>!node.disabled)'), true);
  await click('通过'); await until('document.body.innerText.includes("通过了")');
  assert.equal(await js('flowTest.state.order.status'), 'accepted');
  await js('flowTest.show("notifications");true'); await until('!!document.querySelector("#open-inspector")');
  await js('flowTest.notify();true'); await until('flowTest.state.shownNotices.length===1');
  await js('flowTest.state.shownNotices[0].onclick();true'); await until('!!document.querySelector(".right-inspector .order-detail")');
  assert.equal(await js('flowTest.state.shownNotices[0].closed'), true);
  assert.match(await js('document.querySelector(".order-detail-meta").textContent'), /APP-1/);
  await js('document.querySelector(".right-inspector [aria-label=回到工单列表]").click();true'); await until('!!document.querySelector(".order-card-open")');
  await js('document.querySelector(".right-inspector .close-button").click();true');
  await until('document.querySelector(".right-inspector").hidden'); await click('手动打开侧栏');
  await until('!!document.querySelector(".order-card-open")');
  assert.equal(await js('!!document.querySelector(".order-detail")'), false);
  await click('Threads'); await until('!!document.querySelector(".inspector-board")');
  await click('Orders'); await until('!!document.querySelector(".order-card-open")');
  assert.equal(await js('!!document.querySelector(".order-detail")'), false);
  await js('flowTest.notify();true'); await until('flowTest.state.shownNotices.length===2');
  await js('flowTest.state.shownNotices[1].onclick();true'); await until('!!document.querySelector(".right-inspector .order-detail")');
  assert.match(await js('document.querySelector(".order-detail-meta").textContent'), /APP-1/);
  assert.deepEqual(await js('flowTest.state.notificationErrors'), []);
  assert.deepEqual(errors, []);
  console.log('DELIVERY_FLOW_ENTRY default/project/restore/card-return/detail-accept/accepted-active/revision/frozen/terminal/read-error/detail-retry-recovery/notification-consumed-reopen-retab-new-notice passed');
  win.destroy(); app.exit(0);
}).catch(error => { console.error(error.stack); app.exit(1); });`;

test('真实设置表单和 InspectorOrders 共用详情完成保存、读回和带版本验收，失败保留理由', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-flow-entry-'));
  try {
    const bundle = await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: renderer }, bundle: true, platform: 'browser', format: 'iife', write: false, loader: { '.css': 'empty' } });
    writeFileSync(path.join(dir, 'app.js'), bundle.outputFiles[0].contents);
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="app.js"></script></body></html>');
    writeFileSync(path.join(dir, 'driver.cjs'), driver);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /DELIVERY_FLOW_ENTRY .* passed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
