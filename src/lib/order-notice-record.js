'use strict';

// order-notice-record.js — which order-bearing deliveries count as "this
// session took this order" for the session index.
//
// Two judges, one answer each:
//
//   - Outbound (App-side notices): the notice's own mouth decides at send
//     time, because App-internal order deliveries carry only the id — no
//     kind. sendNotice/wake set orderRef.record; the delivery routes forward
//     it unchanged.
//
//   - Inbound (home bridge batches): rows from the home server carry an
//     order_kind. Kinds starting with "dispatcher-" are notices for the
//     person who sent the order, never work handed to the recipient. A
//     present order id with any other kind (or none) counts as work —
//     kind-less rows are exactly what App-originated notices look like on a
//     home that doesn't translate them.

const DISPATCHER_KIND = /^dispatcher-/;

function workOrderId(orderRef) {
  const id = typeof orderRef?.id === 'string' && orderRef.id.trim() ? orderRef.id.trim() : null;
  if (!id) return null;
  if (typeof orderRef.kind === 'string' && DISPATCHER_KIND.test(orderRef.kind)) return null;
  return id;
}

// The distinct order ids a home batch hands to the window as work.
function workOrderIds(batch) {
  const ids = [];
  for (const item of Array.isArray(batch) ? batch : []) {
    const id = workOrderId(item?.orderRef);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

module.exports = { workOrderId, workOrderIds };
