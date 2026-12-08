'use strict';

// side-timing.js — 「叫回一扇收着的副窗」从收下那句话到进程起来，每一站用了多久。
// 一趟叫回落一行（kind 'side-timing'，text 是一段 JSON）。读家那几个站多带 read
// （口子路径）、bytes（回话 JSON 的 UTF-8 字节）、ok。⛔ 正文、令牌、请求头一律不进。
//
// logbook 一行最多 500 字，超了就从右边剪掉——剪成半截 JSON 谁也就读不了了。
// 所以写进去的用紧凑写法（toLogLines：装不下就把 steps 切成几段，一站不丢）：
//   {"target":窗口 id,"fingerprint":那句话的指纹,"attempt":第几趟,
//    "result":"window|queued|fail|timeout","phase":"route|process",
//    "totalMs":从收下到这一刻,
//    "steps":[{"step":站名,"atMs":进站那一刻,"ms":用了几毫秒,
//              (读家的那几下另有 read: 口子、bytes: 回话字节、ok)}]}
// 每一行（切段以后也一样）都带全上面那六样，单看一行也读得懂。parts > 1 是这一趟
// 的点分了几段（按 part 拼回去）；afterTimeout 是「四十秒超时以后才跑完的那一趟」；
// joined 是「接上了别人正在跑的那一趟」。read 写解码后的线名，只有它能在装不下时
// 剪短（末尾加「…」，另带 readCut: true），别的字段一个都不许丢。

function bytesOf(value) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text === undefined ? null : Buffer.byteLength(text);
}

function createSideTiming({ write = null, now = Date.now } = {}) {
  function run({ target = null, fingerprint = null, receivedAt = null } = {}) {
    const parsed = typeof receivedAt === 'string' ? Date.parse(receivedAt) : NaN;
    const started = Number.isFinite(parsed) ? parsed : now();
    const self = {
      target,
      fingerprint,
      startMs: started,
      attempts: [],
      latest: null,
      attempt(number) {
        const next = createAttempt(self, number);
        self.attempts.push(next);
        self.latest = next;
        return next;
      },
      at(number) {
        const found = self.attempts.find((item) => item.number === number);
        if (found) { self.latest = found; return found; }
        return self.attempt(number);
      },
      current() {
        return self.latest || self.attempt(1);
      },
      station(name, extra) {
        return self.current().station(name, extra);
      },
      settle(out) {
        return self.current().settle(out);
      },
      record(name, extra) {
        return self.current().record(name, extra);
      },
      started() {
        return self.current().started();
      },
    };
    return self;
  }

  function atMsSince(start) {
    return Math.max(0, Math.round(now() - start));
  }

  function emit(run_, attempt, entry) {
    const line = {
      target: run_.target,
      fingerprint: run_.fingerprint,
      attempt: attempt.number,
      result: entry.result,
      phase: entry.phase,
      totalMs: atMsSince(run_.startMs),
      ...(entry.code ? { code: entry.code } : {}),
      ...(entry.joined ? { joined: true } : {}),
      ...(entry.afterTimeout ? { afterTimeout: true } : {}),
      steps: entry.steps,
    };
    try { write?.(line); } catch { /* 记不上不挡路 */ }
  }

  function createAttempt(run_, number) {
    const all = [];
    let reported = 0;
    let timedOut = false;
    let settled = false;
    let processReported = false;

    function station(name, extra = {}) {
      const atMs = atMsSince(run_.startMs);
      const began = now();
      let closed = false;
      return function end(info = {}) {
        if (closed) return;
        closed = true;
        all.push({ step: name, atMs, ms: atMsSince(began), ...extra, ...info });
      };
    }

    function resultOf(out) {
      if (out?.type === 'window' || out?.type === 'queued' || out?.type === 'behind') return out.type;
      return 'fail';
    }

    const attempt = {
      number,
      station,
      // 一下就没有的事（写进待递、名册落盘这类）：只记落在哪一刻，ms 为 null。
      record(name, extra = {}) {
        all.push({ step: name, atMs: atMsSince(run_.startMs), ms: null, ...extra });
      },
      // 40 秒那一趟到点了：先把「超时」落下来，它自己跑完再落第二行。
      timeout() {
        if (timedOut || settled) return;
        timedOut = true;
        emit(run_, attempt, { result: 'timeout', phase: 'route', steps: all.slice(reported) });
        reported = all.length;
      },
      // 这一趟分窗自己落定（开出来了 / 排队了 / 失败了）。超时以后才落定的那一趟
      // 带 afterTimeout，steps 是它从头到尾的全部。
      settle(out) {
        if (settled) return;
        settled = true;
        if (out?.id) run_.target = out.id;
        const afterTimeout = timedOut;
        emit(run_, attempt, {
          result: resultOf(out), phase: 'route', joined: out?.joined === true, afterTimeout,
          code: out?.error?.code || null,
          steps: afterTimeout ? all.slice() : all.slice(reported),
        });
        reported = all.length;
      },
      // 进程真起来了：第二行，steps 是分窗那行落下以后的那几站。
      // 开新窗时「发开场」和「递那条叫回它的消息」都能看到进程起来，只落一行。
      started() {
        if (processReported) return;
        processReported = true;
        emit(run_, attempt, { result: 'window', phase: 'process', steps: all.slice(reported) });
        reported = all.length;
      },
    };
    return attempt;
  }

  return { run };
}

