// thread-rules.js — the thread vocabulary and the gates, as functions, so a
// route cannot forget one.
//
// A thread is a piece of work that can be put down and picked back up. Orders go through
// the board; threads are for everything that does not — the idea from last night, the
// half-finished thing, the one you meant to get back to. Those are the ones that get lost,
// because nothing was ever opened for them.
//
// Two kinds of thread, one vocabulary (interface table 2.1):
//
//   public   — shared. States: discussing → building → done. kind: main or branch.
//   private  — one mouse's own. States: idea → doing → done. kind stays empty.
//
// Every rule below was paid for. They are stated here as small pure functions rather than
// as `if` blocks inside handlers, because a rule that lives in one handler is a rule until
// somebody writes a second handler.
//
// ⚠️ These are enforced at the route layer, and that is not the same strength as the
// constraints in db.js. Know which is which before relying on one:
//
//   In the schema, nobody can get past   append-only log (triggers), the (space, status,
//                                        kind) table CHECK, name length, non-empty owner,
//                                        plan item text
//   Here only, store code can bypass     prev has no cycle, an archived thread is closed

const PUBLIC_STATES = ['discussing', 'building', 'done'];
const PRIVATE_STATES = ['idea', 'doing', 'done'];
const STATES = [...PUBLIC_STATES, ...PRIVATE_STATES.filter((s) => !PUBLIC_STATES.includes(s))];
const SPACES = ['public', 'private'];
const KINDS = ['main', 'branch'];

// The (space → space) status and kind translation for PATCH field='space'.
// One map, both directions — flipSpace uses it so the two directions can never
// disagree about a cell.
const SPACE_FLIP = {
  to_private: { status: { discussing: 'idea', building: 'doing', done: 'done' }, kind: '' },
  to_public: { status: { idea: 'discussing', doing: 'building', done: 'done' }, kind: 'main' },
};

// A name is an identifier a person says out loud, and it travels in a URL and in every
// line of `thread list`. The database enforces the same bound, generated from this
// constant — see db.js.
const NAME_MAX = 120;

// Gate 1. What `set` may write.
//
// `plan` is not here, and neither is `snapshot`. Both have their own endpoints for a
// reason: plan is a list with positions that get ticked, and letting it through a generic
// field-setter means "replace the plan" and "record progress on the plan" become the same
// call. Snapshot is not here because a snapshot written by anything other than /finish is
// a snapshot written before the work was actually finished.
const SETTABLE = ['owner', 'status', 'space', 'goal', 'next', 'blocked_by', 'needs_human', 'prev', 'project', 'map_item', 'holder'];

// Gate 2. A log line must declare which of three things it is.
//
// Not because the server needs to know, but because the writer does. "I ticked item 3",
// "the plan changed", and "progress, plan unchanged" are three different events, and an
// agent that does not have to choose between them will write "continuing work on this"
// forever. The choice is the point; the field is just where the choice is recorded.
const LOG_INTENTS = ['check', 'plan', 'no_plan_change'];

