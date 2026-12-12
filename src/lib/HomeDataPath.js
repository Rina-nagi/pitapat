'use strict';

const { validPairKeys, pairAt } = require('./home-dm-matches');
const { parseQuery } = require('./message-search-query');
const { historyOptions } = require('./message-history');

const NATIVE_READS = [
  [/^\/api\/threads$/, ['archived', 'space', 'owner', 'project', 'unassigned', 'kind', 'parent', 'limit', 'cursor', 'status', 'mapped', 'thread', 'counts']],
  [/^\/api\/threads\/[^/]+$/, ['discussion', 'log_cursor', 'part', 'paged', 'discussion_cursor']],
  [/^\/api\/asks$/, ['state', 'project', 'thread', 'space', 'include_archived', 'id', 'limit', 'cursor']],
  [/^\/api\/asks\/recipients$/, []],
  [/^\/api\/maps\/[^/]+$/, ['root', 'parent', 'item']],
  [/^\/api\/projects$/, ['archived']],
  [/^\/api\/orders$/, ['status', 'project_id', 'assignee', 'thread', 'open', 'brief', 'ids', 'limit', 'cursor', 'q']],
  [/^\/api\/orders\/[^/]+$/, ['since', 'full', 'logs_cursor', 'timeline_cursor']],
  [/^\/api\/agent\/[^/]+\/recall$/, ['term', 'mine', 'message', 'before', 'page']],
];
const NATIVE_ROUTES = [
  ['GET', /^\/api\/device-commands\/next$/],
  ['GET', /^\/api\/agent\/[^/]+\/relay-handoff$/],
  ['POST', /^\/api\/agent\/[^/]+\/relay-handoff$/],
  ['POST', /^\/api\/mouse-copy$/],
  ['GET', /^\/api\/mouse-copy\/[^/]+$/],
  ['GET', /^\/api\/mouse-files\/[^/]+$/],
  ['POST', /^\/api\/mouse-files\/[^/]+\/read$/],
  ['POST', /^\/api\/mouse-files\/[^/]+\/write$/],
  ['POST', /^\/api\/device-commands\/[^/]+\/result$/],
  ['POST', /^\/api\/threads$/],
  ['PATCH', /^\/api\/threads\/[^/]+$/],
  ['POST', /^\/api\/threads\/[^/]+\/(?:plan|log|promote|demote|start|tick|close|finish|archive|asks)$/],
  ['POST', /^\/api\/threads\/[^/]+\/plan\/[^/]+\/uncheck$/],
  ['POST', /^\/api\/asks\/[^/]+\/(?:reply|close|dismiss)$/],
  ['POST', /^\/api\/maps$/],
  ['PATCH', /^\/api\/maps\/[^/]+$/],
  ['DELETE', /^\/api\/maps\/[^/]+$/],
  ['POST', /^\/api\/orders(?:\/restart-done)?$/],
  ['POST', /^\/api\/orders\/[^/]+\/(?:transition|delivery|dispatch|assign|accept|unfreeze|pause|resume|logs)$/],
  ['POST', /^\/api\/agent\/[^/]+\/memory\/(?:add|search|recall|list|recall-log|update|remove|approve|import|move)$/],
];
const EXTERNAL_READS = [
  [/^\/api\/threads$/, ['bucket', 'q', 'space', 'project', 'unassigned', 'kind', 'parent', 'include_archived', 'owner', 'status', 'mapped', 'thread', 'counts', 'limit', 'cursor']],
  [/^\/api\/threads\/[^/]+$/, ['discussion', 'paged', 'log_cursor', 'part', 'discussion_cursor']],
  [/^\/api\/asks$/, ['state', 'project', 'thread', 'space', 'include_archived', 'id', 'limit', 'cursor']],
  [/^\/api\/orders$/, ['status', 'project_id', 'branch_id', 'thread', 'open', 'brief', 'ids', 'limit', 'cursor', 'q', 'assignee']],
  [/^\/api\/orders\/[A-Z]+-\d+$/, ['since', 'full', 'paged', 'logs_cursor', 'timeline_cursor']],
];
const EXTERNAL_ROUTES = [
  ['POST', /^\/api\/threads\/[^/]+\/asks$/],
  ['GET', /^\/api\/asks\/recipients$/],
  ['POST', /^\/api\/asks\/[^/]+\/(?:reply|close)$/],
  ['POST', /^\/api\/threads$/],
  ['PATCH', /^\/api\/threads\/[^/]+$/],
  ['PUT', /^\/api\/threads\/[^/]+\/plan$/],
  ['POST', /^\/api\/threads\/[^/]+\/(?:log|finish|archive|promote|demote|start|tick|close)$/],
  // 裸check不带证据；只放反勾，和原公开入口相同。
  ['POST', /^\/api\/threads\/[^/]+\/plan\/\d+\/uncheck$/],
  ['GET', /^\/api\/projects$/],
  ['POST', /^\/api\/projects$/],
  ['POST', /^\/api\/map-items$/],
  ['PATCH', /^\/api\/map-items\/\d+$/],
  ['DELETE', /^\/api\/map-items\/\d+$/],
  ['GET', /^\/api\/orders\/[A-Z]+-\d+\/audit-state$/],
];

