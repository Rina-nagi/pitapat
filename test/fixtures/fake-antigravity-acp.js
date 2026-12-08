#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');
const home = process.env.HOME;
const pause = new Int32Array(new SharedArrayBuffer(4));
// Tests rewrite the control file in place while the held handoff polls it (rename over a file another
// process is reading is not reliable on Windows), so a read can land between truncate and write.
const control = () => {
  const file = process.env.ACP_FIXTURE_CONTROL;
  if (!file) return {};
  const deadline = Date.now() + 2000;
  for (;;) {
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text); } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`fixture control ${file} still incomplete after 2s (${text.length} chars): ${error.message}`);
      }
    }
    Atomics.wait(pause, 0, 0, 5);
  }
};
const stateFile = path.join(home, 'fixture-session.json');
let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { sessionId: 'fixture-session', word: '' };
let promptId = null, permissionId = null, persona = '', handoffWrite = null, extra = null;
let handoffReading = '';
// The CLI keeps one sqlite database per conversation under the data root, with the conversation id
// inside protobuf blobs and the cascade_id column; it indexes conversations when it exits.
const dataRoot = path.join(home, '.gemini', 'antigravity-cli');
const database = id => path.join(dataRoot, 'conversations', `${id}.db`);
const framed = (id, tail = '') => Buffer.concat([Buffer.from([0x0a, Buffer.byteLength(id)]), Buffer.from(id), Buffer.from(tail)]);
function saveConversation(id) {
  fs.mkdirSync(path.dirname(database(id)), { recursive: true });
  const db = new DatabaseSync(database(id));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE executor_metadata (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE battle_mode_infos (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE parent_references (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);`);
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(crypto.randomUUID(), framed(id));
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(crypto.randomUUID(), id);
  db.prepare('INSERT INTO gen_metadata (data, size) VALUES (?, 1)').run(framed(id));
  db.close();
}
function saveStep(word) {
  if (!fs.existsSync(database(state.sessionId))) return;
  const db = new DatabaseSync(database(state.sessionId));
  db.prepare('INSERT INTO steps (metadata, step_payload) VALUES (?, ?)').run(framed(state.sessionId), framed(state.sessionId, word));
  db.close();
}
function savedSteps() {
  if (!fs.existsSync(database(state.sessionId))) return [];
  const db = new DatabaseSync(database(state.sessionId), { readOnly: true });
  try {
    return db.prepare('SELECT step_payload FROM steps ORDER BY idx').all()
      .map(row => Buffer.from(row.step_payload).subarray(2 + Buffer.byteLength(state.sessionId)).toString());
  } finally { db.close(); }
}
function refusedLoad(id) {
  if (control().loadError) return 'Fixture load failed';
  if (!fs.existsSync(database(id))) return null;
  const db = new DatabaseSync(database(id), { readOnly: true });
  try {
    return db.prepare('SELECT cascade_id FROM trajectory_meta').all().every(row => row.cascade_id === id)
      ? null : 'Fixture conversation names another cascade';
  } finally { db.close(); }
}
function indexOnExit(id) {
  if (!fs.existsSync(database(id))) return;
  const db = new DatabaseSync(path.join(dataRoot, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, summary TEXT);
    CREATE TABLE IF NOT EXISTS conversation_parents (conversation_id TEXT, parent_id TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS conversations_fts USING fts5(conversation_id UNINDEXED, summary);`);
  db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(id, 'fixture summary');
  db.prepare('INSERT INTO conversation_parents VALUES (?, NULL)').run(id);
  db.prepare('INSERT INTO conversations_fts VALUES (?, ?)').run(id, 'fixture summary');
  db.close();
  fs.mkdirSync(path.join(dataRoot, 'brain', id), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'brain', id, 'task.md'), 'fixture');
  fs.mkdirSync(path.join(dataRoot, 'annotations'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'annotations', `${id}.pbtxt`), 'fixture');
}
const askOptions = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }];
// Extra asks may name the handoff file the prompt gives: as it is, by a detour back to it, or past it.
function filled(value, file) {
  const dir = path.dirname(file), sep = path.sep, base = path.basename(file);
  const escaped = text => JSON.stringify(text).slice(1, -1);
  return JSON.parse(JSON.stringify(value ?? null)
    .replaceAll('{handoff-detour}', escaped(`${dir}${sep}sub${sep}..${sep}${base}`))
    .replaceAll('{handoff-escape}', escaped(`${dir}${sep}..${sep}..${sep}escape.md`))
    .replaceAll('{handoff}', escaped(file)));
}
function askExtra(queue, file, then) {
  if (!queue.length) return then();
  const [ask, ...rest] = queue;
  extra = { id: `extra-${crypto.randomUUID()}`, ask, label: ask.label, next: () => askExtra(rest, file, then) };
  send({ id: extra.id, method: 'session/request_permission', params: { toolCall: filled(ask.toolCall, file), options: askOptions } });
}
const log = value => fs.appendFileSync(process.env.ACP_FIXTURE_LOG, `${JSON.stringify(value)}\n`);
const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const response = (id, result) => send({ id, result });
const update = value => send({ method: 'session/update', params: { sessionId: state.sessionId, update: value } });
const text = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
const end = () => {
  if (!promptId) return;
  update({ sessionUpdate: 'usage_update', used: 27019, size: 1048576 });
  response(promptId, { stopReason: 'end_turn' }); promptId = null;
};
function writeHandoff(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const time = new Date(Date.now() + 1000); fs.utimesSync(file, time, time);
  text('written');
  end();
}
log({ start: process.argv.slice(2), noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
readline.createInterface({ input: process.stdin }).on('close', () => indexOnExit(state.sessionId)).on('line', line => {
  const message = JSON.parse(line); log({ direction: 'in', value: message });
  if (message.method === 'initialize') response(message.id, { protocolVersion: 1 });
  else if (message.method === 'session/new' || message.method === 'session/load') {
    persona = message.params._meta?.antigravity?.systemPrompt?.append || '';
    if (message.method === 'session/load') {
      const refused = refusedLoad(message.params.sessionId);
      if (refused) return send({ id: message.id, error: { code: -32603, message: refused } });
      state.sessionId = message.params.sessionId;
      text('OLD-REPLAY');
    } else {
      state.sessionId = crypto.randomUUID();
      fs.writeFileSync(stateFile, JSON.stringify(state));
      saveConversation(state.sessionId);
    }
    const answered = message.method === 'session/load' && control().loadAnswersAnotherSession ? crypto.randomUUID() : state.sessionId;
    response(message.id, { sessionId: answered });
  } else if (message.method === 'session/set_model') response(message.id, {});
  else if (message.method === 'session/prompt') {
    if (promptId) response(promptId, { stopReason: 'end_turn' });
    promptId = message.id;
    const input = message.params.prompt, word = input.filter(item => item.type === 'text').map(item => item.text).join('');
    const handoff = word.match(/存到[： ]+([^。\n]+\.md)/);
    if (handoff) {
      const carried = control().handoffCarriesTurns ? `上文：${savedSteps().join('|')}\n` : '';
      const content = `${control().marker || 'Fixture handoff'}\n${carried}`;
      const write = () => {
        if (process.argv.includes('--dangerously-skip-permissions')) return writeHandoff(handoff[1], content);
        askExtra(control().extraAsks || [], handoff[1], () => {
          handoffWrite = { id: `write-${crypto.randomUUID()}`, file: handoff[1], content: content + handoffReading };
          send({ id: handoffWrite.id, method: 'session/request_permission', params: {
            toolCall: { name: 'write_file', kind: 'edit', rawInput: { Content: handoffWrite.content, Path: handoff[1] } }, options: askOptions } });
        });
      };
      if (!control().holdHandoff) return write();
      log({ kind: 'handoff-held', sessionId: state.sessionId });
      const held = setInterval(() => {
        if (!control().holdHandoff) { clearInterval(held); write(); }
      }, 20);
    } else if (word === 'hold' || word.startsWith('steer-')) text(word);
    else if (word === 'ask') {
      permissionId = 'jetski-acp-front:2';
      send({ id: permissionId, method: 'session/request_permission', params: {
        toolCall: { name: 'builtin_write', rawInput: { path: path.join(home, 'approved.txt') } },
        options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
      } });
    } else if (word === 'image') {
      const image = input[0];
      text(image.type === 'image' && image.mimeType === 'image/png' && image.data === process.env.IMAGE_FIXTURE ? 'red' : 'bad-image'); end();
    } else if (word === 'who') { text(persona.includes('PERSONA_BRAMBLE') ? 'PERSONA_BRAMBLE' : 'missing-persona'); end(); }
    else if (word === 'remember') { text(state.word); end(); }
    else {
      state.word = word; fs.writeFileSync(stateFile, JSON.stringify(state)); saveStep(word); text(word); end();
    }
  } else if (message.method === 'fixture/finish') end();
  else if (message.method === 'session/cancel') {
    response(promptId, { stopReason: 'cancelled' }); promptId = null;
  } else if (extra && message.id === extra.id) {
    const { ask, label, next } = extra; extra = null;
    const allowed = message.result?.outcome?.optionId === 'yes';
    log({ kind: 'extra-answer', label, outcome: message.result?.outcome?.outcome, optionId: message.result?.outcome?.optionId ?? null });
    if (ask.required && !allowed) { text(`blocked ${label}`); return end(); }
    if (allowed && ask.readPath) handoffReading = fs.readFileSync(ask.readPath, 'utf8');
    next();
  } else if (handoffWrite && message.id === handoffWrite.id) {
    const { file, content } = handoffWrite; handoffWrite = null;
    if (message.result.outcome.optionId === 'yes') writeHandoff(file, content);
    else { text('denied'); end(); }
  } else if (message.id === permissionId) {
    if (message.result.outcome.optionId === 'yes') {
      fs.writeFileSync(path.join(home, 'approved.txt'), 'approved'); text('written');
    } else text('denied');
    permissionId = null; end();
  }
});
