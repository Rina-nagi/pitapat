import { coarseRoom, emptyRoom } from './roomEvents.js';

// The store holds every window's true state. Whether a window is connected belongs to the
// device, not the window: the App repaints each window stamped with this device's readiness
// (not ready ⇒ disconnected and cannot act). The projection is cached by source object and
// readiness, otherwise every frame would be a fresh object and repaints would run away.
export function createRoomProjection({ store, activeId, isKnown, readyForView, setRooms }) {
  const projected = new Map(), projectCache = new Map();
  const project = (id, room) => {
    const ready = readyForView(), cached = projectCache.get(id);
    if (cached?.room === room && cached.ready === ready) return cached.shown;
    const shown = ready ? { ...room, disconnected: false } : { ...room, disconnected: true, approvalsReady: false };
    projectCache.set(id, { room, ready, shown });
    return shown;
  };
  const publish = (id, room, force = false) => {
    const shown = project(id, room);
    if (projected.get(id) === shown) return;
    if (!force && id !== activeId() && coarseRoom(projected.get(id)) === coarseRoom(shown)) return;
    projected.set(id, shown);
    setRooms(current => ({ ...current, [id]: shown }));
  };
  const reproject = () => { for (const [id, room] of store) publish(id, room, id === activeId()); };
  const write = (id, fn, force = false) => {
    const previous = store.get(id) || emptyRoom(id);
    const next = fn(previous);
    if (next === previous) return;
    store.set(id, next);
    publish(id, next, force);
  };
  const update = (id, fn) => { if (isKnown(id)) write(id, fn); };
  const drop = id => { projected.delete(id); projectCache.delete(id); };
  const keep = ids => { for (const id of [...projected.keys()]) if (!ids.has(id)) drop(id); };
  const room = id => { const stored = store.get(id); return stored ? project(id, stored) : projected.get(id); };
  // 看着那扇的消息在 store 里是实时的，rooms 里可能只是上次粗状态的快照；这一处现取，
  // 切过来第一帧就是最新的（不用等 effect、更不用发请求）。
  const withVisible = (rooms, id) => {
    const visible = id ? room(id) : undefined;
    return visible && rooms[id] !== visible ? { ...rooms, [id]: visible } : rooms;
  };
  return { project, publish, reproject, write, update, drop, keep, room, withVisible };
}