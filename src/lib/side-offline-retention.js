'use strict';

// 网络类失败留着等家里连上的那几条：按收到的先后排队，同一条线一次只送一趟。
// 只排先后、留不留、什么时候轮得到；真正怎么送还是 side-dispatch 的事。
const DEFERRED_PROBE_MS = 60_000;
const TEMPORARY_CODES = new Set(['timeout', 'network', 'disconnected', 'http_502', 'http_503', 'http_504']);

function isTemporaryFailure(out) {
  return out?.type === 'timeout' || TEMPORARY_CODES.has(out?.error?.code);
}

function createOfflineRetention({ now, say, lineOf, probeMs = DEFERRED_PROBE_MS }) {
  const held = new Set();

  // 一条线按什么排先后：认这一条自己读出来的线（同一个工作区里算一条）；
  // 线还没读出来（读家就断了）就认这个目标窗口，只跟同样没读出线的排。
  function lineKeyOf(entry) {
    return `${entry.workspace}\u0000${entry.line || entry.windowId}`;
  }

  // 这条话刚读出自己的线（entry.line）、还没开窗：要不要先排着。
  // 同一条线前面还留着 ⇒ 排在后面，保住先后。前面留着的有连线都没读出来的 ⇒ 看不出是不是同一条，
  // 先让它们（同一个工作区里排在前面、线没读出来的每一条，不分目标窗口）马上各再试一趟
  // （这条读得出，网多半通了）：它们跟这条在同一拍里按收到的先后排进同一条工作区链，
  // 这条排在最后，它们都落定了才轮到；只等这一回，试完还读不出的不再挡它。
  // 被叫去补试的那几条，这一趟就是它们的那一回：读出线以后只等前面同一批还没试完的，不再另叫一批。
  function holdIfBehind(entry) {
    const earlier = [...held].filter((other) => other !== entry && other.seq < entry.seq
      && other.workspace === entry.workspace);
    const unread = earlier.filter((other) => !other.line
      && (entry.recheck ? other.recheck : !entry.waitedUnread));
    if (!unread.length && !earlier.some((other) => other.line === entry.line)) return false;
    if (unread.length) entry.waitedUnread = true;
    for (const other of unread) Object.assign(other, { nextAt: 0, recheck: true, waitedUnread: true });
    add(entry, { behind: true });
    return true;
  }

  // 留着等网：一条待递行一行，同一条不重复记（断网一小时也只留一行）。
  // behind：这条不是自己试失败，而是前面还有留着的要先落定，排在后面等；到点即试，不用再等一拍。
  function add(entry, { behind = false } = {}) {
    const already = held.has(entry);
    entry.nextAt = behind ? 0 : now() + probeMs;
    entry.recheck = false;   // 这一趟落定了：被叫去的补试也算试过了
    held.add(entry);
    if (already) return;
    say(behind
      ? `分窗暂缓（${lineOf(entry)}：前面那条还没送进去，先排着；连回家再送）`
      : `分窗暂缓（${lineOf(entry)}：试了 ${entry.attempts} 次，已经等了 ${Math.max(1, Math.round((now() - entry.since) / 60_000))} 分钟；话留着，连回家再送）`);
  }

  // 这一拍能送哪几条：按收到的先后，同一条线只放第一条；没到点或正在试的跳过。
  // 同线前面那条还留着（没到点/正在试）时，后面的也一并跳过，免得抢先。
  // 被叫去补试的不跟同一目标窗口前面那条排，这一拍每一条都试到（同一条链上还是按先后一条一条试）。
  function due() {
    const busy = new Set();
    const ready = [];
    for (const entry of [...held].sort((a, b) => a.seq - b.seq)) {
      const key = lineKeyOf(entry);
      const behindSameKey = busy.has(key) && !entry.recheck;
      busy.add(key);
      if (behindSameKey || entry.probePending || entry.nextAt > now()) continue;
      ready.push(entry);
    }
    return ready;
  }

  return {
    has: entry => held.has(entry),
    remove: entry => held.delete(entry),
    size: () => held.size,
    holdIfBehind,
    add,
    due,
    markAttempt: entry => { entry.probePending = true; },
  };
}

module.exports = { createOfflineRetention, isTemporaryFailure, DEFERRED_PROBE_MS };
