// 「等了多久」：asked_at 到现在的纯函数换算，四档取整往下。
// 搬家时估的时刻（asked_at_estimated）前面加「约」。每次重画时重算（调用方传 now），
// ⛔ 只在读回包那一下算一次——等的时间是活的，读完了它还在长。

export function askedAgo(askedAt, estimated = false, now = Date.now()) {
  const at = Date.parse(askedAt);
  if (Number.isNaN(at)) return '—';
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  const text = minutes < 1 ? '刚刚'
    : minutes < 60 ? `${minutes} 分钟`
    : minutes < 60 * 24 ? `${Math.floor(minutes / 60)} 小时`
    : `${Math.floor(minutes / (60 * 24))} 天`;
  return `${estimated ? '约 ' : ''}${text}`;
}
