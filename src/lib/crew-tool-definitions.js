const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const { windowBrainNames } = require('./runner-capabilities');
const { MAX_TEXT_LENGTH } = require('./main-window-message');

const objectSchema = (properties = {}, required = []) => ({
  type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
});
const string = (description) => ({ type: 'string', minLength: 1, description });
const integer = (description) => ({ type: 'integer', minimum: 0, description });
const boolean = (description) => ({ type: 'boolean', description });
const brain = objectSchema({
  runner: { type: 'string', enum: windowBrainNames(), description: 'Window runner.' },
  provider: string('Provider id; use "claude" for Claude.'),
  model: string('Model id.'),
  account: string('Optional Claude account id.'),
  effort: string('Optional effort level.'),
  permissions: { type: 'string', enum: ['ask', 'never'], description: 'Window command permission.' },
}, ['runner', 'provider', 'model']);

const deliveryFlowFields = {
  review: string('谁验收：main（主 agent 自己验）、user（用户本人在 App 里点通过 / 退回），或者一个工作区名。'),
  merge: string('谁合并进主干：main（主 agent 自己合），或者一个工作区名。'),
  after_merge: { type: 'string', enum: ['main', 'merger', 'none'], description: '合完谁收尾：main（主 agent）、merger（合并的那只）、none（不用）。' },
};

const deliveryFlow = objectSchema(deliveryFlowFields, ['review', 'merge', 'after_merge']);

const orderBrainFields = {
  brain: { ...brain, description: '只有主 agent 能给单挑脑子。先用 brain_list 看模型和计费；不带则沿用单上指定的，没有则用工作区默认脑子。409 order_brain_conflict 带原窗和两个脑子：要沿用原窗，就把回包里的 current 填进 brain 再派；这一版同一条线换不了脑子。current 为 null 时，先等现有排队请求开出副窗再读该窗的脑子。permissions never 只能用户在 App 里设。' },
  allow_metered: boolean('只有用户明确选择了该按量或未知计费脑子，才设 true。'),
};

