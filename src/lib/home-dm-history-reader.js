'use strict';

const { MATCH_LIMIT } = require('./home-dm-matches');
const historyOrder = require('./history-order');
const { encoded, position } = require('./home-dm-history-cursor');
const { compare, entryAnchor, entryAt, localEdge } = require('./home-dm-history-rows');

function visibleEntries(view, original, snapshot, source, limit, direction, progress) {
  const lower = view.home[direction.more] !== null ? direction.far(view.home.messages)?.ts : null;
  const inside = row => lower == null || (direction.forward ? row.ts <= lower : row.ts >= lower);
  const local = snapshot.rows.filter(inside);
  const lateKeys = [...new Set(view.pending.filter(row => row.pairGeneration > progress.p).map(source.key).filter(Boolean))];
  const localKeys = lateKeys.length ? source.localKeys(lateKeys) : new Set();
  const native = view.pending.filter(row => !(row.pairGeneration > progress.p && localKeys.has(source.key(row))));
  const keys = new Set(native.map(source.key).filter(Boolean));
  const entries = local.filter(row => !view.imported.has(row.id)
    && (!source.key(row) || !keys.has(source.key(row)) && !view.elsewhere.has(source.key(row))))
    .map(row => ({ row, home: false }));
  const floor = local.length === limit && snapshot.more(direction.far(local), direction) ? direction.far(local) : null;
  const within = entry => !floor || direction.sign * compare(entry, { row: floor }) <= 0;
  entries.push(...native.map(row => ({ row, home: true })).filter(within));
  entries.push(...(original?.messages || []).filter(inside).map(row => ({ row, home: true, original: true })).filter(within));
  return { entries, local, native };
}

function nextNative(view, selected, native, direction) {
  const shown = selected.filter(entry => entry.home && !entry.original);
  return shown.length === native.length ? (view.home[direction.more] === null ? null : { b: view.home[direction.more], s: null })
    : { b: view.state.b, s: shown.length ? { id: direction.far(shown).row.id, ts: direction.far(shown).row.ts } : view.state.s };
}

function advanceProgress(value, selected, edge, direction, source) {
  const progress = { ...value.progress };
  const native = selected.filter(entry => entry.home && !entry.original).map(entry => entry.row);
  if (native.length) {
    const first = direction.far(native);
    progress.n = { s: { ts: first.ts, id: first.id }, f: Math.max(progress.n?.f || 0,
      ...native.filter(row => !source.originId(row)).map(row => row.id)) };
  }
  progress.m = value.snapshot.version;
  progress.o = !!value.original && (value.original[direction.more] !== null || value.original.messages.some(row => !edge?.id
    || direction.sign * compare({ row, original: true }, { row: edge, home: false }) > 0));
  return progress;
}

async function candidates(source, before, limit, direction) {
  let state = before ? before.h : { b: null, s: null }, edge = before?.l;
  const progress = before?.a ? { ...before.a } : { m: before ? 0 : source.version(), x: null, n: null, o: false };
  if (state?.r) state = null;
  while (true) {
    const snapshot = await source.snapshot(edge, limit, direction);
    const recovering = !!before && (progress.o || snapshot.version > progress.m || !!before.h?.r);
    if (recovering && progress.x === null) progress.x = progress.m;
    let original = recovering ? await source.originals(edge, progress, before.v === 5 ? true : null, limit, direction) : null;
    const scope = progress.x === null || !original && recovering ? null : source.scope(edge, progress, direction);
    if (state?.s) state = { b: source.nativeCursor(state.s), s: null };
    const anchor = before?.v === 5 && before.e ? entryAt(before.e)
      : before && (state === null || state.b === null) && (state?.s || before.l.id)
        ? { row: state?.s || before.l, home: !!state?.s } : null;
    let view = await source.view(state, anchor, limit, snapshot, scope, progress, direction);
    if (!original && before && view.capable !== false
      && (view.pending.some(row => row.sourceId > progress.m) || view.imported.size > 0
        && (progress.x !== null || snapshot.rows.some(row => view.imported.has(row.id)
          && !view.pending.some(copy => copy.sourceId === row.id))))) {
      if (progress.x === null) progress.x = progress.m;
      original = await source.originals(edge, progress, view.capable, limit, direction);
    }
    if (original) {
      if (!scope && view.state !== null) view = { ...view, ...await source.native(
        view.state, anchor, limit, source.scope(edge, progress, direction), direction) };
      view = { ...view, capable: true };
    }
    if (!original && recovering) progress.x = before?.a?.x ?? null;
    const visible = visibleEntries(view, original, snapshot, source, limit, direction, progress);
    if (visible.entries.length || visible.local.length < limit || !snapshot.more(direction.far(visible.local), direction))
      return { ...visible, view, original, snapshot, progress, edge };
    edge = direction.far(visible.local);
    state = view.state;
  }
}

