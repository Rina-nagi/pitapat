// 家里慢的时候界面不能干等：经家桥转发出去的读，手上有一份就先回，
// 同时去家里取新的；同一样同时只取一次，经这里写成功以后手上的一律作废。
// 为什么要这个：服务器到 Windows 测试机每条连接约 25 KB/秒，一份工单列表 1.2 MB 要 36 秒，
// 而界面到本机后台只有 6 条连接（常驻 2～3 条事件流）。慢读一占满，状态轮询、
// 新窗口的事件流、她发的话都排队——一轮早就结束了，界面还停在转圈。
const DEFAULT_MAX_STALE_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_AFTER_MS = 2 * 1000;
const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

// 按 JSON 文本的字节估；估不出来（循环引用这类）就当 0，别为了量大小把读弄挂。
function approximateBytes(value) {
  if (value === undefined) return 0;
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? Buffer.byteLength(text) : 0;
  } catch {
    return 0;
  }
}

function createHomeReadCache({ now = Date.now, maxStaleMs = DEFAULT_MAX_STALE_MS,
  refreshAfterMs = DEFAULT_REFRESH_AFTER_MS,
  maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const entries = new Map();
  const flights = new Map();
  let generation = 0;
  let stored = 0;

  // 从最久没刷新的那头扔（entries 的插入顺序就是最后刷新顺序）。
  function evict(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    stored -= entry.bytes;
  }

  function store(key, value) {
    const bytes = approximateBytes(value);
    if (bytes > maxBytes) return;
    evict(key);
    entries.set(key, { value, bytes, fetchedAt: now() });
    stored += bytes;
    while (entries.size > maxEntries || stored > maxBytes) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      evict(oldest.value);
    }
  }

  // 同一样同一时刻只去家里取一次：同时来的几个读共用这一次。中间要是写成功了
  // （invalidate），这次取回来的可能是写之前的样子，只交给等它的那几位，不落盘。
  function fetch(key, load) {
    const running = flights.get(key);
    if (running) return running.promise;
    const at = generation;
    let promise;
    promise = Promise.resolve().then(load).then((value) => {
      if (generation === at) store(key, value);
      return value;
    }).finally(() => {
      if (flights.get(key)?.promise === promise) flights.delete(key);
    });
    flights.set(key, { promise });
    return promise;
  }

  // 手上有、而且还在窗口里：立刻回它，顺手去家里取新的；取不到就继续用手上那份，
  // 下一次读再试。没有、或者已经超过窗口：等家里；取不到就把错误照原样给门口。
  // 刚取回来那两秒里不再问：切窗口、几个页面同时读、一次点开好几样，不该变成一串请求——
  // 界面平时五秒一读，照样每一次都去取新的。
  function read(key, load) {
    const entry = entries.get(key);
    if (entry && now() - entry.fetchedAt <= maxStaleMs) {
      if (now() - entry.fetchedAt >= refreshAfterMs) fetch(key, load).catch(() => {});
      return Promise.resolve(entry.value);
    }
    return fetch(key, load);
  }

  // 写成功了：手上的一律作废，下一次读等家里的新结果。
  function invalidate() {
    generation += 1;
    entries.clear();
    flights.clear();
    stored = 0;
  }

  return { read, invalidate };
}

module.exports = { createHomeReadCache, DEFAULT_MAX_STALE_MS, DEFAULT_REFRESH_AFTER_MS, DEFAULT_MAX_BYTES, DEFAULT_MAX_ENTRIES };