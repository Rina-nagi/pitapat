'use strict';

const express = require('express');
const { OFFLINE } = require('./home-data');
const { encodeCursor, decodeCursor } = require('../lib/list-page');
const { threadActor } = require('../lib/identity');
const { requestThreadActor, threadAccess } = require('../lib/thread-visibility');

const DONE_THREAD_STATES = new Set(['done', '完成']);
const WAITING_MAX = 200;

function createThreadWatchesRouter({
  watches, threads, manager, requireToken, homeBridge = null, now = () => new Date(), say = () => {},
}) {
  const router = express.Router();
  const homeOnly = Boolean(homeBridge);
  router.use('/api/thread-watches', requireToken);

  function fail(res, status, error, detail) {
    return res.status(status).json({ error, ...(detail ? { detail } : {}) });
  }

  function publicRow(row) {
    const { pending_text: pendingText, ...fields } = row;
    return { ...fields, pending: Boolean(pendingText) };
  }

  function actor(req) {
    return requestThreadActor(req, manager, { homeOnly });
  }

  function ownerNames(who) {
    const names = new Set([who]);
    for (const window of manager.list()) {
      if (threadActor(manager, window.id) !== who || !window.workspaceIdentity) continue;
      for (const name of [
        window.workspaceIdentity.name, ...(window.workspaceIdentity.aliases || []),
      ].filter(Boolean)) {
        names.add(name);
      }
    }
    return names;
  }

  async function readThread(name) {
    try {
      const row = await threads.getThread(name);
      if (row) return { row };
      return homeOnly ? { offline: true } : { missing: true };
    } catch (error) {
      if (homeOnly && error.statusCode === 404) return { missing: true };
      return { offline: true };
    }
  }

  function fields(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body 要是对象' };
    const thread = typeof body.thread === 'string' ? body.thread.trim() : '';
    const waitingFor = typeof body.waiting_for === 'string' ? body.waiting_for.trim() : '';
    const fireAt = typeof body.fire_at === 'string' ? body.fire_at.trim() : '';
    const fireTime = Date.parse(fireAt);
    if (!thread) return { error: 'thread 不能为空' };
    if (!waitingFor) return { error: 'waiting_for 不能为空' };
    if ([...waitingFor].length > WAITING_MAX) return { error: `waiting_for 超过 ${WAITING_MAX} 字` };
    if (!fireAt || !Number.isFinite(fireTime)) return { error: 'fire_at 读不出来' };
    if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(fireAt)) return { error: 'fire_at 要带时区' };
    if (fireTime <= now().getTime()) return { error: 'fire_at 已经过了' };
    return { value: { thread, waiting_for: waitingFor, fire_at: new Date(fireTime).toISOString() } };
  }

  // open=1 answers only the live ones; ended=1 with limit / cursor pages
  // backwards over the finished ones; neither means the legacy whole list,
  // row for row. open and ended together is a caller error, not a guess.
  router.get('/api/thread-watches', (req, res) => {
    const who = req.mousecrewAuth?.kind === 'scoped' ? actor(req) : null;
    if (req.mousecrewAuth?.kind === 'scoped' && !who) return fail(res, 403, 'scoped_only');
    const { open, ended, limit, cursor } = req.query;
    if (open !== undefined && ended !== undefined) {
      return fail(res, 400, 'bad_request', 'open 和 ended 一次只带一个');
    }
    if (open !== undefined) {
      if (open !== '1') return fail(res, 400, 'bad_request', `open 只认 1，收到 ${JSON.stringify(open)}`);
      if (limit !== undefined || cursor !== undefined) {
        return fail(res, 400, 'bad_request', 'open=1 不跟 limit / cursor 一起带');
      }
      return res.json(watches.listOpen(who).map(publicRow));
    }
    if (ended !== undefined) {
      if (ended !== '1') return fail(res, 400, 'bad_request', `ended 只认 1，收到 ${JSON.stringify(ended)}`);
      if (limit === undefined && cursor === undefined) {
        return fail(res, 400, 'bad_request', 'ended=1 要带 limit 或 cursor 按页读');
      }
      let size = 50;
      if (limit !== undefined) {
        if (typeof limit !== 'string' || !/^\d+$/.test(limit)) {
          return fail(res, 400, 'bad_request', `limit 要是一个非负整数（会夹到 1–200），收到 ${JSON.stringify(limit)}`);
        }
        size = Math.min(200, Math.max(1, Number(limit)));
      }
      let before = null;
      if (cursor !== undefined) {
        const c = decodeCursor(cursor);
        const key = JSON.stringify([who || '']);
        if (!c || typeof c !== 'object' || Array.isArray(c) || c.k !== 'watches'
          || c.s !== key || typeof c.a !== 'string' || !Number.isInteger(c.i)) {
          return res.status(400).json({ code: 'invalid_cursor' });
        }
        before = { at: c.a, id: c.i };
      }
      const take = size + 1;
      const got = watches.listEnded(who, before, take);
      const page = got.slice(0, size);
      const last = page[page.length - 1];
      return res.json({
        watches: page.map(publicRow),
        nextCursor: got.length > size
          ? encodeCursor({ k: 'watches', s: JSON.stringify([who || '']), a: last.ended_at, i: last.id })
          : null,
      });
    }
    if (limit !== undefined || cursor !== undefined) {
      return fail(res, 400, 'bad_request', 'limit / cursor 只跟 ended=1 一起带');
    }
    return res.json(watches.list(who).map(publicRow));
  });

  router.post('/api/thread-watches', async (req, res) => {
    const who = actor(req);
    if (req.mousecrewAuth?.kind !== 'scoped' || !who) return fail(res, 403, 'scoped_only');
    const parsed = fields(req.body);
    if (parsed.error) return fail(res, 400, 'bad_field', parsed.error);
    const found = await readThread(parsed.value.thread);
    if (found.offline) return res.status(502).json({ error: OFFLINE });
    if (found.missing) return fail(res, 404, 'thread_not_found');
    const names = ownerNames(who);
    const owns = names.has(found.row.owner);
    const access = threadAccess(req, manager, owns ? { ...found.row, owner: who } : found.row, {
      write: true, homeOnly,
    });
    if (access === 'hide') return fail(res, 404, 'thread_not_found');
    if (!owns || access === 'forbid') return fail(res, 403, 'not_thread_owner');
    if (found.row.archived_at || found.row.archivedAt || DONE_THREAD_STATES.has(found.row.status)) {
      return fail(res, 409, 'thread_closed');
    }
    try {
      const created = watches.create({ ...parsed.value, owner: who });
      return res.status(201).json(publicRow(created));
    } catch (error) {
      if (error.code === 'watch_exists') {
        // One reminder per thread, a firing one included. Unwatch only stops the caller's own (owner === who),
        // so a reminder left by a previous thread owner gets no "unwatch it" advice.
        const which = error.watchId ? ` #${error.watchId}` : '';
        if (error.watchOwner === who) {
          return fail(res, 409, error.code, `这条线已挂着提醒${which}（正在响的也算）：先 thread_unwatch 这条线撤掉它，再挂`);
        }
        const by = error.watchOwner ? `，是「${error.watchOwner}」挂的` : '';
        return fail(res, 409, error.code,
          `这条线已挂着提醒${which}（正在响的也算）${by}：thread_unwatch 只撤自己挂的，你撤不了；请挂它的那只撤，或等这条响完再挂`);
      }
      if (error.code === 'watch_limit') return fail(res, 409, error.code);
      return fail(res, 500, 'watch_write_failed');
    }
  });

  router.delete('/api/thread-watches/:thread', (req, res) => {
    const scoped = req.mousecrewAuth?.kind === 'scoped';
    const who = scoped ? actor(req) : null;
    if (scoped && !who) return fail(res, 403, 'scoped_only');
    const stopped = watches.unwatch(req.params.thread, who);
    if (!stopped) return fail(res, 404, 'no_active_watch');
    say('info', `盯梢停了：线「${stopped.thread}」（unwatched）`);
    return res.json(publicRow(stopped));
  });

  return router;
}

module.exports = { createThreadWatchesRouter };