function continuation(value, selected, before, source, channel, target, direction) {
  const floor = direction.far(selected), { local, native, view } = value;
  const shown = new Set(selected.filter(entry => entry.home).map(entry =>
    entry.row.sourceId ?? (view.capable === true ? null : source.originId(entry.row))));
  const consumed = floor ? local.filter(row => view.imported.has(row.id) && shown.has(row.id)
    || direction.sign * compare({ row, home: false }, floor) <= 0) : local;
  const edges = [...consumed.map(row => localEdge({ row, home: false })), ...selected.filter(entry => entry.original).map(localEdge)]
    .sort((a, b) => compare({ row: a }, { row: b }) || a.homeId - b.homeId);
  const edge = direction.far(edges) || value.edge;
  const home = nextNative(view, selected, native, direction);
  const progress = advanceProgress(value, selected, edge, direction, source);
  const point = position(home, edge, channel, progress, floor ? entryAnchor(floor) : before?.e ?? null,
    direction.field, target, source.binding);
  return { point, more: home !== null || progress.o || value.snapshot.more(edge, direction) };
}

async function readAttempt(source, before, limit, direction, channel, target) {
  let frame = before, more = true;
  const entries = [], positions = [];
  const needed = limit + 1;
  while (entries.length < needed && more) {
    const batch = Math.min(MATCH_LIMIT, needed - entries.length);
    const value = await candidates(source, frame, batch, direction);
    if (value.snapshot.version !== source.version()) return null;
    value.entries.sort(compare);
    const selected = direction.take(value.entries, batch);
    const ordered = direction.forward ? selected : [...selected].reverse();
    for (let index = 0; index < ordered.length; index++) {
      const prefix = direction.chronological(ordered.slice(0, index + 1));
      positions.push(continuation(value, prefix, frame, source, channel, target, direction));
      entries.push(ordered[index]);
    }
    const next = ordered.length ? positions.at(-1) : continuation(value, [], frame, source, channel, target, direction);
    if (next.more && !ordered.length && encoded(next.point) === encoded(frame)) throw new Error('invalid_home_history');
    frame = next.point;
    more = next.more;
  }
  const chosen = entries.slice(0, limit), points = positions.slice(0, limit);
  const end = points.at(-1);
  return { messages: source.project(direction.chronological(chosen)),
    continuation: end && entries.length > limit ? encoded(end.point) : null,
    positions: direction.chronological(points.map(value => encoded(value.point))) };
}

function createHomeDmHistoryReader({ sources }) {
  async function page(id, target, channel, before, limit, forward) {
    const source = sources.open({ id, target, channel }), direction = historyOrder(forward);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await readAttempt(source, before, limit, direction, channel, target);
      if (result) return result;
    }
    throw Object.assign(new Error('local_history_unavailable'), { code: 'local_history_unavailable' });
  }

  function seed(id, target, channel, entry, progress, forward) {
    const source = sources.open({ id, target, channel }), direction = historyOrder(forward);
    return position(source.start(entry, progress, direction), localEdge(entry), channel,
      { ...progress }, entryAnchor(entry), direction.field, target, source.binding);
  }

  return { page, seed, project: (id, target, channel, entries) => sources.open({ id, target, channel }).project(entries) };
}

module.exports = { createHomeDmHistoryReader };
