'use strict';

const path = require('node:path');
const { productsForWindow } = require('./handoff-products');
const { createHandoffRequest, failure, writeHandoff, withHandoffHeader, handoffSummary } = require('./session-handoff');
const { titleNames } = require('./session-index');

function writeProduct({ manager, config, runtime, products, options, relay, snapshot }, product, saved) {
  const { fsImpl, now, appRoot, startedAt, sessionFile, prewritten, deadline,
    sessionChangeToken, progress, beforeForeground, crossedAccount = false } = options;
  const request = createHandoffRequest(config, runtime, { fsImpl, now, appRoot, startedAt, product });
  if (saved?.handoffPath) {
    try {
      manager.commitHandoffPrewrite(config.id, prewritten, { name: product.name, target: request.handoffPath });
      return { request, prewritten: true, handoff: crossedAccount
        ? withHandoffHeader({ fsImpl, config, runtime, handoffPath: request.handoffPath,
          handoff: saved.handoff, sessionFile: null, now, startedAt, say: manager._say, requireClean: true }) : saved.handoff };
    } catch (error) {
      if (crossedAccount || products.length === 1) throw error;
      manager._say?.('warn', `交接预写产物没落盘：${product.name} code=${error.code || 'commit_failed'}`, { agent: config.id });
    }
  }
  if (Date.now() >= deadline) throw failure('timeout');
  if (product.role === 'opening') relay?.remember(request.handoffPath, snapshot);
  beforeForeground?.();
  return writeHandoff(manager, config.id, { fsImpl, request, sessionChangeToken, deadline, progress }).then(handoff => {
    if (sessionFile || products.length > 1) {
      handoff = withHandoffHeader({ fsImpl, config, runtime, handoffPath: request.handoffPath,
        handoff, sessionFile: crossedAccount ? null : sessionFile, now, startedAt, say: manager._say });
    }
    return { request, handoff };
  });
}

async function writeHandoffProducts(manager, config, runtime, options) {
  const { prewritten, deadline, sessionChangeToken } = options;
  const products = productsForWindow(config), openingProduct = products[0], results = new Map();
  const relay = manager.deps?.getRelayHandoffs?.(), snapshot = relay?.capture(config);
  const context = { manager, config, runtime, products, options, relay, snapshot };
  let entriesPath;
  for (const product of products) {
    if (product.role === 'entries' && results.get(openingProduct.name).error) continue;
    const saved = prewritten?.results.get(product.name);
    if (saved?.error?.washReason === 'timeout' && Date.now() >= deadline) {
      results.set(product.name, saved);
      continue;
    }
    try {
      const pending = writeProduct(context, product, saved);
      const result = pending instanceof Promise ? await pending : pending;
      results.set(product.name, result);
      if (product.role === 'opening') relay?.written(config, result.request.handoffPath);
      if (product.role === 'entries') entriesPath = result.request.handoffPath;
    } catch (error) {
      results.set(product.name, { error });
      if (product.role !== 'opening') {
        const reason = error.washReason || error.code || 'write_failed';
        manager._say?.('warn', `前台交接产物没写成：${product.name} code=${reason}`, { agent: config.id });
        if (reason === 'timeout') runtime.cancelSessionChangeWork(sessionChangeToken, reason);
      }
    }
  }
  const titleProduct = products.find(product => product.titleSource) || openingProduct;
  return {
    opening: results.get(openingProduct.name),
    pointers: products.filter(product => product.role === 'pointer').map(product => results.get(product.name)),
    entriesPath,
    titles: titleNames(results.get(titleProduct.name).handoff),
    handoffTitleFromParts: titleProduct !== openingProduct,
  };
}

function appendHandoffPointers(fsImpl, appRoot, summary, pointers) {
  if (!pointers.length) return summary;
  const [success, failed] = fsImpl.readFileSync(path.join(appRoot, 'kit', 'seat', 'handoff-pointer.md'), 'utf8').trimEnd().split('\n');
  return [summary, ...pointers.map(({ request, error }) => error
    ? failed.replace('{{reason}}', () => error.washReason || error.code || 'write_failed')
    : success.replace('{{path}}', () => request.handoffPath))].join('\n\n');
}

function handoffProductSummary(fsImpl, appRoot, { opening, pointers }, sessionFile, crossedAccount = false) {
  if (opening.error) throw opening.error;
  const summary = handoffSummary(fsImpl, { ...opening.request, handoff: opening.handoff,
    sessionFile: crossedAccount ? null : sessionFile, crossedAccount });
  return appendHandoffPointers(fsImpl, appRoot, summary, pointers);
}

module.exports = { writeHandoffProducts, handoffProductSummary, appendHandoffPointers };
