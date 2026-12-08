'use strict';

// raw-event.js — the gray line for events no runner branch claimed (鼠壳
// 4.5 事件全显示). Given an event the runner did not translate into a signal
// and that is not on the runner's know-silent list, build the one-line text
// the terminal draws: `<type>/<subtype> · <the most human-ish field>`. Field
// names that smell like keys or secrets never make it into the line — the
// event is scrubbed while it is still structured, before any prose pick or
// JSON fallback reads it, so a secret cannot leak by being stringified first.
//
// SHARED by the Claude and pi runners: the contract asks for byte-identical
// behavior, so the shape rule lives once here. The per-runner know-silent
// lists live next to each runner in <runner>-silent.js (runner-specific).
//
// Row identity: a raw row is a one-shot line — nothing ever updates it —
// so its id is a fresh UUID, not a per-runner serial. A runner rebuilt by the
// App/backend can never re-issue an id a persisted history row already owns.

const crypto = require('node:crypto');

const MAX_TEXT = 240;

// A field is sensitive by NAME — the value is dropped before it can be read
// as prose. Matched against every key we walk, nested included.
const SENSITIVE_KEY = /token|secret|api[-_]?key|password|credential|authoriz|bearer|signature/i;

// First string field whose name says "this is the human part" wins.
const PROSE_KEYS = ['message', 'text', 'error', 'result', 'reason', 'status', 'detail', 'errorMessage'];

function scrubbed(value) {
  if (Array.isArray(value)) return value.map(scrubbed);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = SENSITIVE_KEY.test(key) ? '…' : scrubbed(val);
    return out;
  }
  return value;
}

// First string in PROSE_KEY order, one nesting level deep
// (control_response.response.error, response.error …).
function pickProse(event) {
  for (const key of PROSE_KEYS) {
    const value = event[key];
    if (typeof value === 'string' && value.trim()) return { key, text: value.trim() };
  }
  for (const [outer, value] of Object.entries(event)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const key of PROSE_KEYS) {
      const inner = value[key];
      if (typeof inner === 'string' && inner.trim()) return { key: null, text: inner.trim() };
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        for (const deep of PROSE_KEYS) {
          const leaf = inner[deep];
          if (typeof leaf === 'string' && leaf.trim()) return { key: null, text: leaf.trim() };
        }
      }
    }
  }
  return null;
}

// One line: scalar fields first (id-ish identity of the event), then compact
// JSON of the rest when scalars alone say nothing. Every field the prose pick
// did not consume stays in — including non-string prose-keyed fields like
// `error: { code: 503 }`, which are exactly what she wants to see.
function compactShape(event, consumedKey) {
  const skip = new Set(['type', 'subtype', 'uuid', 'session_id', 'request_id', 'parent_tool_use_id']);
  if (consumedKey) skip.add(consumedKey);
  const scalars = [];
  const rest = {};
  for (const [key, value] of Object.entries(event)) {
    if (skip.has(key)) continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) scalars.push(`${key}=${value}`);
    else if (value !== null) rest[key] = value;
  }
  const keys = Object.keys(rest);
  if (scalars.length) {
    return scalars.join(' ') + (keys.length ? ` · ${JSON.stringify(rest)}` : '');
  }
  if (!keys.length) return '';
  return JSON.stringify(rest);
}

// Clip by code points (same counting as runners/clip.js) — a UTF-16 slice can
// split a non-BMP character and the count would lie.
function clip(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  const characters = Array.from(flat);
  if (characters.length <= MAX_TEXT) return flat;
  return `${characters.slice(0, MAX_TEXT).join('')}…截断 ${characters.length - MAX_TEXT} 字`;
}

function eventLabel(event) {
  const type = typeof event?.type === 'string' ? event.type : 'unknown';
  const subtype = typeof event?.subtype === 'string' ? event.subtype : null;
  return subtype ? `${type}/${subtype}` : type;
}

// `rawSignal(event)` → the flow signal a runner emits for an unclaimed event.
// kind 'raw' is what boardRows draws as the gray row and what the
// conversation view deliberately skips.
function rawSignal(event) {
  const obj = event && typeof event === 'object' ? event : {};
  const label = eventLabel(obj);
  const clean = scrubbed(obj);
  const prose = pickProse(clean);
  const shape = compactShape(clean, prose?.key);
  const body = [prose?.text, shape].filter(Boolean).join(' · ');
  return {
    type: 'flow', id: `raw-${crypto.randomUUID()}`, kind: 'raw',
    text: body ? `${label} · ${clip(body)}` : label,
  };
}

// An unknown content block inside a message whose type IS known — the line
// names the container and keeps the block itself, scrubbed while structured.
function rawBlockSignal(owner, block) {
  return rawSignal({
    type: owner, subtype: `block:${(block && block.type) || 'unknown'}`, block,
  });
}

// One row per content block outside the caller's known set — the same
// block-level contract both runners apply at their message boundary.
function unknownBlockSignals(owner, content, knownTypes) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => !knownTypes.includes(block && block.type))
    .map((block) => rawBlockSignal(owner, block));
}

// Know-silent lists match on (type, optional subtype, optional predicate).
function isSilent(list, event) {
  return list.some((entry) => {
    if (entry.type !== event?.type) return false;
    if (entry.subtype !== undefined && entry.subtype !== event?.subtype) return false;
    if (entry.when && !entry.when(event)) return false;
    return true;
  });
}

module.exports = { rawSignal, rawBlockSignal, unknownBlockSignals, isSilent, eventLabel, scrubbed };