// Hint words, one copy — action routes and crew workflows answer with them,
// and the "your own thread" reader picks from them. The text names the tool
// the mouse will have once the tools order lands.
const HINTS = {
  project_created: '项目和同名讨论线都好了。先在这条线上和人聊清给谁用、解决什么、这一版不做什么；聊定了用 map_add 列功能地图给人看，等人点头；再用 thread_promote 升格开工。没有地图也能先聊。',
  order_started: '单在你手上。做完用 order_advance 交审：正文几行，证据和日志放进 ~/order-archive/<单号>/，单上不贴。',
  order_dispatched: '已经派出去，系统会叫醒接单的窗口，不用再去群里 @ 它。要补话用 order_comment 留在单上；它交审时系统会叫审核的人。',
  project_thread_failed: '项目好了，但同名讨论线没开成：{reason}。用 thread_new 带 project 自己开一条，别再调 project_create（再调会撞项目名）。',
  create_public: '这条线在讨论中。定下方案、写好计划后用 thread_promote 升格；每次聊完改「定到哪了」（thread_set next）。',
  // 同一个行为在家里服务器和本机库各说一遍，两边的字必须一样。
  create_public_no_project: '这条线在讨论中，还没挂项目（讨论中可以不挂）。定下方案、写好计划后用 thread_promote 升格，升格前要挂项目（thread_set project <项目 id>，或者升格时带 project）；每次聊完改「定到哪了」（thread_set next）。',
  create_private: '这一步要等什么吗（几点、外面的什么事）？要等就现在给它加个提醒，不然过后就忘了：到点叫你用 thread_watch；外面的事自己写个脚本放自己家，怎么写、什么时候跑你定。不用等就不加。',
  public_needs_project: '这条线已经翻成公共线，但还没挂项目；用 thread_set 的 project 挂上，地图可以没有。',
  own_private_idea: '要开始做下一步了吗？开始了说一声（thread_start）；做完回来打勾（thread_tick）。',
  own_private_doing: '做完回来打勾（thread_tick）。',
  tick_private: '还有下一步吗？有就写（thread_set next）；没有就标完成（thread_done）。',
  close_private: '标完成了，这条线的盯梢会自己停。',
  log_discussing: '结论变了就改「定到哪了」：接手的鼠先读那一格。',
  promote: '升格了。有单的项开单时挂上（--thread <线> --step N）；没单的项做完用 thread_log 带 check 和 evidence 勾。',
  demote: '退回讨论中了，施工期的日志留着。定下新方案再升格。',
  check_last_main: '这条线计划都做完了。结题（thread_finish，要快照）还是加下一项（thread_log 带 plan）？',
  check_last_branch: '这条分支计划都做完了。分支不单独结题，主线结题时一起结；后面还有活就加一项。',
};

function fail(error, detail) {
  return detail ? { ok: false, error, detail } : { ok: false, error };
}

const OK = { ok: true };

/** Gate 1: is this a field `set` is allowed to touch, with a value it accepts? */
function checkSet(field, value) {
  if (!SETTABLE.includes(field)) {
    // Naming the two excluded fields explicitly is worth the words: the caller who tried
    // is almost always reaching for one of them, and "use POST /plan" is the answer.
    if (field === 'plan') return fail('plan_not_settable', 'the plan has its own endpoint: POST /api/threads/:name/plan');
    if (field === 'snapshot') return fail('snapshot_not_settable', 'a snapshot is only written by POST /api/threads/:name/finish');
    return fail('field_not_settable', `settable fields: ${SETTABLE.join(', ')}`);
  }
  if (typeof value !== 'string') return fail('value_must_be_string');
  if (field === 'status') {
    // Status has its own doors now: promote/demote for public, start/tick/close
    // for private, and finish for done. Every value — valid word or not — gets
    // the same answer, matching the server. The one exception (public
    // done → building reopen) is handled at the route, which can see the
    // thread's current row.
    return fail('status_has_own_door', '状态走自己的门：公共线 promote / demote，私有线 start / tick / close，完成走 finish（要快照）');
  }
  if (field === 'space' && !SPACES.includes(value)) {
    return fail('bad_space', `space is one of: ${SPACES.join(', ')}`);
  }
  if (field === 'owner' && !value.trim()) return fail('owner_required');
  return OK;
}

/**
 * Gate 2: exactly one intent per log line.
 *
 * Both directions are refused on purpose. Sending none means the writer never made the
 * choice; sending two means they made it twice and one of them is wrong.
 */
function checkLogIntent(body) {
  const given = LOG_INTENTS.filter((k) => body[k] !== undefined && body[k] !== null);
  if (given.length === 0) return fail('log_intent_required', `exactly one of: ${LOG_INTENTS.join(', ')}`);
  if (given.length > 1) return fail('log_intent_ambiguous', `got ${given.join(' + ')} — send exactly one`);
  const intent = given[0];
  if (intent === 'check') {
    const n = Number(body.check);
    // 1-based: the plan is read by people, and people count plans from one.
    if (!Number.isInteger(n) || n < 1) return fail('check_must_be_positive_int', 'plan items are numbered from 1');
  }
  if (intent === 'plan' && !String(body.plan || '').trim()) return fail('plan_text_required');
  return OK;
}

