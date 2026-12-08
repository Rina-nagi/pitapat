'use strict';

class ClaudeAssistantBoundary {
  constructor() { this.reset(); }

  reset() {
    this.sessionId = null;
    this.uuid = null;
  }

  observe(event) {
    if (event.parent_tool_use_id != null) return;
    if (event.session_id && event.session_id !== this.sessionId) {
      this.sessionId = event.session_id;
      this.uuid = null;
    }
    if (event.type === 'assistant' && event.parent_tool_use_id === null) {
      this.uuid = typeof event.uuid === 'string' && event.uuid ? event.uuid : null;
    }
  }

  startSignal() {
    return { type: 'background:turn-start', boundary: this.uuid ? { uuid: this.uuid } : { unavailable: true } };
  }
}

module.exports = ClaudeAssistantBoundary;
