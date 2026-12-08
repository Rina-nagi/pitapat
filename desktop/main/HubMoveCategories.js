'use strict';

class HubMoveCategories {
  static list = Object.freeze([
    { id: 'archive', method: '_attempt' },
    { id: 'memory', method: '_memoryAttempt' },
    { id: 'board', method: '_boardAttempt', formerHome: true },
    { id: 'group', method: '_groupAttempt', formerHome: true },
    { id: 'custody', method: '_custodyAttempt', formerHome: true },
  ]);

  static categories(progress) {
    return progress?.categories ?? (progress ? { archive: { status: progress.status, reason: progress.reason,
      ...(progress.windows ? { windows: progress.windows } : {}) } } : {});
  }

  static summary(values) {
    const states = HubMoveCategories.list.map(({ id }) => values[id] ?? { status: 'pending', reason: null });
    const unfinished = values.archive?.status === 'partial' ? values.archive
      : states.find(state => state.status === 'blocked')
        ?? states.find(state => state.status === 'partial') ?? states.find(state => state.status !== 'done');
    return unfinished ? { status: unfinished.status, reason: unfinished.reason ?? null,
      ...(unfinished.status === 'partial' ? { windows: values.archive?.windows ?? [] } : {}) }
      : { status: 'done', reason: null };
  }
}

module.exports = HubMoveCategories;
