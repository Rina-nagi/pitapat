// Thread metadata owner: validation and derived progress/read relations.
const { known } = require("./project-validation");

function projectDetail(registry, lead) {
  try {
    if (typeof registry?.records !== "function") {
      return `${lead}用 project_list 查看可选项目；没有项目就用 project_create（会连线一起开）；只有自己看的想法用 space: private。`;
    }
    const projects = registry.records(false);
    if (!projects.length) {
      return `${lead}现在没有项目，用 project_create（会连线一起开）；只有自己看的想法用 space: private。`;
    }
    const choices = projects.map((row) => `${row.id}（${row.name}）`).join("、");
    return `${lead}可选项目：${choices}。只有自己看的想法用 space: private。`;
  } catch {
    return `${lead}用 project_list 查看可选项目；没有项目就用 project_create（会连线一起开）；只有自己看的想法用 space: private。`;
  }
}

/** Promote (discussing → building) is where a project becomes required. */
function projectRequiredDetail(registry) {
  return projectDetail(registry, "升格要挂项目（讨论中可以不挂，地图可以没有）：带 project 再升格，或者先 thread_set project 挂上。");
}

/** Clearing the project a thread already carries stays refused — swap it instead. */
function clearProjectDetail(registry) {
  return projectDetail(registry, "这条线挂着的项目不能清空；要换项目就挂另一个。");
}

function validate({
  store,
  config: registry,
  project = "",
  kind = "",
  parent = "",
  map_item = "",
  holder = "",
}) {
  if (!["main", "branch"].includes(kind))
    return { error: "bad_kind", detail: "kind must be main or branch" };
  if (kind === "branch" && parent && !project) {
    project = store.thread.get.get(parent)?.project || "";
  }
  if (project && !known(registry, project))
    return { error: "bad_project", detail: "project must exist" };
  if (kind === "branch") {
    if (!parent) return { error: "parent_required" };
    const p = store.thread.get.get(parent);
    if (
      !p ||
      p.space !== "public" ||
      p.kind !== "main" ||
      p.archived_at ||
      (project && p.project !== project)
    )
      return {
        error: "bad_parent",
        detail: "parent must be a live public main thread in the same project",
      };
  }
  if (kind !== "branch" && parent) return { error: "parent_forbidden" };
  if (map_item !== "" && map_item !== null) {
    if (!Number.isInteger(Number(map_item)) || Number(map_item) < 1)
      return {
        error: "bad_map_item",
        detail: "map_item must be a positive integer",
      };
    if (kind !== "main")
      return {
        error: "bad_map_item",
        detail: "only main threads can attach to map items",
      };
    const item = store.db
      .prepare("SELECT project FROM map_items WHERE id = ?")
      .get(Number(map_item));
    if (!item || item.project !== project)
      return {
        error: "bad_map_item",
        detail: "map item must belong to the thread project",
      };
  }
  if (String(holder).length > 64)
    return { error: "bad_holder", detail: "holder must be at most 64 characters" };
  return null;
}

/**
 * What the order's LAST closed timeline entry says — one judgement for every
 * reader. An order can be cancelled, reopened and closed again, so only the
 * last entry counts; a closed row without a close entry (or with a timeline
 * that will not parse) is 'closed_unknown': it did not land, but it is not
 * cancelled either — the item stays attached to it.
 */
function closeKind(order, isCancelClose) {
  if (!order || order.status !== "closed") return "open";
  let close = null;
  try {
    const timeline = JSON.parse(order.timeline || "[]");
    if (Array.isArray(timeline)) {
      for (let i = timeline.length - 1; i >= 0; i -= 1) {
        if (timeline[i] && timeline[i].status === "closed") { close = timeline[i]; break; }
      }
    } else return "closed_unknown";
  } catch { return "closed_unknown"; }
  if (!close) return "closed_unknown";
  return isCancelClose(close.from, close.status, close) ? "cancelled" : "closed_done";
}

