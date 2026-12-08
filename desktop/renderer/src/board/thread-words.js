const states = [
  { key: 'discussing', text: '讨论中', words: ['discussing', '讨论中', 'idea', '新想法'] },
  { key: 'building', text: '施工中', words: ['building', '施工中', 'doing', '进行中'] },
  { key: 'done', text: '完成', words: ['done', '完成', '已完成'] },
];
const stateOf = status => states.find(state => state.words.includes(status));

export const threadDiscussing = thread => stateOf(thread?.status)?.key === 'discussing';
export const threadLogPhase = thread => (threadDiscussing(thread) ? 'discussing' : 'current');
export const threadBuilding = thread => stateOf(thread?.status)?.key === 'building';
export const threadFinished = thread => stateOf(thread?.status)?.key === 'done';
export const threadStatusText = status => stateOf(status)?.text || status || '—';
export const threadStatusClass = status => stateOf(status) ? `status-${stateOf(status).key}` : '';

export function threadAwaitingFinish(thread) {
  return thread?.kind === 'main' && threadBuilding(thread)
    && thread.progress?.total > 0 && thread.progress.done === thread.progress.total;
}
