'use strict';

const { createHash } = require('node:crypto');
const BoardMoveReceiver = require('./BoardMoveReceiver');
const BoardMoveSource = require('./BoardMoveSource');
const BoardMoveReferences = require('./BoardMoveReferences');
const BoardMoveRoster = require('./BoardMoveRoster');
const GroupMove = require('./GroupMove');
const MoveSourceIdentity = require('./MoveSourceIdentity');
const HomeMoveTarget = require('./HomeMoveTarget');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const { pairKey } = require('./home-dm-matches');
const { REQUEST_BYTES } = require('./dm-attachments');

const fail = code => { throw Object.assign(new Error(code), { code }); };

class HomeMove {
  constructor({ store, projects, directory, rosterStore, manager, memory, conversationArchive, homeBridge }) {
    Object.assign(this, { store, projects, rosterStore, manager, memory });
    this.identity = new MoveSourceIdentity(store, !!homeBridge?.config?.kind);
    this.board = new BoardMoveReceiver({ store, projects });
    this.source = new BoardMoveSource(store);
    this.roster = new BoardMoveRoster({ store, rosterStore, manager });
    this.group = new GroupMove(store, directory);
    this.custody = conversationArchive.repository.custody(pairKey);
    this.targets = new HomeMoveTarget({ manager, directory });
    this.references = new Map();
  }

  rewrite(device) {
    if (!this.references.has(device)) this.references.set(device, new BoardMoveReferences(this.board.ledger.maps(device)));
    const refs = this.references.get(device);
    return { text: value => refs.text(value), metadata: value => refs.groupMetadata(value) };
  }

  boardFinish(body) {
    try {
      return this.projects.runAtomic(() => {
        const result = this.board.finish(body);
        this.references.delete(body.device);
        this.group.rewrite(body.device, this.rewrite(body.device));
        return result;
      });
    } finally { this.references.delete(body.device); }
  }

  origin(body) { return { ...body, device: MoveSourceIdentity.origin(body.device, body.epoch) }; }

  boardExport(body) {
    this.roster.recover();
    if (body.table === undefined) return { epoch: this.identity.epoch(), manifest: this.source.pages.manifest() };
    this.identity.assert(body.epoch);
    return this.source.pages.page(body.table, body.after);
  }

  boardMapping(body) {
    this.identity.assert(body.epoch);
    return this.source.stage(body);
  }

  boardCommit(body) {
    this.identity.assert(body.epoch);
    const result = this.source.commit(body, names => this.roster.prepare(body.batch, names));
    this.roster.sync(body.batch);
    return result;
  }

  groupExport(body) {
    if (body.after === undefined) return { epoch: this.identity.epoch(), manifest: this.group.pages.manifest(), requestBytes: REQUEST_BYTES };
    this.identity.assert(body.epoch);
    return this.group.pages.page('messages', body.after);
  }

  groupCommit(body) {
    this.identity.assert(body.epoch);
    return this.group.commit(body.manifest);
  }

  groupFile(body) {
    this.identity.assert(body.epoch);
    return this.group.attachments.read(body);
  }

  custodyScope(body) {
    const scope = body.scope;
    const fields = body.kind === 'archive' ? ['partition', 'workspaceId', 'windowId', 'count'] : ['partition', 'workspaceId', 'count'];
    if (!scope || Object.keys(scope).some(key => !fields.includes(key)) || !/^[a-f0-9]{64}$/.test(scope.partition)
      || typeof scope.workspaceId !== 'string' || !scope.workspaceId || scope.workspaceId.length > 1000
      || (scope.count !== undefined && (!Number.isSafeInteger(scope.count) || scope.count < 0))
      || (body.kind === 'archive' && (typeof scope.windowId !== 'string' || !scope.windowId || scope.windowId.length > 1000))) fail('invalid_request');
    if (body.device && createHash('sha256').update(body.device).digest('hex') !== scope.partition) fail('source_changed');
    return scope;
  }

  custodyExport(body) {
    if (body.kind === undefined) return { epoch: this.identity.epoch(), archive: this.custody.groups(), memory: this.memory.repository.custodyScopes() };
    if (!['archive', 'memory'].includes(body.kind)) fail('invalid_request');
    const scope = this.custodyScope(body);
    const owner = body.kind === 'archive' ? this.custody : this.memory.repository;
    if (body.after === undefined) return body.kind === 'archive' ? owner.manifest(scope) : owner.moveManifest(scope);
    if (!Number.isSafeInteger(body.after) || body.after < 0) fail('invalid_request');
    if (body.kind === 'memory') return owner.movePage(scope, body.after);
    const { originals, ...page } = owner.page(scope, body.after);
    return page;
  }

  custodyCommit(body) {
    if (!['archive', 'memory'].includes(body.kind)) fail('invalid_request');
    const scope = this.custodyScope(body);
    if (!body.device) fail('invalid_request');
    return body.kind === 'archive' ? this.custody.commit(scope, body.expected) : this.memory.repository.moveAway(scope, body.expected);
  }

  custodyTarget(body) {
    if (typeof body.device !== 'string' || typeof body.workspaceId !== 'string' || !body.workspaceId || body.workspaceId.length > 1000) fail('invalid_request');
    const window = this.targets.workspace(body.device, body.workspaceId);
    if (!window || !conversationScope(window)) fail(this.targets.local(body.device) ? 'local_window_missing' : 'not_registered');
    return { windowId: window.id, device: body.device };
  }
}

module.exports = HomeMove;
