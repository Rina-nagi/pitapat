'use strict';

const BYTES_PER_MS = 32;
const STEPS = ['transcribed', 'sent', 'firstChar', 'speakSent', 'firstAudio'];

// 只记编号和毫秒，⛔ 记她和鼠说的字。
class CallLatency {
  constructor({ call, window, say, now = () => Date.now() }) {
    this.call = call;
    this.window = window;
    this.say = say;
    this.now = now;
    this.bytes = 0;
    this.current = null;
  }

  heard(bytes) { this.bytes += bytes; }

  begin(endMs) {
    this.flush();
    const behind = Number.isFinite(endMs) ? Math.max(0, this.bytes / BYTES_PER_MS - endMs) : 0;
    this.current = { t0: this.now() - behind, marks: {} };
    this.mark('transcribed');
  }

  mark(step) {
    const current = this.current;
    if (!current || current.marks[step] !== undefined) return;
    current.marks[step] = Math.max(0, Math.round(this.now() - current.t0));
    if (step === 'firstAudio') this.flush();
  }

  flush() {
    const current = this.current;
    if (!current) return;
    this.current = null;
    const steps = STEPS.map(step => `${step}=${current.marks[step] ?? '-'}`).join(' ');
    this.say('info', `call=${this.call} window=${this.window} ${steps}`);
  }
}

module.exports = CallLatency;
