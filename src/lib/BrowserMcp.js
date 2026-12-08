const TOOLS = new Set([
  'navigate', 'back', 'snapshot', 'click', 'fill', 'type', 'press', 'screenshot', 'state',
]);

class BrowserMcp {
  constructor({ client, manager, publishOwner }) {
    this.client = client;
    this.manager = manager;
    this.publishOwner = publishOwner;
    this.owner = null;
    this.inFlight = 0;
    this.releasePending = false;
    this.onState = ({ agent, state }) => {
      if (agent !== this.owner || !['idle', 'error', 'stopped'].includes(state)) return;
      this.releasePending = true;
      this.releaseIfSettled();
    };
    manager.on('state', this.onState);
  }

  async call(agent, tool, args = {}) {
    if (typeof agent !== 'string' || !this.manager.get(agent)) {
      throw new Error('Browser MCP caller is not a configured mouse');
    }
    if (!TOOLS.has(tool)) throw new Error(`Unknown browser tool: ${String(tool)}`);
    if (this.owner && (this.owner !== agent || this.releasePending)) {
      const display = this.manager.get(this.owner)?.displayName || this.owner;
      throw new Error(`Browser is being used by ${display}`);
    }
    if (!this.owner) {
      this.releasePending = false;
      this.setOwner(agent);
    }
    this.inFlight += 1;
    try {
      return await this.client.request(tool, args);
    } finally {
      this.inFlight -= 1;
      this.releaseIfSettled();
    }
  }

  releaseIfSettled() {
    if (!this.releasePending || this.inFlight !== 0) return;
    this.releasePending = false;
    this.setOwner(null);
  }

  setOwner(agent) {
    if (this.owner === agent) return;
    this.owner = agent;
    const displayName = agent ? this.manager.get(agent)?.displayName : null;
    this.publishOwner({
      type: 'browser_owner', agent,
      ...(displayName ? { displayName } : {}),
    });
  }

  ownerState() {
    const displayName = this.owner ? this.manager.get(this.owner)?.displayName : null;
    return {
      owner: this.owner,
      ...(displayName ? { displayName } : {}),
      releasePending: this.releasePending,
    };
  }

  destroy() {
    this.manager.off('state', this.onState);
    this.releasePending = false;
    this.setOwner(null);
  }
}

module.exports = BrowserMcp;
