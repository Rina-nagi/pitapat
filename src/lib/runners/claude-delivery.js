// 「这一轮开头那句、这一轮的插话，Claude Code 收下没有」的账。
// Claude Code 带 --replay-user-messages 起，收到的每条 user 消息回显一次，
// 回显是「收下了」的唯一凭据：一轮的开头那句收下以后插话才写得进去，插话
// 按 FIFO 对上回显。收尾时开头那句还没等到回显、这一轮又是按停收的尾，
// 那句就没进 Claude Code（它只记一行 [Request interrupted by user]）。

const crypto = require('node:crypto');

class ClaudeDelivery {
  static content(text, images = []) {
    if (!images.length) return text;
    return [
      { type: 'text', text },
      ...images.map((image) => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mimeType, data: image.data },
      })),
    ];
  }

  constructor() {
    this.pendingInterjections = [];
    this.turnOpenerDelivered = false;
    this.pendingOpener = null;
    this.abortRequested = false;
  }

  resetProcess() {
    this.pendingInterjections = [];
    this.turnOpenerDelivered = false;
    this.pendingOpener = null;
  }

  // 一轮开头甩出去就等着被回显认领。插话 followup 那一路没有这一句，不置位。
  startTurn(text) {
    this.abortRequested = false;
    this.turnOpenerDelivered = false;
    this.pendingOpener = text;
  }

  interject(proc, text, images = []) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    this.pendingInterjections.push(text);
    try {
      proc.stdin.write(`${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: ClaudeDelivery.content(text, images) },
      })}\n`);
    } catch (error) {
      this.pendingInterjections.pop();
      throw error;
    }
  }

  clear() {
    this.pendingInterjections = [];
  }

  ready() {
    return this.turnOpenerDelivered;
  }

  markAbort() {
    this.abortRequested = true;
  }

  // 插话先按 FIFO 认领；只有仍待回显的开头才算收下。
  claimReplay(text) {
    if (this.pendingInterjections[0] === text) {
      this.pendingInterjections.shift();
      return { type: 'interjection:delivered', text };
    }
    if (this.pendingOpener === null || text !== this.pendingOpener) return null;
    this.turnOpenerDelivered = true;
    this.pendingOpener = null;
    return { type: 'prompt:accepted' };
  }

  // 按停收尾时，开头原文仍待回显，说明它还没被收下。
  settleResult() {
    const result = {
      abortRequested: this.abortRequested,
      openerUndelivered: this.abortRequested && this.pendingOpener !== null,
    };
    this.abortRequested = false;
    this.pendingOpener = null;
    if (!this.pendingInterjections.length) this.turnOpenerDelivered = false;
    return result;
  }
}

module.exports = ClaudeDelivery;