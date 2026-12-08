'use strict';

const { REMINDER_PREFIX } = require('./app-reminder');

// A reply whose first line opens with a bracketed header the shape of the app's own
// message envelopes is the model writing a message it never received. Recognized by
// shape alone — there is no header table, and nothing in brackets is matched by name.

const BRACKET_OPENERS = { '[': ']', '【': '】' };
const HEAD_MAX_CHARS = 30;
const QUOTED_CHARS = 40;
const CHECKBOX_HEADS = new Set(['', ' ', 'x', 'X']);

function firstLine(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

// The first non-empty line of a bracket-shaped fabrication, or null. Shape: opener
// bracket, its pair on the same line, 1–30 characters inside, checkboxes excluded.
function fabricatedOpenerLine(text) {
  const line = firstLine(text);
  if (!line) return null;
  const closer = BRACKET_OPENERS[line[0]];
  if (!closer) return null;
  const end = line.indexOf(closer, 1);
  if (end < 0) return null;
  const head = line.slice(1, end);
  if (head.length < 1 || head.length > HEAD_MAX_CHARS) return null;
  if (CHECKBOX_HEADS.has(head)) return null;
  return line;
}

function clipped(text, count) {
  return [...text].slice(0, count).join('');
}

function fabricatedOpenerReminder(line) {
  return `${REMINDER_PREFIX}上一轮你回复开头那段（「${clipped(line, QUOTED_CHARS)}」）是你自己写的，不是收到的消息；收到的消息只有 App 真递进来的那些，照现场核过的状态办。`;
}

// One note per window at a time: remembered when a turn's reply is recognized,
// prefixed once into the next new turn's prompt, dropped on consumption, on a
// session change, or with the process — it is only a reminder, never a message.
class FabricatedOpenerNote {
  constructor() {
    this.pending = null;
  }

  note(job, content) {
    if (!job?.localSessionId) return;
    // A note left over from a rotated session is dead: it can never be delivered,
    // and it must not block the new session's own fabrication from being remembered.
    if (this.pending && this.pending.localSessionId !== job.localSessionId) this.drop();
    if (this.pending) return;
    const line = fabricatedOpenerLine(content);
    if (!line) return;
    this.pending = { localSessionId: job.localSessionId, reminder: fabricatedOpenerReminder(line) };
  }

  reminderFor(job) {
    const note = this.pending;
    if (!note || note.localSessionId !== job?.localSessionId) return null;
    if (job.opts.verbatim) return null;
    if (typeof job.opts.source === 'string' && job.opts.source.startsWith('meeting:')) return null;
    return note;
  }

  consume(note) {
    if (note && this.pending === note) this.pending = null;
  }

  drop() {
    this.pending = null;
  }
}

module.exports = { fabricatedOpenerLine, fabricatedOpenerReminder, FabricatedOpenerNote };
