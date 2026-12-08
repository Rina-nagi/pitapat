const express = require("express");
const { createMapItemsStore, mapTreeWithProgress, mainlinesOnMap, mainlineCards } = require("../lib/map-items");
function createMapItemsRouter({ requireToken, store, projects, isCancelClose }) {
  const maps = createMapItemsStore({ store, config: projects });
  const r = express.Router();
  r.use(requireToken);
  const fail = (res, e) =>
    res
      .status(e.code === "not_found" ? 404 : 400)
      .json({ error: e.code || "bad_request", detail: e.message });

  // Three layer reads, exactly one per request, none of
  // them the whole tree. root=1 answers the project's progress; parent=<id>
  // (empty string = the root level) answers one item's summary, the mainlines
  // hanging on it and the next layer's summaries; item=<id> answers one item.
  const LAYER_KEYS = ["root", "parent", "item"];
  function layer(req, res, project) {
    const badRequest = (detail) => res.status(400).json({ error: "bad_request", detail });
    const given = LAYER_KEYS.filter((k) => req.query[k] !== undefined);
    if (given.length > 1) return badRequest(`root / parent / item 一次只带一个，带了：${given.join("、")}`);
    const [mode] = given;
    const raw = req.query[mode];
    if (typeof raw !== "string") return badRequest(`${mode} 只能给一个值`);
    if (mode === "root" && raw !== "1") return badRequest(`root 只认 1，收到 ${JSON.stringify(raw)}`);
    const id = mode === "root" || (mode === "parent" && raw === "") ? null : Number(raw);
    if (id !== null && !(Number.isInteger(id) && id >= 1)) {
      return badRequest(`${mode} 要是 ≥1 的整数${mode === "parent" ? "（空串 ＝ 根这一层）" : ""}`);
    }
    try {
      const view = maps.layers(project, mainlinesOnMap(store, project));
      if (mode === "root") return res.json({ project, progress: view.progress, has_items: view.has_items });
      const node = id === null ? null : view.node(id);
      if (id !== null && !node) {
        return res.status(404).json({ error: "not_found", detail: `项目「${project}」的地图上没有 ${id} 这一项` });
      }
      if (mode === "item") {
        return res.json({ project, item: { id: node.id, parent_id: node.parent_id, text: node.text, done: node.done } });
      }
      return res.json({
        project,
        item: node ? view.summary(node) : null,
        threads: node ? mainlineCards(store, node.threads.map((t) => t.name), isCancelClose) : [],
        items: (node ? node.children : view.roots).map(view.summary),
      });
    } catch (e) {
      return fail(res, e);
    }
  }

  r.get("/api/maps/:project", (req, res) => {
    try {
      if (LAYER_KEYS.some((k) => req.query[k] !== undefined)) return layer(req, res, req.params.project);
      res.json(mapTreeWithProgress({ store, maps, project: req.params.project, isCancelClose }));
    } catch (e) {
      fail(res, e);
    }
  });
  r.post("/api/maps", (req, res) => {
    try {
      if (Object.hasOwn(req.body || {}, "legacy_done"))
        return res.status(400).json({ error: "legacy_done_forbidden" });
      res.json({ ok: true, data: maps.add(req.body || {}) });
    } catch (e) {
      fail(res, e);
    }
  });
  r.patch("/api/maps/:id", (req, res) => {
    try {
      if (Object.hasOwn(req.body || {}, "legacy_done"))
        return res.status(400).json({ error: "legacy_done_forbidden" });
      res.json({
        ok: true,
        data: maps.edit({ id: req.params.id, text: req.body?.text }),
      });
    } catch (e) {
      fail(res, e);
    }
  });
  r.delete("/api/maps/:id", (req, res) => {
    try {
      const mains = store.db.prepare('SELECT name,map_item FROM threads').all();
      res.json({
        ok: true,
        data: maps.remove({
          id: req.params.id,
          hungBy: (id) =>
            mains.filter((x) => x.map_item === id).map((x) => x.name),
        }),
      });
    } catch (e) {
      fail(res, e);
    }
  });
  return r;
}
module.exports = { createMapItemsRouter };
