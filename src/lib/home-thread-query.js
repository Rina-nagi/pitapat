'use strict';

const { mapValue } = require('./home-data-shape');

function ownerNames(owner, manager) {
  const window = manager.get(owner);
  const home = window?.workspaceIdentity;
  return window ? home ? [home.id, home.name, ...(home.aliases || [])].filter(Boolean) : [] : [owner];
}

function emptyThreads(query) {
  if (query.counts !== undefined) return { counts: [] };
  return query.thread !== undefined ? { threads: [] } : { threads: [], nextCursor: null };
}

function homeThreadQuery(query, manager, scope, mousecrew) {
  const modern = ['limit', 'cursor', 'thread', 'counts'].some(key => query[key] !== undefined);
  const params = new URLSearchParams();
  const keys = modern ? Object.keys(query) : ['archived', 'project', 'kind', 'parent', 'space', 'status', 'mapped'];
  for (const key of keys) {
    const value = query[key];
    if (key === 'owner' || value === undefined) continue;
    const target = !mousecrew && key === 'archived' ? 'include_archived' : key;
    if (!mousecrew && key === 'archived' && value !== 'all') continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const mapped = !mousecrew && ['status', 'kind', 'space'].includes(key)
        ? String(item).split(',').map(word => mapValue(key, word, 'home')).join(',') : item;
      params.append(target, !mousecrew && key === 'archived' ? '1' : mapped);
    }
  }
  if (!modern) return { endpoint: `/api/threads${params.size ? `?${params}` : ''}`, modern };
  const counts = query.counts !== undefined;
  let owners = [...new Set((Array.isArray(query.owner) ? query.owner : query.owner === undefined ? [] : [query.owner])
    .flatMap(owner => ownerNames(owner, manager)))];
  if (query.owner !== undefined && !owners.length) return { empty: emptyThreads(query), modern };
  const spaces = (Array.isArray(query.space) ? query.space : [query.space ?? 'public'])
    .map(space => mapValue('space', space, 'local'));
  if (scope.privateMode !== 'all' && (counts || scope.privateMode === 'none')) {
    if (spaces.includes('private')) return { empty: emptyThreads(query), modern };
    if (spaces.includes('all')) params.set('space', mapValue('space', 'public', mousecrew ? 'local' : 'home'));
  } else if (spaces.includes('private') && scope.privateMode === 'owner') {
    if (!scope.owner || (owners.length && !owners.includes(scope.owner))) return { empty: emptyThreads(query), modern };
    owners = [scope.owner];
  }
  for (const owner of owners) params.append('owner', owner);
  return { endpoint: `/api/threads${params.size ? `?${params}` : ''}`, modern };
}

function homeThreadPage(payload, localThread) {
  if (payload.counts !== undefined) return { counts: payload.counts };
  return { threads: payload.threads.map(localThread),
    ...(Object.hasOwn(payload, 'nextCursor') ? { nextCursor: payload.nextCursor } : {}) };
}

function homeThreadDetailQuery(query, mousecrew, authorize = false) {
  const params = new URLSearchParams();
  if (!authorize) {
    for (const key of ['part', 'paged', 'discussion', 'log_cursor', 'discussion_cursor']) {
      if (query[key] !== undefined && (key !== 'discussion' || query[key] === '1')) params.set(key, query[key]);
    }
  }
  if (!mousecrew && (authorize || query.part === undefined)) params.set('paged', '1');
  return params.size ? `?${params}` : '';
}

function homeMapQuery(project, query) {
  const params = new URLSearchParams({ project });
  for (const key of ['root', 'parent', 'item']) if (query[key] !== undefined) params.set(key, query[key]);
  return `/api/map-items?${params}`;
}

module.exports = { homeThreadQuery, homeThreadPage, homeThreadDetailQuery, homeMapQuery };
