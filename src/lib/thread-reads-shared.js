// thread-reads-shared.js — the small SQL-piece helpers the thread reads and
// their page-SQL assembly both need: parameter marks, AND-of-conditions, the
// filter words as SQL pieces, and the per-space status/kind vocabularies.
// Split out of thread-reads.js for the length gate; there is nothing here a
// caller could meaningfully use on its own, and nothing here knows about
// stores, cursors or visibility verdicts.

const { PUBLIC_STATES, PRIVATE_STATES, KINDS } = require('./thread-rules');

const STATUSES_BY_SPACE = { public: PUBLIC_STATES, private: PRIVATE_STATES };
const KINDS_BY_SPACE = { public: KINDS, private: [''] };
const ALL_STATUSES = [...new Set([...PUBLIC_STATES, ...PRIVATE_STATES])];

const marks = (xs) => xs.map(() => '?').join(', ');
const andOf = (conds) => (conds.length ? conds.join(' AND ') : '1');

/** The filter words as SQL pieces, minus the keys already written into the chosen index branch. */
function filterConds(f, skip = []) {
  const c = [], p = [];
  for (const k of ['project', 'kind', 'parent']) if ((f[k] || (k === 'project' && f.unassigned)) && !skip.includes(k)) { c.push(`+${k} = ?`); p.push(f[k]); }
  if (f.owners.length) { c.push(`+owner IN (${marks(f.owners)})`); p.push(...f.owners); }
  if (f.statuses.length && !skip.includes('status')) { c.push(`+status IN (${marks(f.statuses)})`); p.push(...f.statuses); }
  if (f.mapped !== null && !skip.includes('mapped')) c.push(`+map_item IS ${f.mapped ? 'NOT ' : ''}NULL`);
  return { c, p };
}

function statusesIn(spaces, wanted) {
  const all = [...new Set(spaces.flatMap((sp) => STATUSES_BY_SPACE[sp] || []))];
  return wanted.length ? all.filter((x) => wanted.includes(x)) : all;
}
function kindsIn(spaces, want) {
  const all = [...new Set(spaces.flatMap((sp) => KINDS_BY_SPACE[sp] || []))];
  return want !== '' ? all.filter((x) => x === want) : all;
}

module.exports = { marks, andOf, filterConds, statusesIn, kindsIn, STATUSES_BY_SPACE, KINDS_BY_SPACE, ALL_STATUSES };
