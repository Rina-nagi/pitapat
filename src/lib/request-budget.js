'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { StatementSync } = require('node:sqlite');

const TOTAL_LIMIT = 20;
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 2000;
const SLOW_MS = 1000;
const STATEMENT_METHODS = ['all', 'get', 'run', 'iterate'];
const READ_ROUTES = path.join(__dirname, 'read-routes.tsv');
const CAP_BASIS = /^上限 ([1-9]\d*)(?: 裁决 |$)/;

const perRequest = new AsyncLocalStorage();
const wrappedPrototypes = new WeakSet();

function countQuery() {
  const counter = perRequest.getStore();
  if (counter) counter.queries += 1;
}

function countHomeRequest() {
  const counter = perRequest.getStore();
  if (counter) counter.home += 1;
}

function wrapPrepare() {
  const prototype = StatementSync.prototype;
  if (wrappedPrototypes.has(prototype)) return;
  wrappedPrototypes.add(prototype);
  for (const method of STATEMENT_METHODS) {
    const original = prototype[method];
    if (typeof original !== 'function') continue;
    prototype[method] = function countedStatement(...args) {
      countQuery();
      return original.apply(this, args);
    };
  }
}

function routeLabel(req) {
  const method = (req.method || 'GET').toUpperCase();
  const path = (req.route && req.route.path) || req.path || req.url || '';
  return `${method} ${path}`;
}

function isExportContinuation(req) {
  return req.method === 'GET' && req.query?.cursor !== undefined
    && /^\/api\/(?:workspaces\/[^/]+|agents\/[^/]+\/sessions\/[^/]+)\/conversation-export\/?$/i.test(req.path);
}

function isEventStream(res) {
  const type = res.getHeader('content-type');
  return typeof type === 'string' && type.includes('text/event-stream');
}

function newestOf(times) {
  return times.reduce((newest, at) => (at > newest ? at : newest), 0);
}

function runsFromSource() {
  return fs.existsSync(path.resolve(__dirname, '../../.git'));
}

function readCaps() {
  const caps = new Map();
  for (const line of fs.readFileSync(READ_ROUTES, 'utf8').split('\n').slice(1)) {
    const [route, , kind, basis = ''] = line.split('\t');
    const cap = kind === 'legacy' && CAP_BASIS.exec(basis);
    if (cap) caps.set(route, Math.max(Number(cap[1]), caps.get(route) ?? 0));
  }
  return caps;
}

function longestList(body) {
  if (Array.isArray(body)) return body.length;
  if (!body || typeof body !== 'object') return 0;
  return Object.values(body).reduce((longest, value) => (Array.isArray(value) ? Math.max(longest, value.length) : longest), 0);
}

