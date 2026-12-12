'use strict';

function counted(windows, quotaWindow) {
  const shared = windows.filter(row => !row.model);
  if (quotaWindow === 'all') return shared;
  if (quotaWindow === 'weekly') return shared.filter(row => row.minutes === 10080);
  return shared.length === 1 ? shared : [];
}

function overLine(quota, at, quotaWindow, now) {
  if (quota?.billing !== 'subscription' || !quotaWindow) return [];
  return counted(quota.windows || [], quotaWindow).filter(row => Number.isFinite(row.usedPercent)
    && row.usedPercent >= at && Date.parse(row.resetsAt) > now);
}

const spentWindows = (quota, now) => (quota?.billing === 'subscription' ? quota.windows || [] : [])
  .filter(row => !row.model && row.usedPercent === 100 && Date.parse(row.resetsAt) > now);

const lastReset = rows => rows.reduce((last, row) => (Date.parse(row.resetsAt) > Date.parse(last) ? row.resetsAt : last),
  rows[0].resetsAt);

module.exports = { overLine, spentWindows, lastReset };