const only = (url, keys) => [...url.searchParams.keys()].every(key => keys.includes(key));
const plain = (method, url, routes) => !url.searchParams.size && routes.some(([verb, pattern]) => verb === method && pattern.test(url.pathname));
const validLimit = (value, max) => value === null || /^\d+$/.test(value) && +value >= 1 && +value <= max;

function validHistoryBefore(value) {
  return value === null || typeof value === 'string'
    && (/^[1-9]\d*$/.test(value) || /^[A-Za-z0-9_-]{16,512}$/.test(value));
}

function historyPath(url) {
  const modes = ['before', 'around', 'after'].filter(key => url.searchParams.has(key));
  try { historyOptions(Object.fromEntries(url.searchParams)); }
  catch { return false; }
  return only(url, ['limit', 'before', 'around', 'after', 'sinceId']) && modes.length <= 1
    && [...url.searchParams.keys()].length === new Set(url.searchParams.keys()).size
    && validLimit(url.searchParams.get('limit'), modes[0] === 'around' || modes[0] === 'after' ? 100 : 200)
    && modes.every(key => validHistoryBefore(url.searchParams.get(key)));
}

function searchPath(url) {
  if (!only(url, ['q', 'window', 'before']) || !url.searchParams.has('window')
    || [...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) return false;
  try { parseQuery(Object.fromEntries(url.searchParams)); return true; }
  catch { return false; }
}

function nativePath(method, url, body) {
  const path = url.pathname;
  if (method === 'GET' && /^\/api\/agent\/[^/]+\/history$/.test(path)) return historyPath(url);
  if (method === 'GET' && path === '/api/messages/search') return searchPath(url);
  if (method === 'POST' && /^\/api\/agent\/[^/]+\/history\/matches$/.test(path)) return url.searchParams.size <= 1
    && pairAt(Object.fromEntries(url.searchParams)) !== undefined && validPairKeys(body);
  const read = method === 'GET' && NATIVE_READS.find(([pattern]) => pattern.test(path));
  if (read) return only(url, read[1]);
  if (method === 'GET' && path === '/api/mouse-copy/candidates') return only(url, ['device', 'direction'])
    && !!url.searchParams.get('device') && ['to_home', 'to_member'].includes(url.searchParams.get('direction'));
  return plain(method, url, NATIVE_ROUTES);
}

function externalPath(method, url) {
  const path = url.pathname;
  const read = method === 'GET' && EXTERNAL_READS.find(([pattern]) => pattern.test(path));
  if (read) return only(url, read[1]);
  if (method === 'GET' && path === '/api/map-items') return url.searchParams.has('project') && only(url, ['project', 'root', 'parent', 'item']);
  // 她那版建项目只转发前缀建议和新建，不增加别的项目参数。
  if (method === 'GET' && path === '/api/projects/prefix-suggestion') return url.searchParams.has('name') && only(url, ['name']);
  return plain(method, url, EXTERNAL_ROUTES);
}

function allowedDataPath(method, url, homeGroupRoom, kind, body) {
  const path = url.pathname;
  if (method === 'GET' && path === '/api/group/history' && homeGroupRoom) return only(url, ['room', 'limit', 'paged', 'before'])
    && url.searchParams.get('room') === homeGroupRoom && url.searchParams.get('paged') === '1'
    && validLimit(url.searchParams.get('limit'), 200) && validHistoryBefore(url.searchParams.get('before'));
  if (method === 'POST' && (/^\/api\/agent\/[^/]+\/chat$/.test(path)
    || kind === 'mousecrew' && /^\/api\/archive-move\/(?:matches|import)$/.test(path))) return !url.searchParams.size;
  return kind === 'mousecrew' ? nativePath(method, url, body) : externalPath(method, url);
}

module.exports = { allowedDataPath, validHistoryBefore };
