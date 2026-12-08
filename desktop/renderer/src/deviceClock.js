export function clockSample(health, receivedAt) {
  const now = Date.parse(health?.now), startedAt = Date.parse(health?.startedAt);
  return { now: Number.isFinite(now) ? now : null, startedAt: Number.isFinite(startedAt) ? startedAt : null, receivedAt };
}
export function backendNow(sample, now) {
  return sample?.now == null ? null : sample.now + Math.max(0, now - sample.receivedAt);
}
export function duration(ms) {
  if (!Number.isFinite(ms)) return '—';
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days) return `${days} 天 ${hours % 24} 小时`;
  if (hours) return `${hours} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
  if (minutes) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}
export function since(time, now) {
  return now == null || !Number.isFinite(Date.parse(time)) ? null : Math.max(0, now - Date.parse(time));
}
