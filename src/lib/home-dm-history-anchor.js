'use strict';

const ConversationRepository = require('./ConversationRepository');
const MovedHistory = require('./MovedConversationHistory');
const historyOrder = require('./history-order');
const { pairKey } = require('./home-dm-matches');
const { localRead } = require('./home-dm-history-rows');
const { requestHomePage, validPage, matchingPairs, importedRows } = require('./home-dm-history-sources');

function reject(code) {
  throw Object.assign(new TypeError(code), { code });
}

function createHomeDmHistoryAnchor({ db, manager, homeBridge, historyPager }) {
  async function homeRow(target, id, missing) {
    let response;
    try { response = await requestHomePage(homeBridge, target, new URLSearchParams({ around: String(id), limit: '1' })); }
    catch (error) {
      if (error.statusCode === 404) reject(missing);
      throw error;
    }
    const { home, watermark } = response;
    if (watermark === null || !Object.hasOwn(home, 'target')) reject('around_unsupported');
    if (!validPage(home, historyOrder(false)) || home.target !== id) throw new Error('invalid_home_history');
    const row = home.messages.find(entry => entry.id === id);
    if (!row) throw new Error('invalid_home_history');
    return { row, watermark };
  }

  async function latestWatermark(target) {
    const { home, watermark } = await requestHomePage(homeBridge, target, new URLSearchParams({ limit: '1' }));
    if (watermark === null) reject('around_unsupported');
    if (!validPage(home, historyOrder(false))) throw new Error('invalid_home_history');
    return watermark;
  }

  async function localTarget(id, target, row) {
    const watermark = await latestWatermark(target);
    const key = pairKey(row);
    const identities = localRead(() => MovedHistory.originals(db, manager.get(id), [row.id]))
      .map(entry => ({ messageId: entry.messageId, projection: ConversationRepository.projection(entry) }));
    const [pairs, imported] = await Promise.all([
      matchingPairs(homeBridge, target, key ? [key] : [], watermark), importedRows(homeBridge, target, identities),
    ]);
    if (pairs.has(key) || imported.matched.has(row.id)) reject('message_not_found');
    return { entry: { row, home: false }, watermark };
  }

  async function resolve(id, target, channel, raw) {
    const progress = { m: localRead(() => MovedHistory.version(db, channel)), x: null, n: null, o: false };
    const prefix = `home:${target}:`;
    const fromHome = typeof raw === 'string' && raw.startsWith(prefix);
    const value = fromHome ? raw.slice(prefix.length) : String(raw);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) reject('message_not_found');
    let result;
    if (fromHome) {
      const { row, watermark } = await homeRow(target, Number(value), 'message_not_found');
      result = { entry: { row, home: true, original: row.sourceId > progress.m }, watermark };
    } else {
      const row = localRead(() => historyPager.row(channel, Number(value)));
      if (!row) reject('message_not_found');
      result = await localTarget(id, target, row);
    }
    progress.p = result.watermark;
    progress.x = progress.m;
    return { entry: result.entry, progress, target: fromHome ? String(raw) : Number(value) };
  }

  async function validate(channel, target, point, missing) {
    if (!point?.e) reject(missing);
    if (!point.e.h) {
      if (!localRead(() => MovedHistory.hasAnchor(db, channel, point.e))) reject(missing);
      await latestWatermark(target);
      return;
    }
    const { row } = await homeRow(target, point.e.id, missing);
    if (row.ts !== point.e.ts || (row.pairGeneration ?? null) !== point.e.g
      || point.e.o !== null && row.sourceId !== point.e.o) reject(missing);
  }

  return { resolve, validate };
}

module.exports = { createHomeDmHistoryAnchor };