/** A name has to survive a URL and a list column. */
function checkName(name) {
  const s = String(name == null ? '' : name);
  if (!s.trim()) return fail('name_required');
  if (s.length > NAME_MAX) return fail('name_too_long', `at most ${NAME_MAX} characters`);
  // Newlines would break every line-per-thread listing there is; control characters
  // would do it invisibly, which is worse.
  if (/[\u0000-\u001f\u007f]/.test(s)) return fail('name_has_control_characters');
  return OK;
}

/**
 * `prev` is a one-way index: a new thread points at the one it grew out of. Following it
 * has to terminate, so a cycle is not a strange edge case — it is a hang in whatever walks
 * the chain. Self-reference is only the shortest cycle; A→B→A is the same bug.
 */
function checkPrevChain(name, prev, lookup) {
  if (!prev) return OK;
  if (prev === name) return fail('prev_self_reference');
  const seen = new Set([name]);
  let at = prev;
  while (at) {
    if (seen.has(at)) return fail('prev_cycle', `${[...seen].join(' → ')} → ${at}`);
    seen.add(at);
    const row = lookup(at);
    if (!row) return fail('prev_not_found');
    at = row.prev;
  }
  return OK;
}

/**
 * An archived thread is closed, not hidden. Writing to one is almost always a mistake made
 * from a stale list — and because archived threads are out of the default listing, the
 * write lands somewhere nobody is looking. Refusing it says so at the moment it happens.
 */
function checkWritable(thread) {
  if (thread.archived_at) return fail('thread_archived', 'un-archive it first: POST /api/threads/:name/archive {"undo":true}');
  return OK;
}

/** Gate 4: a snapshot is what makes done mean something. */
function checkFinish(snapshot) {
  if (typeof snapshot !== 'string' || !snapshot.trim()) {
    return fail('snapshot_required', 'a finished thread needs one: where it landed, what was decided and why, what is still broken');
  }
  return OK;
}

/**
 * Gate 5: archiving without a snapshot needs a stated reason.
 *
 * Not blocked outright — a thread can be legitimately abandoned, duplicated, or folded
 * into another one, and refusing those would only teach people to write a fake snapshot to
 * get past the door. Asking for one sentence is enough to stop the reflexive tidy-up.
 */
function checkArchive(thread, why) {
  if (thread.snapshot && thread.snapshot.trim()) return OK;
  if (typeof why === 'string' && why.trim()) return OK;
  return fail('why_required', 'no snapshot on this thread — say why it is being archived (abandoned / duplicate / folded into X)');
}

/**
 * Renumber a plan to 1..n, keeping the ticks that survive.
 *
 * Positions are identity here: a plan is rewritten wholesale, and item 3 after the rewrite
 * is not necessarily item 3 before it. Ticks are carried by text rather than by position,
 * so re-ordering a plan does not silently un-tick or falsely tick anything.
 */
function mergePlan(oldItems, newTexts) {
  const doneByText = new Map();
  for (const item of oldItems) if (item.done) doneByText.set(item.text, true);
  return newTexts
    .map((t) => String(t == null ? '' : t).trim())
    .filter(Boolean)
    .map((text, i) => ({ idx: i + 1, text, done: doneByText.has(text) ? 1 : 0 }));
}

module.exports = {
  PUBLIC_STATES, PRIVATE_STATES, STATES, SPACES, KINDS, SPACE_FLIP,
  SETTABLE, LOG_INTENTS, NAME_MAX, HINTS,
  checkSet, checkLogIntent, checkFinish, checkArchive, checkName, checkPrevChain, checkWritable, mergePlan,
};
