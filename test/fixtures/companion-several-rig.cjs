'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { rig: carryRig, until, texts, seedTarget } = require('./companion-carry-rig.cjs');

async function rig(t, { record, dataDir, relayA, relayB, roster: suppliedRoster, legacy = false } = {}) {
  const directory = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'companion-several-'));
  const recordFile = path.join(directory, 'companion-active.json');
  if (record !== undefined) fs.writeFileSync(recordFile, JSON.stringify(record));
  const telegram = new EventEmitter(), sent = [];
  const chats = new Map(legacy ? [['a', 11], ['b', 12], ['c', 13], ['desk', 31]]
    : [['a1', 11], ['a2', 12], ['b1', 21], ['b2', 22], ['c1', 31]]);
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', bound: chats.has(id) });
  telegram.boundChat = id => chats.get(id) ?? null;
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const roster = suppliedRoster || {
    workspaces: [
      { id: 'A', displayName: 'A', companion: true, homeIdentity: { id: 'companion-a', aliases: ['A'] },
        ...(relayA ? { conversationRelay: relayA } : {}) },
      { id: 'B', displayName: 'B', companion: true, homeIdentity: { id: 'companion-b', aliases: ['B'] },
        ...(relayB ? { conversationRelay: relayB } : {}) },
      { id: 'C', displayName: 'C', companion: false },
    ],
    agents: [
      { id: 'a1', workspace: 'A', compactKind: 'companion' },
      { id: 'a2', workspace: 'A' },
      { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' }, { id: 'c1', workspace: 'C' },
    ],
  };
  const h = await carryRig(t, { roster: legacy ? undefined : roster, deps: { telegram }, dataDir: directory });
  if (!dataDir) t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal((await h.call('GET', '/api/workspaces', undefined, { token: null })).status, 401);
  const listed = async () => {
    const result = await h.call('GET', '/api/workspaces');
    assert.equal(result.status, 200);
    return Object.fromEntries(result.body.workspaces.map(row => [row.id, row]));
  };
  const stored = () => JSON.parse(fs.readFileSync(h.agentsFile, 'utf8'));
  const receive = (id, text, updateId = 1) => telegram.emit('message', {
    agent: id, text, attachments: [], updateId, chatId: chats.get(id),
  });
  return { ...h, dataDir: directory, recordFile, telegram, sent, chats, receive, listed, stored };
}

module.exports = { test, assert, fs, os, path, rig, until, texts, seedTarget, carryRig };
