'use strict';

const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const dmLivesAtHome = require('./dm-lives-at-home');
const { pairKey } = require('./home-dm-matches');
const { REQUEST_BYTES } = require('./dm-attachments');

class MemberArchiveMove {
  constructor({ manager, homeBridge, conversationArchive }) {
    this.manager = manager;
    this.homeBridge = homeBridge;
    this.archive = conversationArchive;
  }

  windows() {
    return this.manager.list().filter(window => dmLivesAtHome(this.homeBridge?.config?.kind, window));
  }

  memberWindow(id) {
    const window = this.manager.get(id);
    if (!dmLivesAtHome(this.homeBridge?.config?.kind, window)) this.fail('not_a_home_window');
    const scope = conversationScope(window);
    if (!scope) this.fail('no_workspace');
    if (!this.archive.ready) this.fail('archive_not_ready');
    return { window, scope };
  }

  manifest(id) {
    const { window } = this.memberWindow(id);
    return { windowId: id, ...this.archive.repository.moveManifest(window, pairKey) };
  }

  page(id, after, envelope) {
    const { window } = this.memberWindow(id);
    const bytes = REQUEST_BYTES - Buffer.byteLength(JSON.stringify(envelope));
    return this.archive.repository.movePage(window, after, pairKey, bytes);
  }

  commit(id, expected) {
    const { window, scope } = this.memberWindow(id);
    return this.archive.repository.moveWindow(window, scope, expected, pairKey);
  }

  fail(code) {
    throw Object.assign(new Error(code), { code });
  }
}

module.exports = MemberArchiveMove;
