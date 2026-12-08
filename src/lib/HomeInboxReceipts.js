'use strict';

class HomeInboxReceipts {
  static CAPACITY = 2000;

  constructor(getWindows, say) {
    this.getWindows = getWindows;
    this.say = say;
    this.partial = new Map();
  }

  // observe 收到入待递后的分段确认回调，回调返回是否首次落地。
  // observe 返回 false 表示尚未完整落地，部分回执留在入箱去重窗口内。
  receive(key, record, observe) {
    const receipt = this.partial.get(key) || { mice: new Set(), windows: new Set(), observed: false };
    const windows = new Map(this.getWindows().map(window => [window.id, window.workspaceIdentity?.id || window.id]));
    const mouseTargets = record.mouseTargets.filter(id => !receipt.mice.has(windows.get(id)));
    const windowTargets = record.windowTargets.filter(id => !receipt.windows.has(id));
    const targets = new Set([...mouseTargets, ...windowTargets]);
    const pending = { ...record, mouseTargets, windowTargets, targets: record.targets.filter(id => targets.has(id)) };
    const acknowledge = part => {
      for (const id of part.mouseTargets) receipt.mice.add(windows.get(id));
      for (const id of part.windowTargets) receipt.windows.add(id);
      const first = !receipt.observed;
      receipt.observed = true;
      this.partial.set(key, receipt);
      return first;
    };
    const result = observe(pending, acknowledge);
    const finish = complete => {
      if (complete !== false) this.partial.delete(key);
      if (this.partial.size > HomeInboxReceipts.CAPACITY) {
        this.partial.delete(this.partial.keys().next().value);
        this.say?.('warn', '部分收件确认超过入箱去重窗口，最早一条不再保留，窗口外补取可能重复。', { kind: 'home-inbox' });
      }
      return complete;
    };
    return result?.then ? result.then(finish) : finish(result);
  }
}

module.exports = HomeInboxReceipts;
