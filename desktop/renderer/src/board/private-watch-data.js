const privateStates = { idea: '新想法', doing: '进行中', done: '完成' };
const watchStates = {
  active: { label: '正常', note: '还没到点' },
  firing: { label: '到点了', note: '等窗口空' },
  done: { label: '已响', note: '' },
};
const stopReasons = { unwatched: '手动停的', thread_done: '线做完了', thread_archived: '线归档了', thread_gone: '线没了' };

export function privateStatus(status) {
  return Object.hasOwn(privateStates, status) ? privateStates[status] : status;
}

export function groupPrivateThreads(threads) {
  const groups = new Map();
  for (const thread of threads) {
    if (!groups.has(thread.owner)) groups.set(thread.owner, []);
    groups.get(thread.owner).push(thread);
  }
  return [...groups].map(([owner, items]) => ({ owner, items: items.toSorted((a, b) => Number(a.status === 'done') - Number(b.status === 'done')) }));
}

export function isLiveWatch(watch) {
  return watch.state === 'active' || watch.state === 'firing';
}

export function sortWatches(watches) {
  return watches.toSorted((a, b) => {
    const liveA = isLiveWatch(a), liveB = isLiveWatch(b);
    if (liveA !== liveB) return liveA ? -1 : 1;
    return liveA ? Date.parse(a.fire_at) - Date.parse(b.fire_at) : Date.parse(b.ended_at) - Date.parse(a.ended_at);
  });
}

export function watchStatus(watch) {
  if (watch.state === 'stopped') return { label: '已停', note: Object.hasOwn(stopReasons, watch.ended_why) ? stopReasons[watch.ended_why] : watch.ended_why || '' };
  return Object.hasOwn(watchStates, watch.state) ? watchStates[watch.state] : { label: watch.state, note: '' };
}

export function watchTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const pad = number => String(number).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
