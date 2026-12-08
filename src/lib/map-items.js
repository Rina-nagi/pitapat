const { known } = require("./project-validation");

function createMapItemsStore({ store, config: registry }) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS map_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  parent_id INTEGER REFERENCES map_items(id),
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  legacy_done INTEGER NOT NULL DEFAULT 0
 )`);
  // The layer reads walk one project's items in tree order; it belongs with
  // the table because db.js runs before this table exists.
  db.exec('CREATE INDEX IF NOT EXISTS idx_map_items_project ON map_items(project, parent_id, idx)');
  const q = {
    one: db.prepare("SELECT * FROM map_items WHERE id = ?"),
    all: db.prepare(
      "SELECT * FROM map_items WHERE project = ? ORDER BY parent_id, idx, id",
    ),
    max: db.prepare(
      "SELECT COALESCE(MAX(idx),0) n FROM map_items WHERE project = ? AND parent_id IS ?",
    ),
    add: db.prepare(
      "INSERT INTO map_items(project,parent_id,idx,text) VALUES(?,?,?,?)",
    ),
    edit: db.prepare("UPDATE map_items SET text=? WHERE id=?"),
    kids: db.prepare("SELECT COUNT(*) n FROM map_items WHERE parent_id=?"),
    del: db.prepare("DELETE FROM map_items WHERE id=?"),
  };
  function fail(error, detail) {
    const e = new Error(detail);
    e.code = error;
    throw e;
  }
  function validProject(value) {
    const p = String(value ?? "").trim();
    if (!p) fail("bad_request", "project 必填");
    if (!known(registry, p)) fail("bad_request", `project：没有「${p}」这个项目`);
    return p;
  }
  function row(r) {
    return {
      id: r.id,
      project: r.project,
      parent_id: r.parent_id ?? "",
      idx: r.idx,
      text: r.text,
      legacy_done: !!r.legacy_done,
    };
  }
  function get(id) {
    const r = q.one.get(Number(id));
    if (!r) fail("not_found", `没有 ${id} 这一项`);
    return r;
  }
  function add({ project: p, text, parent_id }) {
    const pr = validProject(p);
    const t = String(text ?? "").trim();
    if (!t) fail("bad_request", "text 不能为空");
    const parent =
      parent_id === "" || parent_id == null ? null : get(parent_id);
    if (parent && parent.project !== pr)
      fail("bad_request", "parent_id 项目不一致");
    const idx = q.max.get(pr, parent?.id ?? null).n + 1;
    const x = q.add.run(pr, parent?.id ?? null, idx, t);
    return row(q.one.get(x.lastInsertRowid));
  }
  function edit({ id, text }) {
    get(id);
    const t = String(text ?? "").trim();
    if (!t) fail("bad_request", "text 不能为空");
    q.edit.run(t, Number(id));
    return row(q.one.get(Number(id)));
  }
  function remove({ id, hungBy }) {
    const r = get(id);
    if (q.kids.get(r.id).n) fail("bad_request", "下面还有子项");
    if (hungBy?.(r.id)?.length) fail("bad_request", "还有线挂在这一项上");
    q.del.run(r.id);
    return row(r);
  }
  // One build for the whole tree and the layer reads:
  // entry(t) shapes how a mainline hangs on its item; settle() answers done.
  function build(p, mainlines, entry) {
    const pr = validProject(p);
    const all = q.all.all(pr);
    const by = new Map(
      all.map((x) => [
        x.id,
        { ...row(x), done: false, children: [], threads: [] },
      ]),
    );
    const roots = [];
    for (const x of by.values())
      (x.parent_id ? by.get(x.parent_id)?.children : roots).push(x);
    for (const x of mainlines.filter((line) => line.map_item)) {
      by.get(Number(x.map_item))?.threads.push(entry(x));
    }
    let done = 0;
    let total = 0;
    const settle = (x) => {
      x.children.forEach(settle);
      x.done =
        x.children.length || x.threads.length
          ? x.threads.every((t) => t.status === "done") &&
            x.children.every((c) => c.done)
          : !!x.legacy_done;
      if (!x.children.length) {
        total += 1;
        if (x.done) done += 1;
      }
      return x.done;
    };
    roots.forEach(settle);
    return { project: pr, nodes: by, roots, progress: { done, total } };
  }

  function tree(p, mainlines = []) {
    const t = build(p, mainlines, (x) => ({
      name: x.name,
      status: x.status,
      holder: x.holder || "",
      progress: x.progress,
    }));
    return { project: t.project, progress: t.progress, items: t.roots };
  }

  /**
   * The layer reads: the same tree, but every item only as a summary — never
   * the whole tree in one answer.
   *   summary: { id, parent_id, idx, text, done, children_count, children_done,
   *     thread_count, leaf_progress:{done,total} }
   *   thread_count = mainlines hanging in the subtree; leaf_progress = leaves
   *   done / total in the subtree (a leaf counts as one); children_done =
   *   direct children already done.
   */
  function layers(p, mainlines = []) {
    const t = build(p, mainlines, (x) => ({ name: x.name, status: x.status }));
    const sub = new Map();
    const walk = (x) => {
      x.children.forEach(walk);
      const acc = { threads: x.threads.length, done: 0, total: 0 };
      if (!x.children.length) { acc.total = 1; acc.done = x.done ? 1 : 0; }
      for (const c of x.children) {
        const y = sub.get(c.id);
        acc.threads += y.threads; acc.done += y.done; acc.total += y.total;
      }
      sub.set(x.id, acc);
    };
    t.roots.forEach(walk);
    const summary = (x) => ({
      id: x.id, parent_id: x.parent_id, idx: x.idx, text: x.text, done: x.done,
      children_count: x.children.length,
      children_done: x.children.filter((c) => c.done).length,
      thread_count: sub.get(x.id).threads,
      leaf_progress: { done: sub.get(x.id).done, total: sub.get(x.id).total },
    });
    return {
      project: t.project, progress: t.progress, has_items: t.nodes.size > 0,
      node: (id) => t.nodes.get(id) || null, summary, roots: t.roots,
    };
  }
  return { add, edit, remove, tree, layers, get };
}

// This project's map reads only this project's mainlines — joined through
// map_items so a growing unrelated thread table never enters the scan.
// kind and project both compare: the write door keeps them consistent, and the
// old whole-tree read meant exactly this intersection.
function mainlinesOnMap(store, project) {
  return store.db
    .prepare(`SELECT t.* FROM map_items m JOIN threads t ON t.map_item = m.id
      WHERE m.project = ? AND +t.project = ? AND +t.kind = 'main' AND t.archived_at IS NULL
      ORDER BY t.rowid`)
    .all(project, project);
}

function mapTreeWithProgress({ store, maps, project, isCancelClose }) {
  const { progress } = require("./thread-metadata");
  const mains = mainlinesOnMap(store, project).map((row) => ({
    ...row,
    progress: progress(store, row, isCancelClose).progress,
  }));
  return maps.tree(project, mains);
}

// The layer reads' thread cards: name/status/holder/progress/kind/next/
// blocked_by, one batch of plan rows for exactly the asked threads.
function mainlineCards(store, names, isCancelClose) {
  if (!names.length) return [];
  const { computeProgress } = require("./thread-metadata");
  const json = JSON.stringify(names);
  const rows = store.db
    .prepare('SELECT * FROM threads WHERE name IN (SELECT value FROM json_each(?))')
    .all(json);
  const byName = new Map(rows.map((r) => [r.name, r]));
  const plans = new Map();
  for (const p of store.db
    .prepare(`SELECT thread_name, idx, done, text, order_id FROM thread_plan
      WHERE thread_name IN (SELECT value FROM json_each(?)) ORDER BY thread_name, idx`)
    .all(json)) {
    if (!plans.has(p.thread_name)) plans.set(p.thread_name, []);
    plans.get(p.thread_name).push({ idx: p.idx, done: p.done, text: p.text, order_id: p.order_id });
  }
  const cache = new Map();
  const orderOf = (id) => {
    if (!cache.has(id)) cache.set(id, store.order.getById.get(id) || null);
    return cache.get(id);
  };
  return names.filter((n) => byName.has(n)).map((n) => {
    const r = byName.get(n);
    return {
      name: r.name, status: r.status, holder: r.holder || '',
      progress: computeProgress(plans.get(r.name) || [], orderOf, isCancelClose).progress,
      kind: r.kind || '', next: r.next || '', blocked_by: r.blocked_by || '',
    };
  });
}

module.exports = { createMapItemsStore, mapTreeWithProgress, mainlinesOnMap, mainlineCards };
