'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('../atomic-file');
const acpHome = require('./acp-home');

function dataRoot(cfg) {
  return path.join(acpHome(cfg), '.kiro', 'sessions', 'cli');
}

function writeNew(file, content) {
  try {
    fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    atomicWrite(fs, file, content);
    return;
  }
  throw new Error('副本编号的会话文件已经存在');
}

function sessionIds(text) {
  const session = JSON.parse(text);
  return [session.session_id, session.session_state?.rts_model_state?.conversation_id];
}

// Kiro keeps a session as <id>.json (the id in exactly two fields) plus <id>.jsonl (the turns,
// no id). The JSON is rewritten as text so no other value is re-encoded on the way.
function copySession(root, sessionId, copyId) {
  const text = fs.readFileSync(path.join(root, `${sessionId}.json`), 'utf8');
  if (sessionIds(text).some(id => id !== sessionId) || text.split(sessionId).length !== 3) {
    throw new Error('会话文件的存法认不出');
  }
  const turns = fs.readFileSync(path.join(root, `${sessionId}.jsonl`));
  if (turns.includes(sessionId)) throw new Error('会话记录里也有会话编号，存法认不出');
  writeNew(path.join(root, `${copyId}.jsonl`), turns);
  const copied = text.split(sessionId).join(copyId);
  writeNew(path.join(root, `${copyId}.json`), copied);
  const written = fs.readFileSync(path.join(root, `${copyId}.json`), 'utf8');
  if (sessionIds(written).some(id => id !== copyId) || written.includes(sessionId)) {
    throw new Error('副本会话文件读回不对');
  }
}

function removeCopy(root, copyId) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (name.startsWith(copyId)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

function writeTarget(params, cfg) {
  const input = params?.toolCall?.rawInput;
  if (params?._meta?.mcpToolIdentity || input?.command !== 'create' || typeof input.path !== 'string') return null;
  return path.resolve(cfg.workDir, input.path);
}

function readOnlyTool(params, toolName) {
  const input = params?.toolCall?.rawInput;
  if (params?._meta?.mcpToolIdentity || !input || Object.hasOwn(input, 'command')) return null;
  if (['read', 'glob', 'grep'].includes(toolName)) return toolName;
  return Array.isArray(input.operations) && input.operations.length > 0
    && input.operations.every(operation => operation?.mode === 'Line' && typeof operation.path === 'string')
    ? 'read' : null;
}

module.exports = Object.freeze({ dataRoot, copySession, removeCopy, writeTarget, readOnlyTool });
