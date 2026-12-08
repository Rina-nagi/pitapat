'use strict';

// turn-record.js — one turn's visible history as the window recorded it: text,
// thinking, tools, flows, each with its own timing. Lives on the job object
// (job._turn), memory only; finalized into the turn record the done/error carries.

const crypto = require('crypto');

function durationSince(startedAt, endedAt = Date.now()) {
  return Math.max(0, endedAt - Date.parse(startedAt)) || 0;
}

function beginTurnRecord(job) {
  if (!job || job._turn) return;
  const startedAt = Number.isFinite(job._startedAt) ? job._startedAt : Date.now();
  job._turn = {
    version: 1,
    id: crypto.randomUUID(),
    startedAt: new Date(startedAt).toISOString(),
    items: [],
    ...(job.opts.mainWindowReplyTo ? { mainWindowReplyTo: { ...job.opts.mainWindowReplyTo } } : {}),
  };
  job._turnTextSerial = 0;
  job._turnActiveText = null;
  job._turnThoughtSerial = 0;
  job._turnActiveThoughts = new Map();
}

function closeRecordedText(job, endedAt = Date.now()) {
  const item = job?._turnActiveText;
  if (!item) return;
  item.durationMs = durationSince(item.startedAt, endedAt);
  job._turnActiveText = null;
}

function recordText(job, text) {
  if (!job || !text) return;
  beginTurnRecord(job);
  if (!job._turnActiveText) {
    job._turnActiveText = {
      type: 'text', id: `text-${++job._turnTextSerial}`, text: '',
      startedAt: new Date().toISOString(),
    };
    job._turn.items.push(job._turnActiveText);
  }
  job._turnActiveText.text += text;
}

function endRecordedText(job, text) {
  if (!job) return;
  if (!job._turnActiveText && text) recordText(job, text);
  if (job._turnActiveText && typeof text === 'string') job._turnActiveText.text = text;
  closeRecordedText(job);
}

function recordThinking(job, thinking, effort = '') {
  if (!job) return thinking;
  beginTurnRecord(job);
  if (thinking.phase === 'start') closeRecordedText(job);
  let item = job._turnActiveThoughts.get(thinking.id);
  if (!item && thinking.phase !== 'start') return thinking;
  if (!item) {
    item = {
      type: 'thought', id: `thought-${++job._turnThoughtSerial}`, text: '', status: 'running',
      startedAt: new Date(thinking.startedAt || Date.now()).toISOString(),
      effort,
    };
    job._turnActiveThoughts.set(thinking.id, item);
    job._turn.items.push(item);
  }
  if (thinking.phase === 'delta') item.text += thinking.text || '';
  if (thinking.phase === 'end') {
    item.status = 'done';
    item.durationMs = Number.isFinite(thinking.durationMs) ? thinking.durationMs : 0;
    job._turnActiveThoughts.delete(thinking.id);
  }
  return { ...thinking, id: item.id };
}

function recordTool(job, tool) {
  if (!job) return;
  beginTurnRecord(job);
  closeRecordedText(job);
  let item = job._turn.items.find(entry => entry.type === 'tool' && entry.id === tool.id);
  if (!item && tool.phase !== 'start') return;
  if (!item) {
    item = {
      type: 'tool', id: tool.id, name: tool.name || 'Tool', status: 'running',
      startedAt: new Date().toISOString(),
    };
    job._turn.items.push(item);
  }
  for (const key of ['name', 'input', 'display']) {
    if (tool[key] !== undefined) item[key] = tool[key];
  }
  if (tool.phase === 'end') {
    if (tool.output !== undefined) item.output = tool.output;
    item.status = tool.isError ? 'error' : 'done';
    item.durationMs = durationSince(item.startedAt);
  }
}

function recordFlow(job, flow) {
  if (!job) return;
  beginTurnRecord(job);
  closeRecordedText(job);
  let item = job._turn.items.find(entry => entry.type === 'flow' && entry.id === flow.id);
  const next = {
    type: 'flow', id: flow.id, kind: flow.kind, text: flow.text,
    ts: flow.ts || new Date().toISOString(),
    ...(Number.isFinite(flow.durationMs) ? { durationMs: flow.durationMs } : {}),
  };
  if (!item) job._turn.items.push(next);
  else Object.assign(item, next);
}

function finalizeTurnRecord(job, text, incomplete) {
  if (!job) return null;
  beginTurnRecord(job);
  closeRecordedText(job);
  const textItems = job._turn.items.filter(item => item.type === 'text');
  const recordedText = textItems.map(item => item.text).join('');
  if (typeof text === 'string' && recordedText !== text) {
    if (!textItems.length) {
      const item = {
        type: 'text', id: `text-${++job._turnTextSerial}`, text,
        startedAt: job._turn.startedAt,
        durationMs: durationSince(job._turn.startedAt),
      };
      job._turn.items.push(item);
    } else if (textItems.length === 1) {
      textItems[0].text = text;
    }
  }
  for (const item of job._turn.items) {
    if (item.status === 'running') item.status = incomplete ? 'incomplete' : 'done';
  }
  job._turnActiveThoughts.clear();
  return {
    ...job._turn,
    durationMs: durationSince(job._turn.startedAt),
    incomplete: !!incomplete,
    items: job._turn.items.map(item => ({ ...item })),
  };
}

module.exports = {
  beginTurnRecord,
  closeRecordedText,
  endRecordedText,
  finalizeTurnRecord,
  recordFlow,
  recordText,
  recordThinking,
  recordTool,
};
