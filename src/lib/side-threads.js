'use strict';

// side-threads.js — where a side window reads and writes thread data: the home
// server when bridged, the local store otherwise. Rows come back normalized
// into the shape side-briefing consumes.

const briefing = require('./side-briefing');
const { bytesOf } = require('./side-timing');
const { mouseNameOf } = require('./identity');

const HOLDER_MAX = 64;
// Both kinds of home cap ?ids at 200; a home with a smaller cap answers 400.
const TITLE_IDS_PER_READ = 200;
const ORDER_READS_AT_ONCE = 8;

function sideDisplayName(parentName, topicName, max = HOLDER_MAX) {
  parentName = parentName.replaceAll('@', '＠').replace(/[\0\r\n]/g, ' ');
  topicName = topicName.replaceAll('@', '＠').replace(/[\0\r\n]/g, ' ');
  const head = `${parentName} · `;
  const room = Math.max(0, max - [...head].length);
  let tail = [...topicName].slice(0, room).join('');
  tail = tail.replace(/[ ·\-—]+$/u, '');
  return tail ? head + tail : [...`${parentName} · ${topicName}`].slice(0, max).join('');
}

function unavailable() {
  const error = new Error('main thread missing or archived');
  error.code = 'thread_unavailable';
  return error;
}

// A side window on a still-discussing thread holds the thread itself instead
// of a branch row — the home server answers in Chinese, the local store in
// English, and historical rows still carry the older idea/新想法 labels.
// Private threads never reach this check: admission refuses them first.
function threadDiscussing(row) {
  return ['discussing', '讨论中', 'idea', '新想法'].includes(row?.status);
}

// Growth and refusal read the live row, both vocabularies: a branch grows
// only on a building, unarchived thread; a finished thread is reused but
// never grows; a private thread never gets a side at all.
function threadBuilding(row) {
  return ['building', '施工中', 'doing', '进行中'].includes(row?.status);
}

function threadFinished(row) {
  return ['done', '完成', '已完成'].includes(row?.status);
}

function threadArchived(row) {
  return !!(row?.archived_at || row?.archivedAt
    || row?.status === '已归档' || row?.status === 'archived');
}

function threadPrivate(row) {
  return !!(row && (['private', '私有'].includes(row.space)
    || (row.kind === '' && row.space !== 'public' && row.space !== '公共')));
}

// The mouse shape branchFor/openBranch consume — moved here so the resume
// path and the opening path share one implementation.
function mouseContext(space, homeBridge) {
  return {
    id: homeBridge ? space.homeIdentity?.id : space.id,
    workspace: space.id,
    displayName: mouseNameOf(space),
    workspaceIdentity: space.homeIdentity,
  };
}

// Home answers a missing thread with HTTP 404, which the home connection
// rejects as http_404. getThread keeps that throw (its other callers read it
// as "gone"); a caller that creates on absence catches it with this.
function missingAsNull(error) {
  if (error?.code === 'http_404') return null;
  throw error;
}

