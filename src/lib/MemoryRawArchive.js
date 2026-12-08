'use strict';

// 原话的内存索引：一个工作区头一回用时整份读一次（ConversationRepository.entries），之后按消息 id 往后补
// （ConversationRepository.after）；撤回删话一响（deleteMessages 的通知）就把含这批 id 的工作区作废，
// 下回整份重读。只缓存投影后的原话，不留判断；小写在这里算一次，每轮扫的是这一份。

const lowerOf = (row) => ({ messageId: row.messageId, at: row.at, speaker: row.speaker, content: row.content,
  lower: String(row.content).toLowerCase(), windowId: row.windowId, channel: `dm-${row.windowId}` });

const keyOf = (scope) => `${scope.partition}\u0000${scope.workspaceId}`;

class MemoryRawArchive {
  constructor({ repository }) {
    this.repository = repository;
    this.cache = new Map();
    this.generations = new Map();
    repository.onDelete((messageIds) => this.invalidate(messageIds));
    repository.onScopeChange(scopes => this.invalidateScopes(scopes));
  }

  // 回这一份快照和它的代号：录块前再对一次代号，对不上（中途撤回了）就不拼。
  read(scope) {
    const key = keyOf(scope);
    let state = this.cache.get(key);
    if (state) {
      const added = this.repository.after(scope, state.maxId).map(lowerOf);
      if (added.length) {
        state.entries = state.entries.concat(added);
        state.maxId = Math.max(state.maxId, ...added.map((row) => row.messageId));
      }
    } else {
      const entries = this.repository.entries(scope).map(lowerOf);
      const ids = entries.map((row) => row.messageId);
      state = { entries, minId: ids.length ? Math.min(...ids) : 0, maxId: ids.length ? Math.max(...ids) : 0 };
      this.cache.set(key, state);
    }
    return { entries: state.entries, generation: this.generation(scope) };
  }

  generation(scope) {
    return this.generations.get(keyOf(scope)) || 0;
  }

  invalidateScopes(scopes) {
    for (const scope of scopes) {
      const key = keyOf(scope);
      this.cache.delete(key);
      this.generations.set(key, (this.generations.get(key) || 0) + 1);
    }
  }

  // 缓存里够不着这批 id 的工作区不必重读；够得着的整份作废（哪怕删话的事务后来回滚了，重读也对）。
  invalidate(messageIds) {
    const ids = messageIds.map(Number).filter(Number.isInteger);
    if (!ids.length) return;
    const low = Math.min(...ids);
    const high = Math.max(...ids);
    for (const [key, state] of this.cache) {
      if (state.maxId < low || state.minId > high) continue;
      this.cache.delete(key);
      this.generations.set(key, (this.generations.get(key) || 0) + 1);
    }
  }
}

module.exports = MemoryRawArchive;