function orderLanded(order, isCancelClose, homeOrder = false) {
  if (!order) return false;
  if (order.status === "pending_restart" || (homeOrder && order.status === "accepted")) return true;
  return closeKind(order, isCancelClose) === "closed_done";
}

/** The plan item carries a live order — one that has not been cancelled away. */
function hasActiveOrder(store, orderId, isCancelClose) {
  if (!orderId) return false;
  const order = store.order.getById.get(orderId);
  if (!order) return false;
  return closeKind(order, isCancelClose) !== "cancelled";
}

/**
 * The one plan algorithm, as a pure function over already-read rows: an item
 * with a live order follows the order; an item whose order was cancelled or
 * does not exist, and every item without one, follows the hand tick. orderOf
 * resolves an order id once per caller (a per-thread read passes a store
 * lookup; a page read passes a batch cache) — there is exactly one algorithm
 * either way, and SQL never enters it.
 */
function computeProgress(planRowsInput, orderOf, isCancelClose) {
  const plan = planRowsInput.map((p) => {
    const o = p.order_id ? orderOf(p.order_id) : null;
    const done = p.order_id && o && closeKind(o, isCancelClose) !== "cancelled"
      ? orderLanded(o, isCancelClose)
      : !!p.done;
    return { ...p, order: o?.id || p.order_id || "", done };
  });
  const open = plan.find((x) => !x.done);
  return {
    plan,
    progress: {
      done: plan.filter((x) => x.done).length,
      total: plan.length,
      current_idx: open ? open.idx : null,
    },
  };
}

function progress(store, row, isCancelClose) {
  return computeProgress(
    planRows(store, row.name),
    (id) => store.order.getById.get(id) || null,
    isCancelClose,
  );
}

function related(store, row, isCancelClose) {
  const orders = row.space === "private" ? [] : store.db
    .prepare(
      "SELECT id,title,status FROM work_orders WHERE thread=? ORDER BY created_at,id",
    )
    .all(row.kind === "branch" ? row.parent : row.name)
    .map((x, i) => ({ ...x, n: i + 1 }));
  if (row.kind !== "main") return { orders };
  const branches = store.thread.byParent
    .all(row.name)
    .map((x) => ({
      name: x.name,
      status: x.status,
      holder: x.holder || "",
      progress: progress(store, x, isCancelClose).progress,
    }));
  return { branches, orders };
}

function validateProjectChange({ store, config, row, project }) {
  if (row.space !== "public" || row.kind !== "main") return { error: "bad_state" };
  const value = String(project || "");
  if (!value.trim()) return { error: "need_project", detail: clearProjectDetail(config) };
  if (value === row.project) return null;
  if (!known(config, value)) return { error: "bad_project", detail: "project must exist" };
  if (row.map_item != null) {
    return { error: "bad_map_item", detail: "clear the current map item before changing project" };
  }
  return null;
}

function setProject(store, row, project) {
  store.thread.setProject.run(project, row.name);
  store.thread.setBranchProject.run(project, row.name);
}

function setField(store, name, field, value) {
  if (!["map_item", "holder"].includes(field))
    throw new Error("unsupported metadata field");
  store.db
    .prepare(
      `UPDATE threads SET ${field} = ?, updated_at = datetime('now') WHERE name = ?`,
    )
    .run(
      field === "map_item" ? (value === "" ? null : Number(value)) : value,
      name,
    );
}
function planRows(store, name) {
  return store.db
    .prepare(
      'SELECT idx,done,text,order_id FROM thread_plan WHERE thread_name=? ORDER BY idx',
    )
    .all(name);
}
function setOrder(store, order, name, idx) {
  store.db
    .prepare('UPDATE thread_plan SET order_id=? WHERE thread_name=? AND idx=?')
    .run(order, name, idx);
}
module.exports = {
  validate, validateProjectChange, projectRequiredDetail, clearProjectDetail,
  computeProgress, progress, related, setProject, setField, planRows, setOrder,
  orderLanded, hasActiveOrder, closeKind,
};
