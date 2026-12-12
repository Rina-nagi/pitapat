'use strict';

const SpeechText = require('./speech-text');

class VoiceSegment {
  constructor(speaker, id) {
    this.speaker = speaker;
    this.id = id;
    this.state = 'open';
    this.queue = [];
    this.sentences = 0;
    this.current = null;
    this.firstSentAt = null;
    this.heard = false;
    this.text = new SpeechText(item => this.queue.push(item));
  }

  get live() { return this.state === 'open' || this.state === 'ending'; }

  write(text) {
    if (this.state !== 'open') return;
    this.text.write(String(text));
    this.speaker.pump(this);
  }

  flush() {
    if (this.state !== 'open') return;
    this.text.flush();
    this.speaker.pump(this);
  }

  end() {
    if (this.state !== 'open') return;
    const tail = this.text.end();
    if (tail) this.queue.push({ text: '', ...tail });
    this.state = 'ending';
    this.speaker.pump(this);
  }

  stop() { this.speaker.stop(this); }
}

module.exports = VoiceSegment;
