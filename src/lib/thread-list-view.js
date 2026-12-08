// The board reads every field from /api/threads. The thread_list tool answers with a
// short roster instead, because Pi cuts a tool result at 50 KB.
const NEXT_MAX = 60;
const GOAL_MAX = 30;
const KEPT = ['name', 'status', 'owner', 'kind', 'parent', 'project', 'map_item', 'blocked_by', 'needs_human', 'holder'];

function listRow(row) {
  const kept = {};
  for (const key of KEPT) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== '') kept[key] = row[key];
  }
  if (row.goal_head) kept.goal_head = String(row.goal_head).slice(0, GOAL_MAX);
  if (row.next) kept.next = String(row.next).slice(0, NEXT_MAX);
  return kept;
}

function threadListView(rows, { done = false } = {}) {
  if (!Array.isArray(rows)) return rows;
  return rows.filter((row) => done || row.status !== 'done').map(listRow);
}

module.exports = { threadListView };
