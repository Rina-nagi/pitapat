// thread-reads-page-sql.js — the paged thread read's SQL assembly: every
// index-driving combination its own UNION ALL branch ordered by
// (updated_at, name), the union keeping the first limit+1 across branches.
// Split out of thread-reads.js for the length gate: the read's contract-level
// logic (cursors, scope, the migration-failed scan) stays there; this file
// owns nothing but which SQL text a page compiles to.
//
// A private space carries the owner equality inside its own
// branch — public rows never need it and a cross-branch OR form would only
// blur which index drives the read.

const { marks, andOf, filterConds, statusesIn, kindsIn } = require('./thread-reads-shared');
const { THREAD_ARCHIVED_EXPR } = require('../db');

function visibilityOf(visibility) {
  return visibility && visibility.privateMode === 'all' ? 'all'
    : visibility && visibility.privateMode === 'owner' && visibility.owner ? 'owner' : 'no';
}

function spaceBranches(spaces, f, visMode, visOwner, branch) {
  const w = filterConds(f, ['status', 'kind', 'mapped']);
  const mappedC = f.mapped === null ? [] : ['(map_item IS NOT NULL) = ?'];
  const mappedP = f.mapped === null ? [] : [f.mapped ? 1 : 0];
  // owner asked ⇒ it joins the index-driving equality (one branch per owner
  // per (kind, status)); without it a skewed newest-slice scans other mice's
  // rows and the examined count follows the table.
  const ownerList = f.owners.length ? f.owners : [''];
  const branches = [];
  for (const sp of spaces) {
    const visC = sp === 'private' && visMode === 'owner' ? ['owner = ?'] : [];
    const visP = sp === 'private' && visMode === 'owner' ? [visOwner] : [];
    for (const kd of kindsIn([sp], f.kind)) {
      for (const st of statusesIn([sp], f.statuses)) {
        for (const ow of ownerList) {
          const ownEq = f.owners.length ? ['owner = ?'] : [];
          const ownP = f.owners.length ? [ow] : [];
          branches.push(branch(
            ['space = ?', 'kind = ?', ...mappedC, 'status = ?', ...ownEq, ...visC, ...w.c],
            [sp, kd, ...mappedP, st, ...ownP, ...visP, ...w.p],
          ));
        }
      }
    }
  }
  return branches;
}

// One branch per kind × mapped × status × space — the project index carries
// (map_item IS NOT NULL) as its third column, so a mapped=1 page never walks
// unmapped rows even when the newest slice is nothing else.
function projectBranches(spaces, f, visMode, visOwner, branch) {
  const w = filterConds(f, ['status', 'project', 'kind', 'mapped']);
  const sc = [`+space IN (${marks(spaces)})`];
  const combos = [];
  for (const kd of kindsIn(spaces, f.kind)) {
    for (const mp of f.mapped === null ? [1, 0] : [f.mapped ? 1 : 0]) {
      for (const st of statusesIn(spaces, f.statuses)) combos.push([kd, mp, st]);
    }
  }
  const one = (sp) => (kd, mp, st) => {
    if (!kindsIn([sp], f.kind).includes(kd) || !statusesIn([sp], f.statuses).includes(st)) return null;
    const visC = sp === 'private' && visMode === 'owner' ? ['+owner = ?'] : [];
    const visP = sp === 'private' && visMode === 'owner' ? [visOwner] : [];
    return branch(
      ['project = ?', 'kind = ?', '(map_item IS NOT NULL) = ?', 'status = ?', ...visC, ...sc, ...w.c],
      [f.project, kd, mp, st, ...visP, ...spaces, ...w.p],
    );
  };
  return spaces.flatMap((sp) => combos.map((c) => one(sp)(...c)).filter(Boolean));
}

function parentBranches(spaces, f, visMode, visOwner, branch) {
  const w = filterConds(f, ['status', 'parent']);
  const branches = [];
  for (const st of statusesIn(spaces, f.statuses)) {
    for (const sp of spaces) {
      if (!statusesIn([sp], f.statuses).includes(st)) continue;
      const visC = sp === 'private' && visMode === 'owner' ? ['+owner = ?'] : [];
      const visP = sp === 'private' && visMode === 'owner' ? [visOwner] : [];
      branches.push(branch(
        ['parent = ?', 'status = ?', ...visC, '+space = ?', ...w.c],
        [f.parent, st, ...visP, sp, ...w.p],
      ));
    }
  }
  return branches;
}

/**
 * The paged read's SQL ⇒ { sql, params } or null (nothing can match).
 * Caller contract: never invoked on a migration-failed database — those scan.
 */
function pageQuery({ scope, f, visibility, after, size }) {
  const take = size + 1;
  const tail = after ? ['(updated_at, name) < (?, ?)'] : [];
  const tailP = after ? [after.u, after.t] : [];
  const archives = scope.includeArchived ? [0, 1] : [0];
  const branch = (conds, params) => archives.map((archived) => ({
    sql: `SELECT * FROM (SELECT * FROM threads WHERE ${andOf([...conds, `${THREAD_ARCHIVED_EXPR} = ?`, ...tail])} ORDER BY updated_at DESC, name DESC LIMIT ?)`,
    params: [...params, archived, ...tailP, take],
  }));
  const visMode = visibilityOf(visibility);
  const spaces = (scope.spaces || ['public', 'private']).filter((sp) => sp !== 'private' || visMode !== 'no');
  if (!spaces.length) return null;
  const visOwner = visibility?.owner;
  const lead = f.parent ? 'parent' : f.project || f.unassigned ? 'project' : 'space';
  const branches = (lead === 'space' ? spaceBranches(spaces, f, visMode, visOwner, branch)
    : lead === 'project' ? projectBranches(spaces, f, visMode, visOwner, branch)
      : parentBranches(spaces, f, visMode, visOwner, branch)).flat();
  if (!branches.length) return null;
  if (branches.length > 500) {
    const error = new Error(`筛法展开为 ${branches.length} 支 UNION（${lead} 领头，space=${spaces.join(',')}，kind=${f.kind || '全部'}，status=${f.statuses.join(',') || '全部'}，owner=${f.owners.length || '不限'}，archived=${archives.length} 档），超过 SQLite 上限 500；请减少 owner 或收窄 space / kind / status / archived`);
    error.code = 'bad_request';
    throw error;
  }
  return {
    sql: `${branches.map((b) => b.sql).join(' UNION ALL ')} ORDER BY updated_at DESC, name DESC LIMIT ?`,
    params: [...branches.flatMap((b) => b.params), take],
  };
}

module.exports = { pageQuery };