const LOG_TEXT_LIMIT = 480;

function decodePath(value) {
  if (typeof value !== 'string') return value;
  try { return decodeURIComponent(value); } catch { return value; }
}

function stepObject(item) {
  const extra = { ...item };
  delete extra.step;
  delete extra.atMs;
  delete extra.ms;
  if (typeof extra.read === 'string') extra.read = decodePath(extra.read);
  return { step: item.step, atMs: item.atMs, ms: item.ms, ...extra };
}

// 把一行写成 logbook 能完整收下的那几行（每行 500 字封顶，不许剪成半段 JSON）。
// 一站都没丢：长得装不下就把 steps 切成几段，同一趟叫回靠 target + attempt +
// phase + part 拼回去。
function toLogLines(line, limit = LOG_TEXT_LIMIT) {
  const steps = (line.steps || []).map(stepObject);
  const fit = (rows, total, index) => JSON.stringify({
    ...line,
    ...(total > 1 ? { part: index + 1, parts: total } : {}),
    steps: rows,
  });
  const parts = [];
  let cur = [];
  for (const row of steps) {
    if (cur.length && fit([...cur, row], 2, 0).length > limit) { parts.push(cur); cur = []; }
    cur.push(row);
  }
  parts.push(cur);
  return parts.map((rows, index) => {
    const straight = fit(rows, parts.length, index);
    if (straight.length <= limit) return straight;
    // 单独一站还是超：只剪那一站的 read（留开头、末尾加「…」、另带 readCut）。
    // 由短到长试几档，第一档就够的话 read 保留得最多；六样一样不丢。
    for (const floor of [140, 60, 24, 0]) {
      const trimmed = clipRead(rows, parts.length, index, floor, fit, limit);
      if (trimmed.length <= limit) return trimmed;
    }
    return clipRead(rows, parts.length, index, 0, fit, limit);
  });
}

// 只动 read：一次剪一档，剪最长的那个，剪到刚好够一行。
function clipRead(rows, total, index, floor, fit, limit) {
  const copy = rows.map((row) => (typeof row.read === 'string' ? { ...row } : row));
  let text = fit(copy, total, index);
  while (text.length > limit) {
    let at = -1;
    let len = floor;
    copy.forEach((row, i) => {
      if (typeof row.read === 'string' && row.read.length > len) { at = i; len = row.read.length; }
    });
    if (at < 0) return text;
    const keep = Math.max(floor, len - (text.length - limit + 1));
    if (keep >= len) return text;
    copy[at] = { ...copy[at], read: `${copy[at].read.slice(0, keep)}…`, readCut: true };
    text = fit(copy, total, index);
  }
  return text;
}

function createWakeLog(timing = null) {
  const byItem = new Map();
  let factory = timing;
  return {
    // 这一层比计时那层先造出来（家桥自己造待递），装配的时候再把计时安上。
    use(next) { factory = next; },
    begin(record, windowId) {
      return factory?.run({ target: windowId, fingerprint: record?.fingerprint || null,
        receivedAt: record?.receivedAt || null }) || null;
    },
    // 写进待递了（或这一趟没写进去）：记下它；写进去了就把「等递话拍中」
    // 这一站从现在开始计价。
    queued(itemId, run, ok = true) {
      if (!run) return;
      run.record('pending_write', { ok });
      if (!itemId || !ok) { if (itemId) byItem.delete(itemId); return; }
      byItem.set(itemId, { run, tick: run.station('wait_tick') });
    },
    take(itemId) {
      const wake = byItem.get(itemId) || null;
      if (!wake) return null;
      wake.tick?.({});
      return {
        station: (name) => wake.run.station(name),
        // 进程真起来了：这一趟叫回到底了，落「进程起来」那一行。
        done() { byItem.delete(itemId); wake.run.started(); },
      };
    },
  };
}

module.exports = { createSideTiming, createWakeLog, toLogLines, bytesOf };