const TOOL_DEFINITIONS = {
  order_list: ['List work orders one page at a time, answering { orders, nextCursor }. 没带 limit 按 50 一页读；回包里 nextCursor 不是 null 就带上它再调一次，直到它是 null 才是全部。', objectSchema({
    project: string('Project id.'), assignee: string('窗口 id 或工作区名。'), status: string('Order status.'), thread: string('Thread name.'),
    limit: integer('一页几条，最多 200，默认 50。'), cursor: string('上一页回包里的 nextCursor。'),
  })],
  order_show: ['Read one work order with its timeline, logs, and review revisions. 旧的交审、退回、通过默认收起（full 要全文）；since 只要新留言；留言、流转各只有最新 50 条，更早的带回包里的 logs_cursor / timeline_cursor 再读。', objectSchema({
    id: string('Order id.'),
    since: integer('留言号：只要号比它大的留言（agent_logs.id）。'),
    full: boolean('要旧交审、退回、通过的全文（默认只剩最新一条）。'),
    logs_cursor: string('留言的游标：回包里 logs_cursor，取更早的一页。'),
    timeline_cursor: string('流转的游标：回包里 timeline_cursor，取更早的一页。'),
  }, ['id'])],
  order_create: ['Create a work order. It starts immediately when assigned to this window, otherwise it is dispatched. 派给别的窗口、或带 thread 派进副窗的单必须写 desc（接手的窗口只看得到它），先读 skill mousecrew-workflow 的 合同.md；desc 空着不建。', objectSchema({
    title: string('Order title.'), project: string('Project id.'), ...orderBrainFields,
    assignee: string('窗口 id，或工作区名（写工作区名且没主窗时单要挂线）；默认是当前窗口。'), repo: string('Repository name.'),
    desc: string('Order description（合同正文）。派给别的窗口或带 thread 时必填，照 skill mousecrew-workflow 的 合同.md 写；自己马上做的单可以不写。'), thread: string('Main thread name.'), step: { type: 'integer', minimum: 1, description: 'Plan step.' },
    flow: { ...deliveryFlow, description: '这一张单临时换交付流程（只这一张、不存）；平时不带，照默认或这个项目那套。' },
  }, ['title'])],
  delivery_flow_set: ['只有主 agent 能用：存交付流程——单交上来以后谁验收、谁合并进主干、合完谁收尾。不带 project 和 id 存的是默认那套（没单独存的项目都跟它走）；带 project 只改这个项目；带 project 和 clear 让这个项目恢复跟默认；带 id 改那一张单已经抄好的三格。只管以后派的单。用户说以后谁验收、谁合、合完谁收尾时用它改，⛔ 写进 AGENTS.md 这类文件。', objectSchema({
    ...deliveryFlowFields,
    project: string('Project id；不带就是默认那套。'),
    clear: boolean('带 project 时让这个项目恢复跟默认。'),
    id: string('单号：只改这一张单的三格。'),
  })],
  order_dispatch: ['Dispatch an order, optionally assigning it first.', objectSchema({
    id: string('Order id.'), assignee: string('窗口 id，或工作区名（写工作区名且没主窗时单要挂线）。'), ...orderBrainFields,
  }, ['id'])],
  order_accept: ['Accept assigned work, a review, or returned work.', objectSchema({
    id: string('Order id.'),
  }, ['id'])],
  order_advance: ['Move draft, in-progress, or rejected work to the next state. 交审（in_progress → submitted）时抬头六格走参数，note 里只写正文：tier、types 必带，handled_to 单上有裁定必带；repos 在单认得出仓或带 commit 时必带，types 有修bug 必带 bug、有界面必带 samples，没有的反过来不许带。', objectSchema({
    id: string('Order id.'), note: { type: 'string', description: 'Transition note.' },
    commit: string('Commit hash.'), branch: string('Git branch.'),
    force_reason: string('为什么要放行交审门。'),
    handled_to: string('单上最新的裁定号（C-003，后面可以接「；退回 B2」）；单上没有裁定可以不带，带就要以「无」开头。'),
    tier: { type: 'string', enum: ['轻', '中', '重'], description: '交审必带：照合同头上那一档。' },
    repos: { type: 'array', minItems: 1, description: '每个动了的仓一项；单认得出仓或这次带 commit 时必带，其中一项的 head 要和 commit 对上。', items: objectSchema({
      name: string('仓名。'),
      base: string('起点提交号（7～40 位）；新仓没有 base 写「无」。'),
      head: string('交付的提交号（7～40 位）。'),
      tree: string('交付树路径，可不带。'),
    }, ['name', 'base', 'head']) },
    types: { type: 'array', minItems: 1, description: '交审必带：修bug / 界面 / 普通，前两个可以一起，普通单独。', items: { type: 'string', enum: ['修bug', '界面', '普通'] } },
    bug: string('「输入 → 第一个被违反的边界 → 输出」，两个「→」；types 有修bug 时必带，没有时不许带。'),
    samples: string('交给人看的那张图的路径；types 有界面时必带，没有时不许带。'),
  }, ['id'])],
  delivery_flow_show: ['读交付流程：单交上来以后谁验收、谁合并、合完谁收尾。回包里 effective 是 null 就是还没定；带 project 读这个项目那套，不带读默认那套。', objectSchema({
    project: string('Project id；不带就是默认那套。'),
  })],
  order_delivery: ['在验收人接审前替换候选提交。', objectSchema({
    id: string('工单号。'), commit: string('提交号。'), note: string('为什么替换候选。'),
    branch: string('Git 分支。'), force_reason: string('为什么要放行提交校验。'),
  }, ['id', 'commit', 'note'])],
  order_audit_pass: ['通过冻结的交付版本，只过审，不记合并。', objectSchema({
    id: string('工单号。'), rev: integer('冻结的交付版本。'), note: string('验收说明。'),
  }, ['id', 'rev'])],
  order_merged: ['合进主干后登记合并结果。默认待重启；不需要重启就直接收单。', objectSchema({
    id: string('工单号。'), rev: integer('过审的交付版本。'),
    no_restart: boolean('确认不需重启。'), note: string('合并说明。'),
  }, ['id', 'rev'])],
  order_audit_fail: ['验收不通过，或过审后合不进去：退回并说明原因。', objectSchema({
    id: string('Order id.'), rev: integer('Frozen review revision.'), reason: string('Rejection reason.'),
  }, ['id', 'rev', 'reason'])],
  order_unfreeze: ['Withdraw an order from review for changes.', objectSchema({
    id: string('Order id.'), reason: string('Why the frozen revision is being withdrawn.'),
  }, ['id', 'reason'])],
  order_pause: ['Pause an order on another order.', objectSchema({
    id: string('Order id.'), blocked_by: string('Blocking order id.'), reason: string('Why work is blocked.'),
  }, ['id', 'blocked_by', 'reason'])],
  order_resume: ['Resume a paused order.', objectSchema({ id: string('Order id.') }, ['id'])],
  order_restart_done: ['声明重启已经完成，并收起处于 pending_restart 的工单；只记录调用者的声明，不执行或验证重启。', objectSchema({
    ids: { type: 'array', minItems: 1, items: string('处于 pending_restart 的工单号。') },
  })],
  order_cancel: ['Cancel an order, or explicitly void one in review.', objectSchema({
    id: string('Order id.'), reason: string('Cancellation reason.'),
    void: boolean('Required intent when the order is in review.'),
  }, ['id', 'reason'])],
  order_comment: ['给工单留言，可选点名窗口叫它来看。', objectSchema({
    id: string('工单号。'), text: string('留言正文。'),
    to: { type: 'array', minItems: 1, items: string('收件人名字。') },
  }, ['id', 'text'])],
  thread_list: ['List a page of threads as a short roster: finished ones left out, next cut short. nextCursor 不是 null 就带上它再调一次。Use thread_show for one thread in full.', objectSchema({
    owner: string('Owner id.'), project: string('Project id.'), kind: { type: 'string', enum: ['main', 'branch'] }, parent: string('Parent main thread.'),
    space: { type: 'string', enum: ['public', 'private'], description: 'Thread space.' }, all: boolean('Include archived threads.'), done: boolean('Include finished threads.'),
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Page size, default 50.' },
    cursor: string('nextCursor from the preceding page.'), status: string('Comma-separated thread statuses.'),
  })],
  thread_show: ['Read one work thread. log is only the newest 50 lines; when the reply has a log_cursor, pass it back as log_cursor to read the page before it.', objectSchema({
    name: string('Thread name.'), discussion: boolean('Include the folded discussion log.'), log_cursor: string('Cursor from a previous reply: read the 50 log lines before that page.'),
  }, ['name'])],
  thread_new: ['Create a thread owned by this window.', objectSchema({
    name: string('Thread name.'), goal: { type: 'string', description: 'Goal.' },
    next: { type: 'string', description: 'Next action.' }, prev: string('Previous thread name.'),
    space: { type: 'string', enum: ['public', 'private'], description: 'Thread space.' },
    project: string('Project id. Optional: a public main thread without one starts in discussion, ungrouped on the board; it needs a project before thread_promote.'), kind: { type: 'string', enum: ['main', 'branch'] }, parent: string('Parent main thread.'), map_item: integer('Map item id.'), holder: string('Holder.'),
  }, ['name'])],
  thread_set: ['Set one thread field.', objectSchema({
    name: string('Thread name.'),
    field: { type: 'string', enum: ['owner', 'status', 'space', 'goal', 'next', 'blocked_by', 'needs_human', 'prev', 'project', 'map_item', 'holder'] },
    value: { type: 'string', description: 'New field value.' },
  }, ['name', 'field', 'value'])],
  thread_plan: ['Replace a thread plan while preserving ticks for unchanged text.', objectSchema({
    name: string('Thread name.'), text: string('One plan item per line.'),
  }, ['name', 'text'])],
  thread_uncheck: ['Mark one thread plan item open.', objectSchema({
    name: string('Thread name.'), n: { type: 'integer', minimum: 1, description: 'Plan item number.' },
  }, ['name', 'n'])],
  thread_log: ['Append progress and explicitly update, replace, or retain the plan.', objectSchema({
    name: string('Thread name.'), what: string('Progress note.'),
    check: { type: 'integer', minimum: 1, description: 'Plan item to mark done.' },
    evidence: { type: 'string', description: 'Evidence for a checked plan item.' },
    plan: { type: 'string', description: 'Replacement plan, one item per line.' },
    no_plan_change: boolean('Record progress without changing the plan.'),
  }, ['name', 'what'])],
  thread_promote: ['Promote a public discussion thread to building.', objectSchema({
    name: string('Thread name.'), design_doc: string('Design document path.'), project: string('Project id; required here when the thread has no project yet.'),
    map_item: integer('Map item id.'), plan_items: { type: 'array', minItems: 1, items: string('Plan item.') },
    next: { type: 'string', description: 'Next action after promotion.' },
  }, ['name'])],
  thread_demote: ['Return a public thread to discussion.', objectSchema({
    name: string('Thread name.'), why: string('Why the thread is returning to discussion.'),
  }, ['name', 'why'])],
  thread_start: ['Start the next action on a private thread.', objectSchema({
    name: string('Thread name.'),
  }, ['name'])],
  thread_tick: ['Mark the current private-thread action done.', objectSchema({
    name: string('Thread name.'), note: { type: 'string', description: 'Optional completion note.' },
  }, ['name'])],
  thread_done: ['Mark a private thread complete.', objectSchema({
    name: string('Thread name.'), note: { type: 'string', description: 'Optional completion note.' },
  }, ['name'])],
  thread_finish: ['Finish a thread with a durable snapshot.', objectSchema({
    name: string('Thread name.'), snapshot: string('Final snapshot.'),
  }, ['name', 'snapshot'])],
  thread_archive: ['Archive or restore a thread.', objectSchema({
    name: string('Thread name.'), why: { type: 'string', description: 'Archive reason.' },
    undo: boolean('Restore an archived thread.'),
  }, ['name'])],
  thread_watch: ['Set a one-time reminder for a thread. fire_at must include a timezone. It fires once; if the window is busy or the App is closed, it is delivered when the window is idle or the App reopens. A thread can have one active reminder.', objectSchema({
    name: string('Thread name.'), waiting_for: string('What this reminder is waiting for.'),
    fire_at: string('Reminder time with timezone.'),
  }, ['name', 'waiting_for', 'fire_at'])],
  thread_unwatch: ['Remove the active one-time reminder from a thread.', objectSchema({
    name: string('Thread name.'),
  }, ['name'])],
  thread_ask: ['Ask only for a human decision about direction, spending, or an irreversible choice. This pauses the linked order and notifies the main agent; do not contact the human separately. For engineering questions, use order_comment to ask the dispatcher.', objectSchema({
    name: string('Thread name.'), text: string('Question requiring a decision.'),
    order: string('Optional linked order id.'),
  }, ['name', 'text'])],
  thread_close: ['Close one decision request after discussion. This resumes its linked order; the asker may also close it when waiting is no longer needed, explaining why in decision.', objectSchema({
    id: string('Decision request id.'), decision: string('What was decided, or why waiting is no longer needed.'),
  }, ['id', 'decision'])],
  map_show: ['Read one map layer: 先看根，再带 parent=<id> 往下看一层。', objectSchema({
    project: string('Project id.'), parent: { type: 'string', description: 'Parent item id; omitted or empty reads the root layer.' },
    item: integer('Read one item.'),
  }, ['project'])],
  map_add: ['Add a map item.', objectSchema({ project: string('Project id.'), text: string('Item text.'), parent_id: integer('Parent item id.') }, ['project', 'text'])],
  map_edit: ['Edit a map item.', objectSchema({ id: integer('Item id.'), text: string('Item text.') }, ['id', 'text'])],
  map_delete: ['Delete a map item.', objectSchema({ id: integer('Item id.') }, ['id'])],
  meeting_request: ['Request a human-approved meeting.', objectSchema({
    topic: string('Meeting topic.'), members: { type: 'array', minItems: 1, items: string('Window id.') },
    reason: { type: 'string', description: 'Why the meeting is needed.' },
  }, ['topic', 'members'])],
  meeting_end: ['End and archive a meeting.', objectSchema({
    id: string('Meeting id.'), conclusion: string('Meeting conclusion.'),
  }, ['id', 'conclusion'])],
  status: ['Read what every window is doing: name, workspace, side branch, state, current step, queue, pending approvals, failure. Collected side windows are left out.', objectSchema()],
  brain_list: ['List providers and models available on this computer, with login and billing state. Ask the user before choosing a metered or unknown-billing provider.', objectSchema()],
  workspace_voice_set: ['把念字服务商账号里的一个声音设成自己的声音，只改本窗口所在工作区；主窗、副窗都能用。每家服务商各记一个，念字用哪家就用那家记的。设好后下一通电话使用，当前电话不换声音。voice_id 给空字符串恢复那家的默认声音。', objectSchema({
    voice_id: { type: 'string', maxLength: 200, description: '那家服务商的声音 id；空字符串清掉这家的设置。' },
    provider: { type: 'string', maxLength: 200, description: '记在哪家服务商名下；不给就记在现在念字用的那家。' },
  }, ['voice_id'])],
  workspace_brain_set: ['Remember or clear one workspace brain for future windows. Set allow_metered only after the user explicitly chose that metered API. permissions "never" cannot be set here; ask the user to set it in the App.', objectSchema({
    workspace: string('Workspace id or name.'), brain,
    clear: boolean('Clear the remembered brain.'),
    allow_metered: boolean('The user explicitly chose this metered or unknown-billing provider.'),
  }, ['workspace'])],
  side_window_open: ['Open a side window for a thread, in your own workspace or another one. Dispatching work normally opens a side window; use main_window_open only when the user wants a main window. Set allow_metered only after the user explicitly chose that metered API.', objectSchema({
    workspace: string('Workspace id or name.'), thread: string('Main thread name.'),
    project: string('Project id for a new thread. Optional: without one the new thread starts in discussion, ungrouped on the board; it needs a project before thread_promote.'), brain,
    allow_metered: boolean('The user explicitly chose this metered or unknown-billing provider.'),
  }, ['workspace', 'thread'])],
  main_window_open: ['Open a main window only when the user wants one, or asks you to prepare one. Normal dispatched work opens a side window. Set allow_metered only after the user explicitly chose that metered API.', objectSchema({
    workspace: string('Workspace id or name.'), displayName: string('Optional window name.'), brain,
    allow_metered: boolean('The user explicitly chose this metered or unknown-billing provider.'),
  }, ['workspace'])],
  main_window_message: ['副窗有要自己这只鼠的主窗知道或裁的事，用它递话；主窗这一轮的回复自动回到本副窗，两份递话不过群、不推她的手机，收到的那扇窗口会像群消息那样显示这一轮，她看得到；收起副窗的接回开场照旧显示。她要拍板的照旧 thread_ask，单上的事照旧 order_comment；后台重启丢失的回话不补。', objectSchema({
    text: { ...string('递给本鼠主窗的话，不指定收件人。'), maxLength: MAX_TEXT_LENGTH, pattern: '\\S' },
  }, ['text'])],
  report_done: ['Mark one shell-reported problem handled and tell the user how it was handled. Use the report id included in the shell message; set need_user when the user must act.', objectSchema({
    id: string('Report id.'),
    resolution: { type: 'string', minLength: 1, maxLength: 200, description: 'How it was handled, in one sentence.' },
    need_user: boolean('The main agent could not finish it and needs the user to act.'),
  }, ['id', 'resolution'])],
  project_list: ['List active projects: id, name, prefix, folder, and this machine\'s repos. Archived projects are not listed.', objectSchema()],
  project_create: ['Create a project and its same-name discussing thread, then return the next workflow step.', objectSchema({
    name: { type: 'string', description: 'Project name.' },
    prefix: { type: 'string', description: 'Optional 2-5 uppercase letters; derived from the name when omitted.' },
    folder: { type: 'string', description: 'Optional project folder name; defaults to the name.' },
    description: { type: 'string', description: 'Optional project description.' },
    repo: { type: 'string', description: 'Optional path of one git repository to attach. Pass an absolute path; relative paths resolve from the backend working directory, and ~ is not expanded.' },
  }, ['name'])],
  project_add_repo: ['Attach one git repository on this machine to an existing project. Pass an absolute repository path; relative paths resolve from the backend working directory. When creating a project with its repository, use project_create with repo instead. This tool cannot detach a repository.', objectSchema({
    project: string('Project id.'),
    repo: string('Absolute path of the git repository to attach.'),
  }, ['project', 'repo'])],
};

