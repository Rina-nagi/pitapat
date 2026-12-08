'use strict';

// 键先按起进程那一格分再按种类去重：迟拒归在记账的那次起进程上，起过新进程以后
// 迟到的旧拒不能占住键，不然新进程这次坏了的提示会被旧拒顶掉、一行都不画。
// 显示过的条目留在原地占位：同一次起进程里同种类的提示只说一次，编号也跟着
// 一直涨，不随每次显示重来。

class ClaudeWorkspaceNotices {
  constructor() {
    this.entries = new Map();
    this.serial = 0;
    this.pending = false;
  }

  clear() {
    this.entries.clear();
    this.pending = false;
  }

  notice(key, text, session) {
    let perKey = this.entries.get(session);
    if (!perKey) {
      perKey = new Map();
      this.entries.set(session, perKey);
    }
    if (perKey.has(key)) return;
    perKey.set(key, { id: `workspace-hook-${++this.serial}`, text, shown: false });
    this.pending = true;
  }

  drain(session, signals) {
    if (!this.pending) return;
    this.pending = false;
    for (const [entrySession, perKey] of this.entries) {
      if (entrySession !== session) continue;
      for (const entry of perKey.values()) {
        if (entry.shown) continue;
        entry.shown = true;
        signals.push({ type: 'flow', id: entry.id, kind: 'process', text: entry.text });
      }
    }
  }
}

module.exports = ClaudeWorkspaceNotices;
