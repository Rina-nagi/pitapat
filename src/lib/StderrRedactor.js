const { StringDecoder } = require('node:string_decoder');
const { redactSecrets } = require('./start-failure');

// One stderr chunk can end in the middle of a token: the window token is 43
// base64url characters, the main token 64 hex characters, so a split token is whole
// in neither chunk and redacting each chunk alone would let both halves through.
// The trailing run of token characters is held until the next chunk (or the end) so
// the two halves are redacted together. 63 characters is the most that can sit in
// the earlier chunk: 64 - 1 for the main token.
const HELD_TAIL = 63;
const TOKEN_CHARACTER = /[A-Za-z0-9_-]/;

class StderrRedactor {
  constructor() {
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
    this.ended = false;
  }

  push(raw) {
    const decoded = this.decoder.write(raw);
    // Data after the stream ended has nothing left to be joined with.
    if (this.ended) return redactSecrets(decoded);
    if (!decoded) return '';
    const text = this.pending + decoded;
    let held = text.length;
    while (held > 0 && text.length - held < HELD_TAIL && TOKEN_CHARACTER.test(text[held - 1])) {
      held -= 1;
    }
    this.pending = text.slice(held);
    return redactSecrets(text.slice(0, held));
  }

  end() {
    if (this.ended) return '';
    this.ended = true;
    const text = this.pending + this.decoder.end();
    this.pending = '';
    return redactSecrets(text);
  }
}

module.exports = StderrRedactor;