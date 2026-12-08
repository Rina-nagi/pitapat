import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { createRetainedSelection } from './retainedSelection.js';
import { usePagedSelection } from './pagedSelection.js';
import { workspaceAvatarFor } from './avatars.js';
import { windowWorkspace } from './sideWindows.js';

const batchLimit = 200;
const collected = side => side?.side?.collected === true;

function takeBatch(wanted) {
  const batch = [...wanted].slice(0, batchLimit);
  for (const item of batch) wanted.delete(item);
  return batch;
}

function sideQuery({ ids, threads }) {
  return ids.length ? `ids=${ids.map(encodeURIComponent).join(',')}` : threads.map(name => `thread=${encodeURIComponent(name)}`).join('&');
}

export function createSideDirectory(api, revision) {
  const store = createRetainedSelection({ revision, initial: { rows: new Map() }, cacheLimit: 0, project: state => state.rows });
  const wantedIds = new Set(), wantedThreads = new Set(), seenIds = new Set(), seenThreads = new Set(), onlySelected = new Set();
  let awake = new Map(), batch = null, failed = [], selected = null, scoped;
  const known = id => awake.has(id) || store.snapshot().has(id);
  const need = id => { onlySelected.delete(id); seenIds.delete(id); wantedIds.add(id); };
  const put = (rows, ids) => {
    const next = new Map(store.snapshot());
    for (const id of ids) next.delete(id);
    for (const side of rows) next.set(side.id, side);
    store.update({ rows: next });
  };
  const note = rows => put(rows.filter(side => !known(side.id)), []);
  const requeue = ({ ids, threads }) => { ids.forEach(id => wantedIds.add(id)); threads.forEach(name => wantedThreads.add(name)); };
  const read = sent => store.run('sides', async ({ signal, readStep }) => {
    const { sides } = await readStep(() => api(`/api/side-windows?${sideQuery(sent)}`, { signal }));
    sent.ids.forEach(id => { seenIds.add(id); onlySelected.delete(id); }); sent.threads.forEach(name => seenThreads.add(name));
    put(Array.isArray(sides) ? sides.filter(side => !awake.has(side.id)) : [], sent.ids.filter(id => !awake.has(id)));
  }, { onError: () => { failed.push(sent); }, onSettled: () => { batch = null; pump(); } });
  const restart = (keep = () => true) => {
    if (batch) requeue({ ids: batch.ids.filter(keep), threads: batch.threads });
    batch = null; scoped = revision();
    store.select({});
    pump();
  };
  const reconnect = () => {
    failed.splice(0).forEach(requeue);
    [...store.snapshot().keys()].forEach(need);
    restart();
  };
  function pump() {
    if (scoped !== revision()) return reconnect();
    if (batch || (!wantedIds.size && !wantedThreads.size)) return;
    const ids = takeBatch(wantedIds), threads = ids.length ? [] : takeBatch(wantedThreads);
    batch = { ids, threads };
    read(batch);
  }
  restart();
  return {
    subscribe: store.subscribe, snapshot: store.snapshot, dispose: store.dispose, note, reconnect,
    want({ ids = [], threads = [] }) {
      ids.forEach(id => onlySelected.delete(id));
      ids.filter(id => id && !known(id) && !seenIds.has(id)).forEach(id => wantedIds.add(id));
      threads.filter(name => name && !seenThreads.has(name)).forEach(name => wantedThreads.add(name));
      pump();
    },
    select(id) {
      if ((id || null) === selected) return;
      const dropped = onlySelected.delete(selected) ? selected : null;
      const keep = other => other !== dropped;
      if (dropped) { wantedIds.delete(dropped); failed = failed.map(sent => ({ ...sent, ids: sent.ids.filter(keep) })); }
      selected = id || null;
      if (selected && !known(selected) && !seenIds.has(selected) && !wantedIds.has(selected) && !batch?.ids.includes(selected)) { onlySelected.add(selected); wantedIds.add(selected); }
      if (dropped && batch?.ids.includes(dropped)) restart(keep); else pump();
    },
    defaults(sides) {
      const before = awake;
      awake = new Map((sides || []).filter(side => !collected(side)).map(side => [side.id, side]));
      failed.splice(0).forEach(requeue);
      const left = [...before.values()].filter(side => !awake.has(side.id));
      if (!left.length) return pump();
      put(left, []);
      left.forEach(side => need(side.id));
      restart();
    },
    resumed(id) {
      const side = store.snapshot().get(id);
      if (side) put([{ ...side, side: { ...side.side, collected: false } }], [id]);
      need(id);
      restart();
    },
  };
}

