function finiteNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && value.trim() === '')) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function quotaWindow(window, minutes) {
  if (!window || typeof window !== 'object') return null;
  const utilization = finiteNumber(window.utilization);
  const resetSeconds = finiteNumber(window.resetsAt);
  const reset = new Date(resetSeconds * 1000);
  if (utilization === null || utilization < 0 || utilization > 1
      || resetSeconds === null || !Number.isFinite(reset.getTime())) return null;
  return {
    minutes,
    usedPercent: utilization * 100,
    resetsAt: reset.toISOString(),
  };
}

function claudeQuotaWindows(unified) {
  if (!unified || typeof unified !== 'object') return [];
  const fable = quotaWindow(unified.seven_day_overage_included, 10_080);
  return [
    quotaWindow(unified.five_hour, 300),
    quotaWindow(unified.seven_day, 10_080),
    fable && { ...fable, model: 'fable' },
  ].filter(Boolean);
}

module.exports = claudeQuotaWindows;