function createCrewToolDefinitions(toolNames) {
  const schemaValidator = new AjvJsonSchemaValidator();
  const tools = toolNames.map((name) => {
    const definition = TOOL_DEFINITIONS[name];
    if (!definition) throw new Error(`no tool definition for ${name}`);
    return { name, description: definition[0], inputSchema: definition[1] };
  });
  const validators = new Map(tools.map((tool) => (
    [tool.name, schemaValidator.getValidator(tool.inputSchema)]
  )));
  return { TOOLS: tools, TOOL_VALIDATORS: validators };
}

TOOL_DEFINITIONS.roster_list = [
  'Read the App group roster: one entry per window that is not a collected side window (id, name, kind, thread, mouse). Pick recipients for group_reply_to from this list — choose by id or exact name, never type a name blind.',
  objectSchema({}),
];
TOOL_DEFINITIONS.group_reply_to = [
  "Pick which windows this turn's group reply is delivered to, by roster id or exact name (call roster_list first). Only works on a turn the App group woke; the reply then goes only to your picks and @s in the text are display for humans. Skip it and the reply falls back to waking whoever it @mentions.",
  objectSchema({
    to: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 },
      description: 'Roster ids or exact display names to deliver this reply to. Replaces the earlier pick this turn.' },
  }, ['to']),
];

module.exports = { createCrewToolDefinitions };
