const crypto = require('node:crypto');

class BrowserCommandClient {
  constructor(parentPort) {
    this.parentPort = parentPort;
    this.pending = new Map();
    this.onMessage = (event) => this._receive(event.data);
    parentPort.on('message', this.onMessage);
  }

  request(command, args = {}) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      try {
        this.parentPort.postMessage({
          type: 'browser:request', requestId, command, args,
        });
      } catch (error) {
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  _receive(message) {
    if (!message || message.type !== 'browser:response'
        || typeof message.requestId !== 'string') return;
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    this.pending.delete(message.requestId);
    if (typeof message.error === 'string') pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }

  destroy() {
    this.parentPort.off('message', this.onMessage);
    for (const { reject } of this.pending.values()) {
      reject(new Error('Browser command channel closed'));
    }
    this.pending.clear();
  }
}

module.exports = BrowserCommandClient;
