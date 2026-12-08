import { countOf, isOfflineError } from './board-data.js';
import { useBoardPoll, useBoardRead, useBoardReader } from './board-read-store.js';
import useProjectDiscovery from './useProjectDiscovery.js';

const pendingAsks = { state: 'loading', items: [] };
const pendingThread = { state: 'loading', detail: null, message: '' };
const ready = { loading: false, offline: false, error: '' };
const loading = { ...ready, loading: true };
const empty = { ...loading, projects: [], counts: [], blankThreads: [], maps: {}, asks: pendingAsks, thread: pendingThread };

async function readAsks(get, patch, primary) {
  try {
    const payload = await get('/api/asks');
    patch({ ...(primary ? ready : {}), asks: { state: 'ok', items: Array.isArray(payload?.asks) ? payload.asks : [] } });
  } catch (error) {
    if (primary && isOfflineError(error)) patch({ ...ready, offline: true });
    else patch({ ...(primary ? ready : {}), asks: { state: 'failed', items: [] } });
  }
}

async function readProjectNames(get, patch) {
  try { patch({ projects: await get('/api/projects') }); } catch {}
}

export function readCounts(payload) {
  if (!Array.isArray(payload?.counts)) throw new Error('线的计数回话格式不对');
  return payload.counts;
}

export async function readRoots(get, projects) {
  const entries = await Promise.all((projects || []).filter(project => !project.archived).map(async project => {
    try { return [project.id, { ok: true, root: await get(`/api/maps/${encodeURIComponent(project.id)}?root=1`) }]; }
    catch { return [project.id, { ok: false }]; }
  }));
  return Object.fromEntries(entries);
}

// 止血 2026-12-06 到期 2027-01-05 批 主 agent 真因未修：两种家都没有「只读没挂项目的线」的筛法（空的 project= 等于不筛），第 17 项加筛法 → thread「壳子 · 读接口不整份读：例外要卡严」
async function readBlankThreads(get, counts) {
  if (!(countOf(counts, '')?.lines > 0)) return [];
  return (await get('/api/threads')).filter(thread => thread.project === '');
}

async function readProjectLayer(get, patch, { layer, mode, projectListPath }) {
  const [projects, counts] = await Promise.all([get(projectListPath), get('/api/threads?counts=project').then(readCounts)]);
  const [maps, blankThreads] = await Promise.all([
    layer === 'projects' ? readRoots(get, projects) : {},
    layer === 'ungrouped' ? readBlankThreads(get, counts) : [],
  ]);
  patch({ ...ready, projects, counts, blankThreads, registryMode: mode, maps });
}

async function readMain(get, patch, snapshot, { layer, name, mode, projectListPath }) {
  if (layer === 'pending') return readProjectNames(get, patch);
  if (layer === 'queued') { patch(ready); return; }
  if (layer === 'private' || layer === 'watches') return;
  try {
    if (layer === 'thread') {
      const detail = await get(`/api/threads/${encodeURIComponent(name)}`);
      patch({ ...ready, thread: { name, state: 'ok', detail, message: '' } });
    } else if (layer === 'map') {
      patch(ready);
    } else {
      await readProjectLayer(get, patch, { layer, mode, projectListPath });
      return;
    }
    if (!snapshot().projects.length) await readProjectNames(get, patch);
  } catch (error) {
    const offline = isOfflineError(error), message = error.message || '读取失败';
    if (layer === 'thread') patch({ ...ready, thread: { name, state: offline ? 'offline' : 'error', detail: null, message } });
    else patch({ ...ready, offline, error: offline ? '' : message });
  }
}

export function useBoardPageReads(api, route, refreshKey) {
  const { layer = 'projects', project, name } = route ?? {};
  const keys = [api, layer, project, name];
  const [value, reader, scoped] = useBoardReader(empty, keys, api);
  const discovery = useProjectDiscovery(api, ['projects', 'settings', 'ungrouped'].includes(layer), refreshKey, value.projects, value.registryMode);
  const { mode } = discovery;
  const projectListPath = mode === 'local' ? '/api/projects?archived=all' : '/api/projects';
  useBoardPoll(reader, [...keys, mode, refreshKey], store => store.read(async ({ signal, readStep, patch, snapshot }) => {
    const get = route => readStep(() => api(route, { signal }));
    const asks = layer !== 'active' && layer !== 'queued' && readAsks(get, patch, layer === 'pending');
    await Promise.all([asks, readMain(get, patch, snapshot, { layer, name, mode, projectListPath })]);
  }, { replace: true }), 10000, layer !== 'settings');
  const thread = layer === 'thread' && value.thread.name === name ? value.thread : pendingThread;
  return { state: scoped ? value : { ...value, ...loading }, thread, discovery };
}

export function useProjectCreateAccess(api, mode, refreshKey) {
  const allowed = useBoardRead(false, [api, mode, refreshKey], async ({ signal, readStep, commit }) => {
    if (mode !== 'readonly') return;
    await readStep(() => api('/api/projects?archived=all', { signal }));
    commit(true);
  });
  return mode === 'local' || allowed;
}
