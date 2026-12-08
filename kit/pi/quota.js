const QUOTA_PREFIX = 'mousecrew-quota:';

function finiteNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && value.trim() === '')) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function quotaWindow(raw) {
  const minutes = finiteNumber(raw.minutes);
  const usedPercent = finiteNumber(raw.usedPercent);
  const resetSeconds = finiteNumber(raw.resetSeconds);
  const reset = new Date(resetSeconds * 1000);
  if (minutes === null || minutes <= 0
      || usedPercent === null || usedPercent < 0 || usedPercent > 100
      || resetSeconds === null || !Number.isFinite(reset.getTime())) return null;
  return {
    minutes,
    usedPercent,
    resetsAt: reset.toISOString(),
  };
}

function headerWindow(headers, name) {
  return quotaWindow({
    minutes: headers[`x-codex-${name}-window-minutes`],
    usedPercent: headers[`x-codex-${name}-used-percent`],
    resetSeconds: headers[`x-codex-${name}-reset-at`],
  });
}

// pi 1.4 sends Codex over WebSocket by default; that path never fires
// after_provider_response, so the limits only arrive as a stream event.
function streamWindow(limits, name) {
  const value = limits && limits[name];
  if (!value || typeof value !== 'object') return null;
  return quotaWindow({
    minutes: value.window_minutes,
    usedPercent: value.used_percent,
    resetSeconds: value.reset_at,
  });
}

function report(ctx, windows) {
  if (ctx.mode !== 'rpc') return;
  const valid = windows.filter(Boolean);
  if (!valid.length) return;
  ctx.ui.notify(`${QUOTA_PREFIX}${JSON.stringify({ type: 'quota', provider: 'codex', windows: valid })}`, 'info');
}

module.exports = function quota(pi) {
  pi.on('after_provider_response', (event, ctx) => {
    const headers = event.headers || {};
    report(ctx, ['primary', 'secondary'].map((name) => headerWindow(headers, name)));
  });
  pi.on('provider_stream_event', (event, ctx) => {
    const data = event && event.data;
    if (event?.provider !== 'openai-codex' || !data || data.type !== 'codex.rate_limits') return;
    report(ctx, ['primary', 'secondary'].map((name) => streamWindow(data.rate_limits, name)));
  });
};