export async function mainWindowsAmong(api, windows, defaults) {
  const rest = windows.filter(id => !defaults.some(side => side.id === id)), sides = new Set();
  for (let at = 0; at < rest.length; at += batchLimit) {
    const { sides: found } = await api(`/api/side-windows?ids=${rest.slice(at, at + batchLimit).map(encodeURIComponent).join(',')}`);
    found.forEach(side => sides.add(side.id));
  }
  return rest.filter(id => !sides.has(id));
}

export function knownSides(defaults, rows) {
  if (!Array.isArray(defaults)) return null;
  const awake = defaults.filter(side => !collected(side));
  const ids = new Set(awake.map(side => side.id));
  return [...awake, ...[...rows.values()].filter(side => !ids.has(side.id))];
}

function placeholder(side) {
  return { id: side.id, displayName: side.displayName, workspace: side.workspace, side: side.side, transport: 'local', state: 'unspawned' };
}

export function withKnownSides(agents, sides) {
  const missing = (sides || []).filter(side => !Object.hasOwn(agents, side.id));
  return missing.length ? { ...agents, ...Object.fromEntries(missing.map(side => [side.id, placeholder(side)])) } : agents;
}

export function withSideAvatars(avatars, workspaces, agents, sides) {
  const missing = (sides || []).filter(side => !avatars[side.id]);
  const borrowed = missing.flatMap(side => {
    const workspace = windowWorkspace(workspaces, sides, side.id);
    if (!workspace) return [];
    return [[side.id, workspace.windows.map(id => avatars[id]).find(Boolean) || workspaceAvatarFor(workspace, agents, sides)]];
  });
  return borrowed.length ? { ...avatars, ...Object.fromEntries(borrowed) } : avatars;
}

export function sideMentions({ group, orders, room, meetingRequests }) {
  const flows = (room?.messages || []).map(message => message.flow?.mainWindowMessage).filter(Boolean);
  const ids = [...(group || []).map(message => message.windowId), ...(orders || []).flatMap(order => [order.assignee, order.owner]),
    ...flows.flatMap(flow => [flow.side, flow.main]), ...(meetingRequests || []).flatMap(request => [request.requester, ...request.members])];
  const threads = (orders || []).map(order => order.thread);
  const names = list => [...new Set(list.filter(item => typeof item === 'string' && item))].sort();
  return { ids: names(ids), threads: names(threads) };
}

export function useSideDirectory(client, { defaults, agents, avatars, workspaces, activeId, mentions }) {
  const { api } = client;
  const directory = useMemo(() => createSideDirectory(api, () => client.revision()), [client, api]);
  useEffect(() => () => directory.dispose(), [directory]);
  useEffect(() => client.subscribe(directory.reconnect), [client, directory]);
  useEffect(() => { directory.defaults(defaults); }, [directory, defaults]);
  useEffect(() => { directory.select(activeId); }, [directory, activeId]);
  const mentioned = useMemo(() => sideMentions(mentions), [mentions.group, mentions.orders, mentions.room, mentions.meetingRequests]);
  useKnownSides(directory, mentioned.ids, mentioned.threads);
  const rows = useSyncExternalStore(directory.subscribe, directory.snapshot);
  const sides = useMemo(() => knownSides(defaults, rows), [defaults, rows]);
  const withSides = useMemo(() => withKnownSides(agents, sides), [agents, sides]);
  const sideAvatars = useMemo(() => withSideAvatars(avatars, workspaces, withSides, sides), [avatars, workspaces, withSides, sides]);
  return { directory, sides, agents: withSides, avatars: sideAvatars };
}

export function useKnownSides(directory, ids, threads) {
  const idKey = JSON.stringify(ids || []), threadKey = JSON.stringify(threads || []);
  useEffect(() => { directory?.want({ ids: JSON.parse(idKey), threads: JSON.parse(threadKey) }); }, [directory, idKey, threadKey]);
}

const pageRows = page => page.sides;
const pageKey = side => side.id;

export function useCollectedPages(api, directory, workspace) {
  const read = useCallback((cursor, signal) => api(`/api/side-windows?collected=1&workspace=${encodeURIComponent(workspace)}${cursor == null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`, { signal }), [api, workspace]);
  const pages = usePagedSelection(read, pageRows, pageKey);
  const rows = pages.data?.rows;
  useEffect(() => { if (rows) directory.note(rows); }, [directory, rows]);
  return { rows: rows || [], nextCursor: pages.data ? pages.data.page.nextCursor : null, loading: pages.loading, error: pages.error, more: pages.more, reload: pages.reload };
}
