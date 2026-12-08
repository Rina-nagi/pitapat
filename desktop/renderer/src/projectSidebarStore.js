import { createRetainedSelection } from './retainedSelection.js';

const emptyRead = () => ({ items: [], loaded: false, loading: false, error: '', nextCursor: null, moreLoading: false, moreError: '' });
const THREADS = '/api/threads?kind=main&status=building,discussing&limit=50';
const branchPath = name => `/api/threads?kind=branch&parent=${encodeURIComponent(name)}&limit=50`;
export const emptyProjectSidebar = { projects: emptyRead(), threads: emptyRead(), asks: emptyRead(), branches: {}, writable: false, focusProject: null };

async function request(client, route, selectionSignal) {
  const signal = AbortSignal.any([selectionSignal, AbortSignal.timeout(10000)]);
  let abort;
  const cancelled = new Promise((_, reject) => { abort = () => reject(Error('10 秒没回，请重试。')); signal.addEventListener('abort', abort, { once: true }); });
  try { return await Promise.race([cancelled, client.api(route, { cache: 'no-store', signal })]); }
  finally { signal.removeEventListener('abort', abort); }
}

function validateList(items, label) {
  if (!Array.isArray(items)) throw Error(`${label}回话格式不对`);
  return items;
}

function threadPage(payload, label) {
  return { rows: validateList(payload?.threads, label), nextCursor: payload.nextCursor ?? null };
}

function mergeByName(...groups) {
  const seen = new Set();
  return groups.flat().filter(row => !seen.has(row.name) && seen.add(row.name));
}

// 十秒一轮只换第一页（head）。tail 收着点「再看」那一刻屏上已有的全部行，第一页来了新线、把原来的末行挤下去时，那行不会丢。
function pagedValue(head, tail) {
  return { head, items: mergeByName(head.rows, tail.rows), nextCursor: tail.cursor !== undefined ? tail.cursor : head.nextCursor,
    moreLoading: tail.loading, moreError: tail.error };
}
const emptyTail = { rows: [], cursor: undefined, loading: false, error: '' };

export function createProjectSidebarStore(client) {
  let view = emptyProjectSidebar;
  const listeners = new Set(), readers = new Map(), tails = new Map();
  let alive = new AbortController();
  const publish = patch => { view = { ...view, ...patch }; listeners.forEach(fn => fn(view)); };
  function reader(key, name) {
    if (readers.has(key)) return readers.get(key);
    const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 0,
      initial: { value: name === undefined ? view[key] : view.branches[name] ?? emptyRead(), writable: view.writable },
      project: ({ value, writable, readKind }) => ({ value, writable, reading: readKind !== null }) });
    store.select(key);
    store.subscribe(({ value, writable }) => {
      if (name !== undefined) publish({ branches: { ...view.branches, [name]: value } });
      else publish(key === 'projects' ? { projects: value, writable } : { [key]: value });
    });
    readers.set(key, store);
    return store;
  }
  function read(store, label, operation, { branch = false, paged = null } = {}) {
    const { value: before, reading } = store.snapshot();
    if (branch && reading) return;
    store.update({ value: { ...before, loading: true, ...(branch ? { error: '' } : {}) } });
    return store.run(label, async ({ readStep, signal, publish: current, commit }) => {
      const readRoute = route => readStep(() => request(client, route, signal));
      const items = await operation(readRoute, current);
      const value = paged ? pagedValue(items, tails.get(paged) || emptyTail) : { items };
      commit(items, { value: { ...value, loaded: true, loading: false, error: '' } });
    }, { replace: !branch, onError: (error, { publish: current }) => current({ value: { ...store.snapshot().value, loading: false, error: `${label}没取到：${error.message || '请求失败'}` } }) });
  }
  async function more(key, path, label) {
    const store = readers.get(key), value = store?.snapshot().value;
    if (!value?.head || value.nextCursor == null || value.moreLoading) return;
    const { signal } = alive, onScreen = value.items;
    const show = changes => {
      if (signal.aborted) return;
      tails.set(key, { ...(tails.get(key) || emptyTail), ...changes });
      const { value: now } = store.snapshot();
      store.update({ value: { ...now, ...pagedValue(now.head, tails.get(key)) } });
    };
    show({ loading: true, error: '' });
    try {
      const page = threadPage(await request(client, `${path}&cursor=${encodeURIComponent(value.nextCursor)}`, signal), label);
      show({ rows: mergeByName(onScreen, (tails.get(key) || emptyTail).rows, page.rows), cursor: page.nextCursor, loading: false });
    } catch (error) { show({ loading: false, error: `${label}没取到：${error.message || '请求失败'}` }); }
  }
  function load() {
    read(reader('projects'), '项目', async (readRoute, current) => {
      let items, canCreate = true;
      try { items = await readRoute('/api/projects?archived=all'); }
      catch (error) {
        current({ writable: false });
        if (error.status !== 409) throw error;
        canCreate = false; items = await readRoute('/api/projects');
      }
      const projects = validateList(items, '项目列表').filter(project => !project.archived);
      current({ writable: canCreate });
      return projects;
    });
    read(reader('threads'), '线', async route => threadPage(await route(THREADS), '主线列表'), { paged: 'threads' });
    read(reader('asks'), '待拍板', async route => validateList((await route('/api/asks'))?.asks, '待拍板'));
  }
  function stopReading() {
    alive.abort();
    alive = new AbortController();
    readers.forEach(store => store.dispose());
    readers.clear();
    tails.clear();
  }
  return {
    snapshot: () => view, stopReading, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, load,
    loadBranches(name) {
      const readBranch = reader(`branch:${name}`, name);
      read(readBranch, '分支的下一步', async route => threadPage(await route(branchPath(name)), '分支列表'), { branch: true, paged: `branch:${name}` });
    },
    moreThreads: () => more('threads', THREADS, '线'),
    moreBranches: name => more(`branch:${name}`, branchPath(name), '分支的下一步'),
    created(project) {
      const store = readers.get('projects');
      const { projects } = view;
      const value = { ...projects, loading: false, items: [...projects.items.filter(item => item.id !== project.id), project] };
      if (store) store.select('projects', { patch: { value } });
      publish({ projects: value, focusProject: project.id });
    },
    retry() {
      publish({ branches: Object.fromEntries(Object.entries(view.branches).map(([name, value]) => [name,
        value.loading ? { ...value, loading: false, error: '读取已刷新，请重试读取下一步。' } : value])) });
    },
    dispose() { listeners.clear(); stopReading(); },
  };
}
