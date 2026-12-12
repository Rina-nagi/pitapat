// 假后台的按需读法：从一份原始数据（全部线、每个项目一棵地图、全部盯梢）回计数、按页、按名字、
// 地图看层 / 看项、part=plan、盯梢 open / ended，回包形状照 src/routes/threads.js、src/routes/map-items.js。
// 认不出的路径回 undefined，由调用方自己接着认（项目表、问话、线详情这些）。
const statusWords = {
  discussing: ['discussing', '讨论中', 'idea', '新想法'],
  building: ['building', '施工中', 'doing', '进行中'],
  done: ['done', '完成', '已完成'],
};
const statusKey = status => Object.keys(statusWords).find(key => statusWords[key].includes(status));

function publicRows(threads, space = 'public') {
  return threads.filter(thread => (space === 'all' || (thread.space || 'public') === space) && !thread.archived && !thread.archived_at);
}

export function threadCounts(threads) {
  const counts = new Map();
  for (const thread of publicRows(threads)) {
    const project = thread.project || '';
    const entry = counts.get(project) || { project, lines: 0, discussing_main: 0, building: 0 };
    entry.lines += 1;
    if (thread.kind === 'main' && statusKey(thread.status) === 'discussing') entry.discussing_main += 1;
    if (statusKey(thread.status) === 'building') entry.building += 1;
    counts.set(project, entry);
  }
  return [...counts.values()];
}