function createRequestBudget({ report, sender, logbook = null, sourceRun = runsFromSource() }) {
  const reported = new Set();
  const arrivals = new Map();
  const caps = readCaps();

  function bucketFor(key) {
    let bucket = arrivals.get(key);
    if (!bucket) {
      bucket = { times: [], pending: 0 };
      arrivals.set(key, bucket);
    }
    return bucket;
  }

  function writeLog(text, kind = 'request-budget', level = 'warn') {
    try { logbook?.append({ level, kind, text }); }
    catch {}
  }

  function deliver(eventName, message) {
    if (!sourceRun) {
      writeLog(`${eventName}（不是从源码跑的，只记日志）：${message}`);
      return;
    }
    let who;
    try { who = sender(); } catch { who = null; }
    if (!who) {
      writeLog(`${eventName}：没有本机窗口，这次不发、不补报`);
      return;
    }
    try {
      void Promise.resolve(report(who, message, {
        caller: 'request-budget', eventName, userWindowId: null, userWindowName: 'App 后台',
      })).catch(() => writeLog(`${eventName}：报告出口没接住，本次不重试`));
    } catch {
      writeLog(`${eventName}：报告出口没接住，本次不重试`);
    }
  }

  function reportTotal(key, counter, total) {
    reported.add(`total ${key}`);
    deliver('一次请求问得太多',
      `【壳子报的，不是哪个窗口自己说的】\n${key} 这一次查库 ${counter.queries} 次、往家发请求 ${counter.home} 次，合计 ${total} 次，门槛是 ${TOTAL_LIMIT} 次。读后台配方「给界面看的」，看这条接口是不是在一条一条去问。`);
  }

  function reportRate(key, times) {
    reported.add(`rate ${key}`);
    deliver('同一条路由来得太密',
      `【壳子报的，不是哪个窗口自己说的】\n${key} 在 ${RATE_WINDOW_MS / 1000} 秒里来了 ${times} 次，门槛是 ${RATE_LIMIT} 次。读后台配方「给界面看的」，看这条接口是不是被一条一条地叫。`);
  }

  function checkRows(req, counter) {
    const route = req.method === 'GET' && req.route?.path;
    const cap = caps.get(route);
    if (cap === undefined || counter.rows <= cap || reported.has(`rows ${route}`)) return;
    reported.add(`rows ${route}`);
    deliver('读接口回多了',
      `【壳子报的，不是哪个窗口自己说的】\nGET ${route} 这一次回了 ${counter.rows} 条，src/lib/read-routes.tsv 登的上限是 ${cap} 条。会涨就改成按页读；确实不会涨就把上限改对，超过 100 条要裁决。`);
  }

  function noteSlow(req, res, counter) {
    const ms = Date.now() - counter.startedAt;
    if (ms < SLOW_MS) return;
    const cut = res.writableFinished ? '' : '，对方先断了';
    writeLog(`${routeLabel(req)} 用了 ${ms} 毫秒（回 ${res.statusCode}，查库 ${counter.queries} 次、往家发请求 ${counter.home} 次${cut}）`, 'slow-request', 'info');
  }

  function prune(now) {
    for (const [key, bucket] of arrivals) {
      if (bucket.pending > 0) continue;
      if (newestOf(bucket.times) < now - RATE_WINDOW_MS) arrivals.delete(key);
    }
  }

  function arrive(req, res, counter) {
    if (counter.arrived) return;
    counter.arrived = true;
    if (isEventStream(res)) return;
    counter.key = routeLabel(req);
    const bucket = bucketFor(counter.key);
    bucket.pending += 1;
    if (isExportContinuation(req)) return;
    bucket.times.push(counter.startedAt);
    const newest = newestOf(bucket.times);
    bucket.times = bucket.times.filter(at => newest - at < RATE_WINDOW_MS);
    if (bucket.times.length > RATE_LIMIT && !reported.has(`rate ${counter.key}`)) {
      reportRate(counter.key, bucket.times.length);
    }
    prune(Date.now());
  }

  function settle(req, res, counter) {
    if (counter.settled) return;
    counter.settled = true;
    try {
      arrive(req, res, counter);
      if (!counter.key) return;
      bucketFor(counter.key).pending -= 1;
      const total = counter.queries + counter.home;
      if (total > TOTAL_LIMIT && !reported.has(`total ${counter.key}`)) {
        reportTotal(counter.key, counter, total);
      }
      checkRows(req, counter);
      noteSlow(req, res, counter);
      prune(Date.now());
    } catch (error) {
      writeLog(`请求计数收尾失败，这一条不算：${error.message}`);
    }
  }

  function middleware(req, res, next) {
    const counter = { queries: 0, home: 0, rows: 0, startedAt: Date.now(), settled: false, arrived: false, key: null };
    const json = res.json;
    res.json = function countedJson(body) {
      counter.rows = longestList(body);
      return json.call(this, body);
    };
    perRequest.run(counter, () => {
      res.once('finish', () => settle(req, res, counter));
      res.once('close', () => settle(req, res, counter));
      next();
      setImmediate(() => {
        try { arrive(req, res, counter); }
        catch (error) { writeLog(`请求计数记到达失败：${error.message}`); }
      });
    });
  }

  return { middleware, openRoutes: () => arrivals.size };
}

module.exports = { createRequestBudget, countQuery, countHomeRequest, wrapPrepare, readCaps };