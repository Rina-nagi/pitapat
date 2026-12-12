// The order-number prefix table: the home's project list, plus the prefixes an outside
// home's configuration adds (an order track that is no project). One read at a time, so a
// burst of unread order numbers shares the read already in flight; the read part is
// replaced whole when a read lands and kept as it was when one does not.
const ASK_MS = 20000;

class HomePrefixTable {
  constructor({ kind, orderPrefixes, projects, current, running = () => true, say }) {
    this.configured = kind === 'mousecrew' ? [] : [...(orderPrefixes || [])];
    this.list = [...this.configured];
    this.projects = projects;
    this.current = current;
    this.running = running;
    this.say = say;
    this.read = null;
    this.askedAt = new Map();
    this.failed = false;
  }

  // The presence tick reads on every round; a line naming an unread order number asks
  // with that prefix, at most once every twenty seconds. Waiting on a read somebody else
  // started does not count as having asked: that request may have gone out before this
  // line's own project existed, so it gets a second chance once the wait is over.
  refresh(controller, why = '', prefix = null) {
    const now = Date.now();
    if (prefix !== null) {
      const asked = this.askedAt.get(prefix);
      if (asked !== undefined && now - asked < ASK_MS) return null;
    }
    if (!this.read) {
      if (prefix !== null) this.askedAt.set(prefix, now);
      this.read = this._read(controller, why).finally(() => { this.read = null; });
    }
    return this.read;
  }

  // Resolves whether the table was read this time: a line waiting on a read that brought
  // nothing must fall to the main window instead of asking again for itself.
  async _read(controller, why) {
    if (!controller || !this.current(controller)) {
      if (why) this.say('warn', `单号前缀读取作废${this._note(why)}：家桥没连着`);
      return false;
    }
    try {
      const projects = await this.projects(controller);
      if (!this.current(controller)) {
        if (why) this.say('warn', `单号前缀读取作废${this._note(why)}：读到一半断了`);
        return false;
      }
      if (!Array.isArray(projects) || projects.some(row => typeof row?.prefix !== 'string' || !/^[A-Z]{2,5}$/.test(row.prefix))) {
        throw new Error('invalid_projects');
      }
      this.list.splice(0, this.list.length, ...new Set([...this.configured, ...projects.map(row => row.prefix)]));
      this.failed = false;
      return true;
    } catch (error) {
      const code = error?.code;
      if (code === 'aborted') {
        // The bridge is what owns the log: it still being up means this read was cut off
        // mid-flight, while a destroyed bridge must write nothing to its closed log.
        if (this.running() && (why || !this.failed)) this.say('warn', `单号前缀读取作废${this._note(why)}：断线了`);
        this.failed = true;
        return false;
      }
      // A read a line asked for always says so; the once-per-outage line is for the
      // presence tick, which would otherwise repeat it every twenty seconds.
      if (this.current(controller) && (why || !this.failed)) {
        this.say('warn', `${code === 'timeout' ? '单号前缀读取超时' : '单号前缀读取失败'}${this._note(why)}，保留上次结果，稍后重试`);
      }
      this.failed = true;
      return false;
    }
  }

  _note(why) { return why ? `（${why}）` : ''; }
}

module.exports = HomePrefixTable;
