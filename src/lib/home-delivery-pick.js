'use strict';

// 这一扇窗这一拍该递哪一批：能插进正在跑的那一轮就插，否则递后台那一批。
// 只挑「哪一批」——待递行、递话、记账都归 HomeDelivery。
function pickBatch({ pending, selected, status = null, decide }) {
  if (selected?.interject) return null;
  const reserved = new Set([
    ...(selected?.background || []),
    ...(selected?.interject || []),
  ].map(item => item.id));
  const interjectionIndex = pending.findIndex(item => {
    if (reserved.has(item.id)) return false;
    const decision = decide(item);
    return decision.ready && decision.mode === 'interject';
  });
  if (interjectionIndex >= 0) {
    const first = pending[interjectionIndex];
    const firstDecision = decide(first);
    const batch = [];
    if (interjectionIndex > 0 && first.kind === 'group') {
      for (let index = 0; index <= interjectionIndex; index++) {
        const item = pending[index];
        if (!reserved.has(item.id) && item.kind === 'group' && item.room === first.room) batch.push(item);
      }
    } else {
      batch.push(first);
    }
    for (let index = interjectionIndex + 1; index < pending.length; index++) {
      const item = pending[index];
      if (first.kind !== 'group' || item.kind !== 'group' || item.room !== first.room) break;
      if (reserved.has(item.id)) continue;
      const decision = decide(item);
      if (!decision.ready || decision.mode !== firstDecision.mode) break;
      batch.push(item);
    }
    return { mode: 'interject', batch, reason: firstDecision.reason };
  }
  if (selected?.background) return null;
  const backgroundIndex = status?.washLocked
    ? pending.findIndex(item => !reserved.has(item.id) && decide(item).ready)
    : 0;
  if (backgroundIndex < 0) return null;
  const first = pending[backgroundIndex];
  const firstDecision = decide(first);
  if (!firstDecision.ready) return null;
  const batch = [first];
  for (let index = backgroundIndex + 1; index < pending.length; index++) {
    const item = pending[index];
    if (first.kind !== 'group' || item.kind !== 'group' || item.room !== first.room) break;
    const decision = decide(item);
    if (!decision.ready || decision.mode !== firstDecision.mode) break;
    batch.push(item);
  }
  return { mode: 'background', batch };
}

module.exports = { pickBatch };