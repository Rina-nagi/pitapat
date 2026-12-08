'use strict';

const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function decoded(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) return null;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

function validAnchor(value) {
  return value && typeof value === 'object' && Object.keys(value).sort().join(',') === 'id,ts'
    && Number.isSafeInteger(value.id) && value.id > 0
    && typeof value.ts === 'string' && Number.isFinite(Date.parse(value.ts));
}

function validNativeEdge(edge, virtual) {
  return validAnchor(edge) || virtual && edge && Object.keys(edge).sort().join(',') === 'id,ts'
    && edge.id === 0 && typeof edge.ts === 'string' && Number.isFinite(Date.parse(edge.ts));
}

function validNative(value) {
  return value === null || value && Object.keys(value).sort().join(',') === 'f,s'
    && Number.isSafeInteger(value.f) && value.f >= 0 && validAnchor(value.s);
}

function nativeAnchor(raw, channel) {
  const value = decoded(raw);
  if (value?.v === 4 && value.c === channel && value.q === 'native'
    && validNativeEdge(value.b, value.r !== undefined)) return value.b;
  const anchor = { id: value?.id, ts: value?.ts };
  return value?.v === 1 && value.c === channel && (value.s ?? null) === null && validAnchor(anchor) ? anchor : null;
}

function sourceAnchor(ts, id, homeId) {
  return { ts, id, homeId };
}

function validSourceCursor(value, channel, device) {
  const edge = value?.b;
  const validEdge = value?.q === 'native' ? validNativeEdge(edge, value.r !== undefined)
    : edge && Object.keys(edge).sort().join(',') === 'homeId,id,ts'
      && validAnchor({ id: edge.id, ts: edge.ts }) && Number.isSafeInteger(edge.homeId) && edge.homeId >= 0;
  return value && ['b,c,d,n,q,v,w,x', 'b,c,d,n,q,r,v,w,x'].includes(Object.keys(value).sort().join(',')) && value.v === 4
    && (value.r === undefined || ['before', 'after'].includes(value.r))
    && ['native', 'source'].includes(value.q) && value.c === channel && typeof device === 'string'
    && device.length > 0 && value.d === device && Number.isSafeInteger(value.x) && value.x >= 0
    && typeof value.w === 'string' && value.w.length > 0 && value.w.length <= 1000
    && validNative(value.n) && (edge === null || validEdge);
}

function validHome(home, validOpaqueBefore) {
  return home === null || home === false || home && ['b,s', 'b,r,s'].includes(Object.keys(home).sort().join(','))
    && validOpaqueBefore(home.b) && (home.s === null || validAnchor(home.s))
    && (!Object.hasOwn(home, 'r') || validAnchor(home.r));
}

function validProgress(progress, paired) {
  return progress && Object.keys(progress).sort().join(',') === (paired ? 'm,n,o,p,x' : 'm,n,o,x')
    && Number.isSafeInteger(progress.m) && progress.m >= 0 && typeof progress.o === 'boolean'
    && (progress.x === null || Number.isSafeInteger(progress.x) && progress.x >= 0)
    && (!progress.o || progress.x !== null) && validNative(progress.n)
    && (!paired || Number.isSafeInteger(progress.p) && progress.p >= 0);
}

function validEntry(entry) {
  return entry === null || entry && Object.keys(entry).sort().join(',') === 'g,h,id,o,ts'
    && typeof entry.h === 'boolean' && validAnchor({ id: entry.id, ts: entry.ts })
    && (entry.o === null || entry.h && Number.isSafeInteger(entry.o) && entry.o > 0)
    && (entry.g === null || entry.h && Number.isSafeInteger(entry.g) && entry.g > 0);
}

function decode(raw, channel, validOpaqueBefore, target, query) {
  const value = decoded(raw);
  if (!value || !validHome(value.h, validOpaqueBefore)) return null;
  const paired = value.v === 5;
  if (paired) {
    if (Object.keys(value).sort().join(',') !== 'a,e,h,l,q,r,t,v' || value.t !== target || value.q !== query
      || !['before', 'after'].includes(value.r) || value.h === false || !validEntry(value.e)) return null;
  } else if (value.v !== 3 || !['h,l,v', 'a,h,l,v'].includes(Object.keys(value).sort().join(','))) return null;
  if ((paired || Object.hasOwn(value, 'a')) && !validProgress(value.a, paired)) return null;
  const local = value.l;
  if (!local || Object.keys(local).sort().join(',') !== (paired ? 'c,homeId,id,ts' : 'c,id,ts') || local.c !== channel
    || paired && (!Number.isSafeInteger(local.homeId) || local.homeId < 0)) return null;
  return local.ts === null && local.id === null || validAnchor({ ts: local.ts, id: local.id }) ? value : null;
}

function position(home, edge, channel, progress, anchor, direction, target, query) {
  const local = { c: channel, ts: edge?.ts ?? null, id: edge?.id ?? null };
  if (progress?.p !== undefined) return { v: 5, t: target, q: query, r: direction,
    h: home, l: { ...local, homeId: edge?.homeId ?? 0 }, a: progress, e: anchor };
  return { v: 3, h: home, l: local, ...(progress === null ? {} : { a: progress }) };
}

const cursor = (...args) => encoded(position(...args));

module.exports = { encoded, decoded, nativeAnchor, sourceAnchor, validSourceCursor, decode, position, cursor };