const newestFirst = (a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(b.name).localeCompare(String(a.name));

function filtered(threads, query) {
  const statuses = query.get('status')?.split(',').filter(Boolean);
  const mapped = query.get('mapped');
  return publicRows(threads, query.get('space') || 'public').filter(thread =>
    (!query.get('project') || (thread.project || '') === query.get('project'))
    && (!query.has('unassigned') || (thread.project || '') === '')
    && (!query.get('kind') || thread.kind === query.get('kind'))
    && (!query.get('parent') || thread.parent === query.get('parent'))
    && (!statuses || statuses.includes(statusKey(thread.status)))
    && (mapped == null || (mapped === '1') === (thread.map_item != null && thread.map_item !== '')));
}

function pageOf(rows, query, size) {
  const filter = [...query].filter(([key]) => key !== 'cursor' && key !== 'limit').map(pair => pair.join('=')).sort().join('&');
  const cursor = query.get('cursor');
  let start = 0;
  if (cursor) {
    const [bound, offset] = cursor.split('|');
    if (bound !== filter) throw Object.assign(new Error('invalid_cursor'), { status: 400 });
    start = Number(offset);
  }
  const limit = Number(query.get('limit') || size);
  const end = start + limit;
  return { rows: rows.slice(start, end), nextCursor: end < rows.length ? `${filter}|${end}` : null };
}

function walkItems(items, visit, parent = null) {
  for (const item of items || []) {
    visit(item, parent);
    walkItems(item.children, visit, item);
  }
}

function subtree(item) {
  const children = item.children || [];
  const own = { threads: (item.threads || []).length, done: 0, total: 0 };
  if (!children.length) return { ...own, total: 1, done: item.done ? 1 : 0 };
  return children.map(subtree).reduce((sum, part) => ({ threads: sum.threads + part.threads, done: sum.done + part.done, total: sum.total + part.total }), own);
}

function summary(item, parent) {
  const children = item.children || [], sub = subtree(item);
  return { id: item.id, parent_id: parent ? parent.id : null, idx: item.idx ?? 0, text: item.text, done: !!item.done,
    children_count: children.length, children_done: children.filter(child => child.done).length,
    thread_count: sub.threads, leaf_progress: { done: sub.done, total: sub.total } };
}

function mapRead(project, tree = { progress: { done: 0, total: 0 }, items: [] }, query, threads) {
  const items = tree.items || [];
  const nodes = new Map();
  walkItems(items, (item, parent) => nodes.set(String(item.id), { item, parent }));
  if (query.has('root')) return { project, progress: tree.progress ?? null, has_items: nodes.size > 0 };
  const missing = id => Object.assign(new Error(`项目「${project}」的地图上没有 ${id} 这一项`), { status: 404 });
  if (query.has('item')) {
    const found = nodes.get(query.get('item'));
    if (!found) throw missing(query.get('item'));
    return { project, item: { id: found.item.id, parent_id: found.parent ? found.parent.id : null, text: found.item.text, done: !!found.item.done } };
  }
  if (!query.has('parent')) throw new Error(`整棵地图不许读：/api/maps/${project}`);
  const at = query.get('parent') === '' ? null : nodes.get(query.get('parent'));
  if (query.get('parent') !== '' && !at) throw missing(query.get('parent'));
  const byName = new Map(threads.map(thread => [thread.name, thread]));
  const cards = (at ? at.item.threads || [] : []).map(entry => {
    const row = { ...byName.get(entry.name), ...entry };
    return { name: row.name, status: row.status, holder: row.holder || '', progress: row.progress, kind: row.kind || 'main', next: row.next || '', blocked_by: row.blocked_by || '' };
  });
  return { project, item: at ? summary(at.item, at.parent) : null, threads: cards, items: (at ? at.item.children || [] : items).map(child => summary(child, at ? at.item : null)) };
}

function watchRead(watches, query, size) {
  if (query.has('open')) return watches.filter(watch => watch.state === 'active' || watch.state === 'firing');
  if (!query.has('ended')) throw Object.assign(new Error('watches_needs_view'), { status: 400 });
  const ended = watches.filter(watch => !(watch.state === 'active' || watch.state === 'firing'));
  const page = pageOf(ended, query, size);
  return { watches: page.rows, nextCursor: page.nextCursor };
}

// 界面记下的路径中，缺少分页、按名或视图参数的读法。
export function wholeReads(paths) {
  return paths.filter(path => {
    const [route, search = ''] = path.split('?');
    const query = new URLSearchParams(search);
    if (route === '/api/threads') return !['limit', 'cursor', 'thread', 'counts'].some(key => query.has(key));
    if (route === '/api/asks') return query.getAll('state').flatMap(value => value.split(',')).some(value => value.trim() === 'closed')
      && !['id', 'limit', 'cursor'].some(key => query.has(key));
    if (/^\/api\/maps\/[^/]+$/.test(route)) return !['root', 'parent', 'item'].some(key => query.has(key));
    if (route === '/api/thread-watches') return !query.has('open') && !query.has('ended');
    return false;
  });
}

// data: { threads, maps: { [project]: { progress, items } }, watches, plans: { [name]: plan }, pageSize }
export function threadReads(data, path) {
  const [route, search = ''] = path.split('?');
  const query = new URLSearchParams(search);
  const threads = data.threads || [];
  if (route === '/api/threads') {
    if (query.get('counts') === 'project') return { counts: threadCounts(threads) };
    if (query.has('thread')) {
      const names = new Set(query.getAll('thread'));
      return { threads: filtered(threads, query).filter(thread => names.has(thread.name)) };
    }
    if (query.has('limit') || query.has('cursor')) {
      const page = pageOf(filtered(threads, query).sort(newestFirst), query, data.pageSize || 50);
      return { threads: page.rows, nextCursor: page.nextCursor };
    }
    throw Object.assign(new Error('list_needs_page'), { status: 400 });
  }
  const plan = route.match(/^\/api\/threads\/([^/]+)$/);
  if (plan && query.get('part') === 'plan') {
    const name = decodeURIComponent(plan[1]);
    const row = threads.find(thread => thread.name === name);
    return { name, plan: data.plans?.[name] ?? row?.plan ?? [], progress: row?.progress ?? null };
  }
  const map = route.match(/^\/api\/maps\/([^/]+)$/);
  if (map) {
    const project = decodeURIComponent(map[1]);
    return mapRead(project, data.maps?.[project], query, threads);
  }
  if (route === '/api/thread-watches') return watchRead(data.watches || [], query, data.pageSize || 20);
  return undefined;
}
