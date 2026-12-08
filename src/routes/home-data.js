const express = require('express');
const { createMousecrewHomeDataRouter } = require('./home-data-mousecrew');
const { authenticatedAgent } = require('../lib/require-token');
const { homeAskDm } = require('../lib/ask-dm');
const { createHomeReadCache } = require('../lib/home-read-cache');
const { forwardOrders } = require('../lib/home-order-forward');
const { homeThreadQuery, homeThreadPage, homeThreadDetailQuery, homeMapQuery } = require('../lib/home-thread-query');
const { checkLogIntent, checkSet } = require('../lib/thread-rules');
const {
  askListAccess, threadAccess, threadListAccess, visibleThreadRows, visibilityScope,
} = require('../lib/thread-visibility');
const {
  createHomeProject,
  homeKeyRejected,
  homeWriteUnclear,
  mapValue,
  toHomeThreadCreate,
  toHomeThreadLog,
  toHomeThreadPatch,
  toLocalError,
  toLocalMap,
  toLocalOrderDetail,
  toLocalProject,
  toLocalRecipients,
  toLocalThread,
  toLocalWrite,
} = require('../lib/home-data-shape');

const OFFLINE = '家里连不上，线程和单子暂时读不到';
// 写的那一支连上了家里、却没回明白（超时 / 断在半路 / 5xx）：家里可能已经写进去了，
// 回「读不到」鼠会当成没写进去再写一笔。让它先读一次再决定。
const WRITE_UNCLEAR = '家里没回明白，这一笔可能已经写进去了：先读一次刚才写的东西，再决定补不补';
const ORDER_WRITE = '自用版的单走 ~/task.sh（开单权和门都在那）：改用 ~/task.sh <动词> <单号> -s <你的名字>，动词是工具名去掉 order_、下划线换短横（order_comment → comment，order_audit_pass → audit-pass）。order_merged 没有对应：自用版过审和合并照旧是 audit-pass 一步。照这句换过去就是照报错改，不算绕过';
const PROJECT_WRITE = '我们家的项目在服务器上，这一版不在 App 里建';
const PROJECT_REPO = '去掉 repo 再建；这台的代码仓库不在 App 里挂';

// 单详情只看新的、要看全文：参数原样带给服务器（判和收起都在服务器那头），本机不另写一套。
function orderDetailQuery(query, paged) {
  const params = new URLSearchParams();
  if (query.since !== undefined) params.set('since', String(query.since));
  if (query.full !== undefined && !['0', 'false', ''].includes(String(query.full))) params.set('full', '1');
  for (const cursor of ['logs_cursor', 'timeline_cursor']) {
    if (typeof query[cursor] === 'string') params.set(cursor, query[cursor]);
  }
  if (paged) params.set('paged', '1');
  return params.size ? `?${params}` : '';
}

