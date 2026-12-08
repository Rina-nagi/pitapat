'use strict';

function historyOrder(forward) {
  return {
    forward,
    field: forward ? 'after' : 'before',
    more: forward ? 'newer' : 'older',
    operator: forward ? '>' : '<',
    order: forward ? 'ASC' : 'DESC',
    sign: forward ? 1 : -1,
    near: rows => forward ? rows[0] : rows.at(-1),
    far: rows => forward ? rows.at(-1) : rows[0],
    take: (rows, count) => forward ? rows.slice(0, count) : rows.slice(-count),
    chronological: rows => forward ? rows : rows.reverse(),
  };
}

module.exports = historyOrder;
