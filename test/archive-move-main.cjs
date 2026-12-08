'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const deviceKeyMay = require('../src/lib/device-key-may');
const { createHistoryPager } = require('../src/lib/message-history');
const { createSay } = require('../src/lib/logbook');

let sources;
try { sources = JSON.parse(fs.readFileSync(path.join(__dirname, 'archive-move-main-version.json'), 'utf8')); }
catch { throw new Error('frozen main source fixture is unreadable'); }

function load(name, relative) {
  const filename = path.join(__dirname, '..', relative), requireFrom = Module.createRequire(filename);
  const frozen = new Module(filename, module);
  frozen.filename = filename;
  frozen.require = request => request.endsWith('/ConversationRepository') ? repository : requireFrom(request);
  frozen._compile(sources[name], `${filename} [frozen main]`);
  return frozen.exports;
}

const repository = load('repository', 'src/lib/ConversationRepository.js');
const { createHomeDmHistory } = load('history', 'src/lib/home-dm-history.js');
const createArchiveMoveRouter = load('routes', 'src/routes/archive-move.js');

function findRoute(router, route, method) {
  for (const layer of router.stack) {
    if (layer.route?.path === route && layer.route.methods[method]) return layer.route;
    if (layer.handle.stack) {
      const found = findRoute(layer.handle, route, method);
      if (found) return found;
    }
  }
  return null;
}

function replace(route, handle) {
  if (!route) throw new Error('real fixture route was not found');
  const layer = route.stack.at(-1), previous = layer.handle;
  layer.handle = handle;
  return () => { layer.handle = previous; };
}

function useMainHistory(h) {
  const { store, manager, homeBridge, logbook } = h.ctx;
  return replace(findRoute(h.ctx.app._router, '/api/agent/:id/history', 'get'),
    createHomeDmHistory({ db: store.db, manager, homeBridge, historyPager: createHistoryPager({ db: store.db }),
      mayRead: req => deviceKeyMay(req, { window: req.params.id }), say: createSay({ logbook, kind: 'home-dm-history' }) }));
}

function useMainMatches(h) {
  const current = findRoute(h.ctx.app._router, '/api/archive-move/matches', 'post');
  const router = createArchiveMoveRouter({ manager: h.ctx.manager, homeBridge: h.ctx.homeBridge,
    conversationArchive: h.ctx.conversationArchive, requireToken: current.stack[0].handle });
  return replace(current, findRoute(router, '/api/archive-move/matches', 'post').stack.at(-1).handle);
}

module.exports = { useMainHistory, useMainMatches };