function createHomeDataRouter({ homeBridge, humanField, manager, requireToken, mainAgent, dispatcher, projects, identity: identityResolver, say }) {
  const router = express.Router();
  const mousecrew = homeBridge?.config?.kind === 'mousecrew';
  // 经家桥转发的读都过这一份：手上有一份就先回，同时去家里取新的（见 home-read-cache）。
  const reads = createHomeReadCache();
  router.use((req, res, next) => homeBridge ? requireToken(req, res, next) : next('router'));
  // 「手上有上一份就先回」只给界面和手机页（server / phone）。鼠的工具（scoped）和设备（device）
  // 永远去家里拿新的：鼠是照读到的状态动手的，给一份旧的它会以为刚写的那下没成、再写一次。
  router.use((req, res, next) => {
    res.locals.homeReadFresh = !['server', 'phone'].includes(req.mousecrewAuth?.kind);
    next();
  });

  function identity(req, res, scopedOnly = false) {
    if (scopedOnly && req.mousecrewAuth?.kind !== 'scoped') {
      res.status(403).json({ error: '这个窗口没有家里身份，写不进家里的线程库' });
      return null;
    }
    const signed = authenticatedAgent(req);
    const origin = req.mousecrewOriginatingAgent || signed;
    const window = origin ? manager.get(origin) : null;
    const home = window?.workspaceIdentity;
    if (home?.id && (req.mousecrewAuth?.kind !== 'scoped' || signed === home.id || signed === origin)) return home;
    res.status(403).json({ error: '这个窗口没有家里身份，写不进家里的线程库' });
    return null;
  }

  function homeFailure(res, error) {
    const rejected = homeKeyRejected(error);
    if (rejected) return res.status(rejected.status).json(rejected.body);
    if (error.statusCode >= 400 && error.statusCode < 500) {
      const body = error.upstreamBody || { error: error.code };
      return res.status(error.statusCode).json(mousecrew ? body : toLocalError(body));
    }
    return res.status(502).json({ error: OFFLINE });
  }

  function homeRead(res, endpoint, body, originatingAgent) {
    if (res.locals.homeReadFresh) return homeBridge.requestData('get', endpoint, body, originatingAgent);
    const key = `${originatingAgent || ''} get ${endpoint}`;
    return reads.read(key, () => homeBridge.requestData('get', endpoint, body, originatingAgent));
  }

  async function forward(res, method, endpoint, body, convert = (value) => value, successStatus = 200, originatingAgent) {
    try {
      if (String(method).toLowerCase() === 'get') {
        return res.status(successStatus).json(await convert(await homeRead(res, endpoint, body, originatingAgent)));
      }
      const payload = await homeBridge.requestData(method, endpoint, body, originatingAgent);
      // 写成功了：手上存的读结果全作废，下一次读等家里的新结果。
      reads.invalidate();
      return res.status(successStatus).json(await convert(payload));
    } catch (error) {
      if (String(method).toLowerCase() !== 'get' && homeWriteUnclear(error)) {
        return res.status(502).json({ error: WRITE_UNCLEAR });
      }
      return homeFailure(res, error);
    }
  }

  function encoded(value) { return encodeURIComponent(String(value)); }
  function localThread(row) { return toLocalThread(row, humanField); }
  function localThreadWrite(payload) { return toLocalWrite(payload, localThread); }
  function write(req, res, operation, scopedOnly = false) {
    const home = identity(req, res, scopedOnly);
    return home ? operation(home) : undefined;
  }
  async function visibleHomeThread(req, res, { writeAccess = false, changeSpace = false } = {}) {
    let row;
    const path = `/api/threads/${encoded(req.params.name || req.params.thread)}`;
    const endpoint = path + homeThreadDetailQuery(req.query, mousecrew, req.query.part !== undefined);
    try {
      // 写之前读的那一次照旧等家里：能不能写要看此刻的样子，不吃手上那份旧的。
      const payload = writeAccess || res.locals.homeReadFresh
        ? await homeBridge.requestData('get', endpoint)
        : await homeRead(res, endpoint);
      row = mousecrew ? payload : localThread(payload);
    } catch (error) {
      homeFailure(res, error);
      return null;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || typeof row.name !== 'string' || !row.name.trim()) {
      res.status(502).json({ error: OFFLINE });
      return null;
    }
    const access = threadAccess(req, manager, row, {
      write: writeAccess, changeSpace, homeOnly: true,
    });
    if (access === 'hide') {
      res.status(404).json({ error: 'not_found', detail: '没有这条线' });
      return null;
    }
    if (access === 'forbid') {
      res.status(403).json({ error: 'forbidden' });
      return null;
    }
    if (!writeAccess && req.query.part !== undefined) {
      await forward(res, 'get', path + homeThreadDetailQuery(req.query, mousecrew), undefined,
        payload => mousecrew ? payload : { name: payload.thread, plan: payload.plan, progress: payload.progress });
      return null;
    }
    return row;
  }
  function threadWrite(req, res, operation, options = {}) {
    return write(req, res, async (home) => {
      const row = await visibleHomeThread(req, res, {
        writeAccess: true,
        changeSpace: options.changeSpace,
      });
      return row ? operation(home, row) : undefined;
    }, options.scopedOnly);
  }
  function refuse(res, verdict) {
    return res.status(400).json({ error: verdict.error, detail: verdict.detail || undefined });
  }

  function visibleHomeRows(req, rows) {
    rows = visibleThreadRows(req, manager, rows, { homeOnly: true });
    if (req.query.owner) {
      const window = manager.get(req.query.owner);
      const owners = window
        ? (window.workspaceIdentity
          ? [window.workspaceIdentity.id, window.workspaceIdentity.name,
            ...window.workspaceIdentity.aliases].filter(Boolean) : [])
        : [req.query.owner];
      rows = rows.filter((row) => owners.includes(row.owner));
    }
    return rows;
  }

  // 裸 check 的门在本地就关了：勾要带证据走 /log，不转发。
  router.post('/api/threads/:name/plan/:idx/check', (_req, res) => (
    res.status(400).json({ error: 'use_log_check', detail: '勾走 POST /api/threads/:name/log 带 check 和 evidence' })
  ));
  router.get('/api/orders/meta/states', (_req, _res, next) => next('router'));

  const readThreads = (req, res) => {
    const space = req.query.counts !== undefined && req.query.space === 'all' ? 'public' : req.query.space ?? 'public';
    if (threadListAccess(req, manager, space, { homeOnly: true }).access === 'forbid') {
      return res.status(403).json({ error: 'forbidden' });
    }
    const query = homeThreadQuery(req.query, manager, visibilityScope(req, manager, { homeOnly: true }), mousecrew);
    if (query.empty) return res.json(query.empty);
    return forward(res, 'get', query.endpoint, undefined, payload => query.modern
      ? homeThreadPage(payload, mousecrew ? row => row : localThread)
      : visibleHomeRows(req, mousecrew ? payload : Array.isArray(payload?.threads) ? payload.threads.map(localThread) : []));
  };
  if (mousecrew) return router.use(createMousecrewHomeDataRouter({ manager, identity, forward, homeFailure,
    readThreads, visibleHomeThread, threadWrite, refuse, homeBridge }));

  router.get('/api/threads', readThreads);

  router.get('/api/threads/:name', async (req, res) => {
    const row = await visibleHomeThread(req, res);
    if (row) res.json(row);
  });

  // 自用版：家里回了 201 以后，主 agent 工作区的副窗挂的待拍板在本机给主窗
  // 补一条——补给谁、拼话、递法、递不进记什么，全在 lib/ask-dm.js 的
  // homeAskDm（门口只分不干活）；这里只把服务器回的 ask 和发起
  // 窗口交给它，把它给的 undelivered 并进回包。它说没的补 ⇒ 回包原样。
  async function notifySideAsk(req, payload, row) {
    const signed = authenticatedAgent(req);
    const origin = req.mousecrewOriginatingAgent || signed;
    const ask = payload?.ask || {};
    const notice = await homeAskDm(
      { mainAgent, manager, dispatcher, identity: identityResolver, say },
      { origin, ask: { ...ask, text: ask.text ?? req.body?.text },
        project: row?.project, thread: row?.name || req.params.name },
    );
    if (!notice) return payload;
    return { ...payload, undelivered: [...(Array.isArray(payload?.undelivered) ? payload.undelivered : []), ...notice.undelivered] };
  }

  router.post('/api/threads/:name/asks', (req, res) => threadWrite(req, res, (home, row) => (
    forward(res, 'post', `/api/threads/${encoded(req.params.name)}/asks`,
      { ...(req.body || {}), who: home.id }, (payload) => notifySideAsk(req, payload, row), 201)
  ), { scopedOnly: true }));

  router.get('/api/asks/recipients', (req, res) => (
    forward(res, 'get', '/api/asks/recipients', undefined, (payload) => toLocalRecipients(payload, manager.list()))
  ));

  router.get('/api/asks', (req, res) => {
    const access = askListAccess(req, req.query.space);
    if (access === 'forbid') return res.status(403).json({ error: 'forbidden' });
    if (access === 'empty') return res.json({ asks: [] });
    const query = new URLSearchParams();
    for (const key of ['state', 'project', 'thread', 'id', 'limit', 'cursor']) {
      if (req.query[key] !== undefined) query.set(key, req.query[key]);
    }
    if (req.query.space !== undefined) query.set('space', mapValue('space', req.query.space, 'home'));
    if (req.query.include_archived !== undefined) query.set('include_archived', req.query.include_archived);
    return forward(res, 'get', `/api/asks${query.size ? `?${query}` : ''}`);
  });

  router.post('/api/asks/:id/reply', (req, res) => (
    forward(res, 'post', `/api/asks/${encoded(req.params.id)}/reply`, req.body || {})
  ));

  router.post('/api/asks/:id/close', (req, res) => write(req, res, (home) => (
    forward(res, 'post', `/api/asks/${encoded(req.params.id)}/close`,
      { ...(req.body || {}), who: home.id })
  ), true));

  router.post('/api/threads', (req, res) => write(req, res, (home) => (
    forward(res, 'post', '/api/threads', toHomeThreadCreate(req.body || {}, home.id), localThreadWrite)
  )));

  router.patch('/api/threads/:name', (req, res) => {
    const body = req.body || {};
    // status and space are judged upstream — the generic status_has_own_door
    // verdict would eat the public done→building reopen the contract keeps,
    // and the value being translated would fail the local vocabulary anyway.
    if (body.field !== 'status' && body.field !== 'space') {
      const verdict = checkSet(body.field, body.value);
      if (!verdict.ok) return refuse(res, verdict);
    }
    if (body.field === 'needs_human' && !humanField) {
      return res.status(400).json({ error: 'home-bridge.json 没配等人拍板的那一栏' });
    }
    return threadWrite(req, res, (home) => (
      forward(res, 'patch', `/api/threads/${encoded(req.params.name)}`,
        toHomeThreadPatch(body, home.id, humanField),
        localThreadWrite)
    ), { changeSpace: body.field === 'space' });
  });

  router.post('/api/threads/:name/plan', (req, res) => threadWrite(req, res, () => (
    forward(res, 'put', `/api/threads/${encoded(req.params.name)}/plan`,
      { items: req.body?.items }, localThreadWrite)
  )));

  router.post('/api/threads/:name/plan/:idx/uncheck', (req, res) => threadWrite(req, res, () => (
    forward(res, 'post', `/api/threads/${encoded(req.params.name)}/plan/${encoded(req.params.idx)}/uncheck`,
      {}, localThreadWrite)
  )));

  // 五个动作同路径转发，who 用家里身份。
  for (const action of ['promote', 'demote', 'start', 'tick', 'close']) {
    router.post(`/api/threads/:name/${action}`, (req, res) => threadWrite(req, res, (home) => (
      forward(res, 'post', `/api/threads/${encoded(req.params.name)}/${action}`,
        { ...(req.body || {}), who: home.id }, localThreadWrite)
    )));
  }

  router.post('/api/threads/:name/log', (req, res) => {
    const body = req.body || {};
    const verdict = checkLogIntent(body);
    if (!verdict.ok) return refuse(res, verdict);
    return threadWrite(req, res, (home) => (
      forward(res, 'post', `/api/threads/${encoded(req.params.name)}/log`,
        toHomeThreadLog(body, home.id), localThreadWrite)
    ));
  });

  router.post('/api/threads/:name/finish', (req, res) => threadWrite(req, res, () => (
    forward(res, 'post', `/api/threads/${encoded(req.params.name)}/finish`,
      { snapshot: req.body?.snapshot }, localThreadWrite)
  )));

  router.post('/api/threads/:name/archive', (req, res) => threadWrite(req, res, () => (
    forward(res, 'post', `/api/threads/${encoded(req.params.name)}/archive`, req.body?.undo
      ? { archived: false }
      : { archived: true, ...(req.body?.why ? { why: req.body.why } : {}) },
    localThreadWrite)
  )));

  router.get('/api/projects', (req, res) => {
    const keys = Object.keys(req.query);
    if (keys.length && !(keys.length === 1 && req.query.archived === 'all')) {
      return res.status(409).json({ error: PROJECT_WRITE });
    }
    return forward(res, 'get', '/api/projects', undefined, (payload) => {
      if (!Array.isArray(payload)) throw new Error('invalid_projects');
      return payload.map(toLocalProject);
    });
  });

  // 建项目的回话码、建议都跟通用版一样，所以服务器的 4xx（家不认这台钥匙的除外）原样往下给（toLocalError 会
  // 把 suggestion 吃掉，撞前缀那条建议就没了）。本机那道门自己的错也拼成同一个形状。
  function projectFailure(res, error) {
    const rejected = homeKeyRejected(error);
    if (rejected) return res.status(rejected.status).json(rejected.body);
    if (error.unclear) return res.status(502).json({ error: error.message });
    if (error.offline) return res.status(502).json({ error: error.message });
    if (error.statusCode >= 400 && error.statusCode < 500) {
      const body = error.upstreamBody || { error: error.code || 'project_error', detail: error.message };
      const local = toLocalError(body);
      return res.status(error.statusCode).json(body.suggestion === undefined ? local : { ...local, suggestion: body.suggestion });
    }
    return homeFailure(res, error);
  }

  router.get('/api/projects/prefix-suggestion', (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    return forward(res, 'get', `/api/projects/prefix-suggestion?name=${encoded(name)}`, undefined, (payload) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.prefix !== 'string') {
        throw new Error('invalid_prefix_suggestion');
      }
      return { prefix: payload.prefix };
    });
  });

  router.post('/api/projects', async (req, res) => {
    const body = req.body || {};
    // 她这版不挂代码仓库：整个拒、不建半个（服务器一个请求都不收）。
    if (body.repo !== undefined) return res.status(409).json({ error: 'repo_not_home', detail: PROJECT_REPO });
    try {
      const project = await createHomeProject({ documents: projects, homeBridge, name: body.name, prefix: body.prefix });
      return res.status(201).json(project);
    } catch (error) {
      return projectFailure(res, error);
    }
  });

  router.use('/api/projects', (_req, res) => res.status(409).json({ error: PROJECT_WRITE }));

  router.get('/api/maps/:project', (req, res) => (
    forward(res, 'get', homeMapQuery(req.params.project, req.query), undefined, toLocalMap)
  ));

  router.post('/api/maps', (req, res) => write(req, res, () => (
    forward(res, 'post', '/api/map-items', req.body || {}, (payload) => toLocalWrite(payload, toLocalMap))
  )));

  router.patch('/api/maps/:id', (req, res) => write(req, res, () => (
    forward(res, 'patch', `/api/map-items/${encoded(req.params.id)}`,
      { text: req.body?.text }, (payload) => toLocalWrite(payload, toLocalMap))
  )));

  router.delete('/api/maps/:id', (req, res) => write(req, res, () => (
    forward(res, 'delete', `/api/map-items/${encoded(req.params.id)}`, undefined,
      (payload) => toLocalWrite(payload, toLocalMap))
  )));

  router.get('/api/orders', (req, res) => forwardOrders(forward, req, res));

  router.get('/api/orders/:id', (req, res) => (
    forward(res, 'get', `/api/orders/${encoded(req.params.id)}${orderDetailQuery(req.query, !mousecrew)}`,
      undefined, toLocalOrderDetail)
  ));

  router.use('/api/orders', (_req, res) => res.status(409).json({ error: ORDER_WRITE }));
  router.use('/api/threads', (_req, res) => res.status(404).json({ error: 'not_found' }));
  router.use('/api/asks', (_req, res) => res.status(404).json({ error: 'not_found' }));
  router.use('/api/maps', (_req, res) => res.status(404).json({ error: 'not_found' }));
  return router;
}

module.exports = { createHomeDataRouter, OFFLINE, ORDER_WRITE, PROJECT_WRITE };