function normalizedRows(rows) {
  return rows.map(briefing.normalizeThreadRow).filter(Boolean).sort((left, right) => {
    const leftAt = Date.parse(left.updated_at || left.updatedAt || left.updated || 0);
    const rightAt = Date.parse(right.updated_at || right.updatedAt || right.updated || 0);
    return (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
  });
}

function createSideThreads({ store, homeBridge, threadReads, createThread, say = () => {} }) {
  function ownerFor(mouse) {
    return homeBridge ? mouse.workspaceIdentity?.id : (mouse.workspace || mouse.id);
  }

  // 每一趟「叫回」要知道读家那几下花在哪：读的那几处多收一个 read，读到/读不到
  // 都报一声（read 口子路径、bytes 回话 JSON 的字节、ok），不配家桥的本机读不报。
  async function orderRow(orderId, read = null) {
    const path = `/api/orders/${encodeURIComponent(orderId)}`;
    if (homeBridge) {
      let response;
      try { response = await homeBridge.requestData('get', path); }
      catch (error) { read?.({ read: path, bytes: null, ok: false }); throw error; }
      read?.({ read: path, bytes: bytesOf(response), ok: true });
      const order = response?.data || response;
      if (!order || order.error || typeof order !== 'object') {
        const error = new Error(order?.error || 'order not found');
        error.code = 'order_lookup';
        throw error;
      }
      if (Array.isArray(order.timeline)) return { ...order, timeline: JSON.stringify(order.timeline) };
      return order;
    }
    const order = store.order.getById.get(orderId);
    if (!order || order.error || typeof order !== 'object') {
      const error = new Error(order?.error || 'order not found');
      error.code = 'order_lookup';
      throw error;
    }
    return order;
  }

  async function titlesOneByOne(ids, titles) {
    const queue = [...ids];
    const read = async () => {
      while (queue.length) {
        const id = queue.shift();
        try { titles.set(id, (await orderRow(id))?.title || null); } catch { /* unreadable row stays null */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ORDER_READS_AT_ONCE, queue.length) }, read));
  }

  async function homeTitles(ids, titles) {
    const query = new URLSearchParams({ ids: ids.join(','), brief: 'title' });
    let rows;
    try { rows = await homeBridge.requestData('get', `/api/orders?${query}`); } catch (error) {
      // 400: a home from before ?ids/brief=title. Anything else (offline,
      // timeout) would fail the same way one order at a time.
      if (error?.code === 'http_400') await titlesOneByOne(ids, titles);
      return;
    }
    if (!Array.isArray(rows)) return;
    // A home that ignores ?ids answers with every order: keep this batch's.
    const batch = new Set(ids);
    for (const row of rows) if (batch.has(row?.id)) titles.set(row.id, row.title || null);
  }

  // id → title (null when unreadable) for every id asked, in as few reads as
  // the home allows.
  async function orderTitles(ids) {
    const titles = new Map([...new Set(ids)].map(id => [id, null]));
    const asked = [...titles.keys()];
    if (!homeBridge) {
      for (const row of store.order.getByIds.all(JSON.stringify(asked))) titles.set(row.id, row.title || null);
      return titles;
    }
    for (let at = 0; at < asked.length; at += TITLE_IDS_PER_READ) {
      await homeTitles(asked.slice(at, at + TITLE_IDS_PER_READ), titles);
    }
    return titles;
  }

  async function getThread(name, read = null) {
    if (!name) return null;
    if (homeBridge) {
      const path = homeBridge.threadProtocol.detailQuery(name);
      let row;
      try { row = await homeBridge.requestData('get', path); }
      catch (error) { read?.({ read: path, bytes: null, ok: false }); throw error; }
      read?.({ read: path, bytes: bytesOf(row), ok: true });
      return briefing.normalizeThreadRow(row);
    }
    const row = store.thread.get.get(name);
    if (!row) return null;
    const plan = store.db.prepare('SELECT idx,done,text FROM thread_plan WHERE thread_name=? ORDER BY idx').all(name)
      .map((p) => ({ checked: !!p.done, text: p.text }));
    const log = store.threadLog.byThread.all(name);
    return { ...row, plan, log };
  }

  // For the collect report: ?discussion=1 folds the discussion-period lines
  // back out of the home server's answer; the local store already returns
  // them inside `log` (byThread includes the discussing phase).
  async function getThreadWithDiscussion(name) {
    if (!homeBridge) return getThread(name);
    if (!name) return null;
    const path = `/api/threads/${encodeURIComponent(name)}?discussion=1`;
    const first = briefing.normalizeThreadRow(await homeBridge.requestData('get', path));
    if (!first) return first;
    const log = [...first.log];
    const seen = new Set();
    for (let cursor = first.log_cursor; cursor && !seen.has(cursor);) {
      seen.add(cursor);
      const page = briefing.normalizeThreadRow(
        await homeBridge.requestData('get', `${path}&log_cursor=${encodeURIComponent(cursor)}`),
      );
      if (!page) break;
      log.unshift(...page.log);
      cursor = page.log_cursor;
    }
    return { ...first, log };
  }

  async function mainThread(name) {
    const response = homeBridge
      ? await homeBridge.requestData('get', homeBridge.threadProtocol.detailQuery(name))
      : store.thread.get.get(name);
    const row = response?.data || response;
    if (!row || row.error || typeof row !== 'object'
        || row.archived_at || row.archivedAt
        || row.status === '已归档' || row.status === 'archived') throw unavailable();
    return row;
  }

  async function branchFor(mouse, thread, read = null) {
    const owner = ownerFor(mouse);
    if (homeBridge) {
      const path = homeBridge.threadProtocol.branchQuery(thread, owner);
      let rows;
      try { rows = await homeBridge.requestData('get', path); }
      catch (error) { read?.({ read: path, bytes: null, ok: false }); throw error; }
      // An unrecognizable reply is a read failure, not an empty list — the
      // caller's hold-and-retry path needs the throw, not a false "no branch".
      const list = Array.isArray(rows) ? rows : rows?.threads;
      if (!Array.isArray(list)) {
        read?.({ read: path, bytes: bytesOf(rows), ok: false });
        throw new Error('branch lookup returned an unreadable reply');
      }
      read?.({ read: path, bytes: bytesOf(rows), ok: true });
      return list.find((row) => row.owner === owner
        && (row.parent === thread || row.parent_thread === thread)) || null;
    }
    return store.db.prepare(`SELECT * FROM threads
      WHERE archived_at IS NULL AND kind='branch' AND parent=? AND owner=?
      ORDER BY updated_at DESC LIMIT 1`).get(thread, owner) || null;
  }

  async function openBranch(mouse, thread, project) {
    const name = sideDisplayName(mouse.mouseName || mouse.displayName || mouse.id, thread);
    const owner = ownerFor(mouse);
    if (homeBridge) {
      const created = await homeBridge.requestData('post', '/api/threads',
        homeBridge.threadProtocol.branchBody(name, owner, project, thread));
      if (!created || created.error || created.ok === false) {
        const error = new Error(`branch create failed: ${created?.error || 'unknown'}`);
        error.step = 'open_branch';
        error.code = created?.error;
        throw error;
      }
      return name;
    }
    const created = createThread({
      name, owner, goal: '', next: '', prev: '', project,
      kind: 'branch', parent: thread, map_item: '', holder: '',
    });
    if (!created.ok) {
      const error = new Error(created.error);
      error.step = 'open_branch';
      error.code = created.error;
      error.status = created.status;
      error.detail = created.detail;
      throw error;
    }
    return name;
  }

  async function openMain(mouse, thread, project) {
    const owner = ownerFor(mouse);
    if (homeBridge) {
      const created = await homeBridge.requestData('post', '/api/threads',
        homeBridge.threadProtocol.mainBody(thread, owner, project));
      if (!created || created.error || created.ok === false) {
        const error = new Error(created?.error || 'main thread create failed');
        error.code = created?.error;
        error.status = created?.status;
        throw error;
      }
      return briefing.normalizeThreadRow(created.data || { thread, owner, project, kind: '主线' });
    }
    const created = createThread({
      name: thread, owner, goal: '', next: '', prev: '', project,
      kind: 'main', parent: '', map_item: '', holder: '',
    });
    if (!created.ok) {
      const error = new Error(created.error);
      error.code = created.error;
      error.status = created.status;
      error.detail = created.detail;
      throw error;
    }
    return briefing.normalizeThreadRow(created.row);
  }

  async function threadRows(mode, owner, limit = 200) {
    if (homeBridge) {
      const page = await homeBridge.requestData('get', homeBridge.threadProtocol.listQuery(mode, owner, limit));
      if (!Array.isArray(page?.threads)) throw new Error('thread list returned an unreadable reply');
      return normalizedRows(page.threads);
    }
    const [column, values] = mode === 'open' ? ['status', ['discussing', 'building']]
      : mode === 'main' ? ['kind', ['main']] : ['owner', [owner]];
    if (store.threadsMigrationFailed) {
      return normalizedRows(store.db.prepare(`SELECT * FROM threads WHERE archived_at IS NULL AND ${column} IN (${
        values.map(() => '?').join(', ')}) ORDER BY updated_at DESC, name DESC LIMIT ?`).all(...values, limit));
    }
    const query = threadReads.sqlForPage({ [column]: values.join(','), limit: String(limit) });
    return normalizedRows(query ? store.db.prepare(query.sql).all(...query.params).slice(0, limit) : []);
  }

  async function namedRows(names) {
    const wanted = [...new Set(names)];
    const rows = [];
    if (homeBridge) {
      for (const endpoint of homeBridge.threadProtocol.namesQueries(wanted)) {
        const page = await homeBridge.requestData('get', endpoint);
        if (!Array.isArray(page?.threads)) throw new Error('thread list returned an unreadable reply');
        rows.push(...page.threads);
      }
    } else {
      const hasSpace = store.db.prepare("SELECT 1 AS present FROM pragma_table_info('threads') WHERE name='space'").get();
      for (let at = 0; at < wanted.length; at += 50) {
        rows.push(...store.db.prepare(`SELECT * FROM threads WHERE archived_at IS NULL${
          hasSpace ? " AND COALESCE(space,'public')='public'" : ''
        } AND name IN (SELECT value FROM json_each(?))`).all(JSON.stringify(wanted.slice(at, at + 50))));
      }
    }
    return normalizedRows(rows);
  }

  async function threadOrders(parentThread, read = null) {
    if (!parentThread) return [];
    if (homeBridge) {
      const path = `/api/orders?${new URLSearchParams({ brief: '1', thread: parentThread })}`;
      let rows;
      try { rows = await homeBridge.requestData('get', path); }
      catch (error) { read?.({ read: path, bytes: null, ok: false }); throw error; }
      const list = Array.isArray(rows) ? rows : rows?.orders;
      if (!Array.isArray(list)) {
        read?.({ read: path, bytes: bytesOf(rows), ok: false });
        throw new Error('order list returned an unreadable reply');
      }
      read?.({ read: path, bytes: bytesOf(rows), ok: true });
      // A home from before ?thread answers every order.
      return list.filter((order) => order.thread === parentThread)
        .map((order) => ({ id: order.id, status: order.status, title: order.title, assignee: order.assignee }));
    }
    return store.db.prepare('SELECT id,status,title,assignee FROM work_orders WHERE thread=? ORDER BY created_at')
      .all(parentThread);
  }

  // 只按 ids 读，每批不超 200（家的 ids 上限）：整份列表的门已经关了，这里不留给它走的路。
  async function allOrders(ids) {
    const fields = ['id', 'status', 'thread', 'updated_at', 'completed_at', 'git_branch'];
    const wanted = [...new Set(Array.isArray(ids) ? ids : [])];
    const out = [];
    for (let at = 0; at < wanted.length; at += TITLE_IDS_PER_READ) {
      const batch = wanted.slice(at, at + TITLE_IDS_PER_READ);
      if (!batch.length) break;
      const rows = homeBridge
        ? await homeBridge.requestData('get', `/api/orders?ids=${encodeURIComponent(batch.join(','))}&brief=1`)
        : store.db.prepare(`SELECT ${fields.join(',')} FROM work_orders
            WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(batch));
      const list = Array.isArray(rows) ? rows : rows?.orders;
      if (!Array.isArray(list) || list.some(order => !order || typeof order.id !== 'string'
          || typeof order.status !== 'string')) throw new Error('order list returned an unreadable reply');
      out.push(...list.map(order => Object.fromEntries(fields.map(field => [field, order[field] ?? null]))));
    }
    return out;
  }

  // 单号前缀只认项目列表里的：前缀换掉的老项目认不出它的树，那些树留着不动。
  async function projectPrefixes() {
    const rows = homeBridge
      ? await homeBridge.requestData('get', '/api/projects')
      : store.db.prepare('SELECT prefix FROM projects').all();
    const list = Array.isArray(rows) ? rows : rows?.projects;
    if (!Array.isArray(list)) throw new Error('project list returned an unreadable reply');
    return [...new Set(list.map(project => project?.prefix).filter(value => typeof value === 'string' && value))];
  }

  async function writeHolder(branch, holder, read = null) {
    try {
      if (homeBridge) {
        const path = `/api/threads/${encodeURIComponent(branch)}`;
        let reply;
        try { reply = await homeBridge.requestData('patch', path, homeBridge.threadProtocol.holderBody(holder)); }
        catch (error) {
          // 没读到回话（连接断了、被拒）：字节记 null，不拿请求体冒充回话。
          read?.({ read: path, bytes: null, ok: false });
          throw error;
        }
        read?.({ read: path, bytes: bytesOf(reply), ok: true });
      } else {
        store.db.prepare(`UPDATE threads SET holder = ?, updated_at = datetime('now') WHERE name = ?`)
          .run(holder, branch);
      }
      return true;
    } catch (error) {
      say(`holder ${holder ? '写' : '清'}${branch} 失败（${error.message}）——照常继续`);
      return false;
    }
  }

  // 写一行线日志：跟 thread_log 走一样的两路（配了家桥写服务器、没配写本机库），
  // no_plan_change 归线这种只追加不动计划。
  async function writeLog(name, who, what) {
    if (homeBridge) {
      const result = await homeBridge.requestData('post',
        `/api/threads/${encodeURIComponent(name)}/log`,
        { who, what, no_plan_change: true });
      if (result?.error) {
        const error = new Error(result.error);
        error.code = result.error;
        error.status = result.status;
        error.detail = result.detail;
        throw error;
      }
      return;
    }
    // INSERT ... SELECT 找不到那条线就一行不写：当写线失败报上去，标待认领。
    const result = store.threadLog.insert.run(name, who, what);
    if (!result?.changes) {
      const error = new Error('thread missing or archived');
      error.code = 'thread_unavailable';
      throw error;
    }
  }

  // store/homeBridge ride along for callers above this layer that answer
  // differently per build (the collect report reads the local ask board
  // through them; it never re-reads them here so the direction stays one-way).
  return {
    getThread, getThreadWithDiscussion, threadOrders, writeHolder, mainThread, branchFor, openBranch, openMain, openRows: () => threadRows('open'), mainRows: limit => threadRows('main', undefined, limit), ownerRows: owner => threadRows('owner', owner), namedRows, orderRow, orderTitles, writeLog,
    store, homeBridge, allOrders, projectPrefixes,
  };
}

module.exports = { createSideThreads, sideDisplayName, threadDiscussing, threadBuilding,
  threadFinished, threadArchived, threadPrivate, mouseContext, missingAsNull };
