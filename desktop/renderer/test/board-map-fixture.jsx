import React from 'react';
import { createRoot } from 'react-dom/client';
import BoardMap from '../src/board/BoardMap.jsx';
import { threadReads } from './thread-reads-fake.mjs';
import '../src/style.css';
import '../src/board/project-management.css';
import '../src/board.css';
import '../src/dashboard.css';

const threads = [
  { name: '整理项目入口', kind: 'main', status: 'building', map_item: 3, holder: '示例鼠', progress: { done: 1, total: 3, current_idx: 2 } },
  { name: '讨论地图顺序', kind: 'main', status: 'discussing', map_item: 2, holder: '', next: '先定阅读顺序', progress: { done: 0, total: 0 } },
  { name: '完成圆形标记', kind: 'main', status: 'done', map_item: 4, holder: '示例鼠', progress: { done: 2, total: 2 } },
  { name: '未挂地图的施工', kind: 'main', status: 'building', map_item: '', holder: '', progress: { done: 0, total: 2, current_idx: 1 } },
  { name: '还没挂图的讨论', kind: 'main', status: 'discussing', map_item: '', holder: '', next: '重新确认放在哪一项' },
  { name: '还没挂图的完成线', kind: 'main', status: 'done', map_item: '', holder: '示例鼠', progress: { done: 1, total: 1 } },
].map((thread, index) => ({ ...thread, project: 'sample', space: 'public', updated_at: `2026-11-0${9 - index}T00:00:00Z` }));
const tree = { items: [
  { id: 1, text: '十二、项目', done: false, threads: [], children: [
    { id: 2, text: '看板里的项目页', done: false, threads: [threads[1]], children: [
      { id: 3, text: '功能地图逐行展开', done: false, threads: [threads[0]], children: [
        { id: 4, text: '圆形标记对齐上一层标题', done: true, threads: [threads[2]], children: [] },
      ] },
    ] },
  ] },
  { id: 5, text: '一条很长的顶层功能名字用来检查窄窗标题和右侧计数不会互相挤压', done: true, threads: [], children: [] },
] };
window.boardMapFixture = { initialStorage: localStorage.length, calls: [], opened: [] };
const plan = [{ idx: 1, done: true, text: '甲', order: 'APP-1', order_id: 'APP-1' }, { idx: 2, done: false, text: '乙', order: 'APP-2', order_id: 'APP-2' }];
const reads = { threads, maps: { sample: { progress: null, items: tree.items } }, plans: Object.fromEntries(threads.slice(0, 3).map(thread => [thread.name, plan])) };
const api = async path => {
  boardMapFixture.calls.push(path);
  const read = threadReads(reads, path);
  if (read === undefined) throw Error('unexpected fixture request ' + path);
  return read;
};
const narrow = new URLSearchParams(location.search).get('case') === 'narrow';
createRoot(document.getElementById('root')).render(<div className="conversation-pane" style={{ width: narrow ? 420 : '100%', height: '100%' }}><main className="board-page">
  <div className="board-crumbs">项目 › 样张项目</div>
  <BoardMap project={{ id: 'sample', name: '样张项目' }} api={api} onOpenThread={name => boardMapFixture.opened.push(name)} />
</main></div>);
