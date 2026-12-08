const ProjectDocuments = require('./project-documents');

const VALUE_MAPS = {
  status: [
    ['idea', '新想法'],
    ['todo', '待办'],
    ['doing', '进行中'],
    ['done', '完成'],
    ['discussing', '讨论中'],
    ['building', '施工中'],
  ],
  kind: [
    ['main', '主线'],
    ['branch', '分支'],
  ],
  space: [
    ['public', '公共'],
    ['private', '私有'],
  ],
};
function mapValue(field, value, direction) {
  const pair = VALUE_MAPS[field]?.find((entry) => entry[direction === 'home' ? 0 : 1] === value);
  return pair ? pair[direction === 'home' ? 1 : 0] : value;
}

function planItem(item) {
  return {
    ...item,
    order_id: typeof item.order === 'string' ? item.order : '',
  };
}

function toLocalThread(row, humanField) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const local = {
    ...row,
    name: row.thread,
    status: mapValue('status', row.status, 'local'),
    kind: mapValue('kind', row.kind, 'local'),
    space: mapValue('space', row.space, 'local'),
    settled: row.settled ?? '',
    design_doc: row.design_doc ?? '',
    ...(row.discussion_log_count !== undefined ? { discussion_log_count: row.discussion_log_count } : {}),
    ...(Array.isArray(row.discussion_log) ? { discussion_log: row.discussion_log } : {}),
    blocked_by: row.blocked ?? '',
    needs_human: humanField ? row[humanField] ?? '' : '',
    created_at: null,
    updated_at: row.updated || null,
    archived: row.archived_at != null,
    ...(Array.isArray(row.plan) ? { plan: row.plan.map(planItem) } : {}),
    ...(Array.isArray(row.branches) ? {
      branches: row.branches.map((branch) => ({
        ...branch,
        name: branch.thread,
        status: mapValue('status', branch.status, 'local'),
      })),
    } : {}),
  };
  if (local.space === undefined || local.space === null) local.space = 'public';
  delete local.thread;
  delete local.blocked;
  if (humanField) delete local[humanField];
  delete local.updated;
  for (const branch of local.branches || []) delete branch.thread;
  return local;
}

function toHomeThreadCreate(body, owner) {
  return {
    thread: body.name,
    owner,
    goal: body.goal || '',
    next: body.next || '',
    prev: body.prev || '',
    space: mapValue('space', body.space || 'public', 'home'),
    project: body.project || '',
    kind: mapValue('kind', body.kind || '', 'home'),
    parent: body.parent || '',
    map_item: body.map_item ?? '',
    holder: body.holder || '',
  };
}

function toHomeThreadPatch(body, owner, humanField) {
  const fields = { blocked_by: 'blocked', ...(humanField ? { needs_human: humanField } : {}) };
  const field = fields[body.field] || body.field;
  let value = body.value;
  if (body.field === 'status') value = mapValue('status', value, 'home');
  if (body.field === 'space') value = mapValue('space', value, 'home');
  if (body.field === 'owner') value = owner;
  return { [field]: value };
}

function toHomeThreadLog(body, owner) {
  const out = { who: owner, what: body.what };
  if (body.evidence != null) out.evidence = body.evidence;
  if (body.check != null) out.check = body.check;
  else if (body.plan != null) {
    out.plan_items = (Array.isArray(body.plan) ? body.plan : String(body.plan).split('\n'))
      .map((item) => String(item).trim()).filter(Boolean);
  } else if (body.no_plan_change != null) out.no_plan_change = body.no_plan_change;
  return out;
}

// 服务器的项目行（id/name/description/color/icon/sort_order/...）→ 本地口子的形状。
// 只留界面和鼠认的四个：服务器多回的颜色、图标、排序这类不透出去；服务器没有归档，
// 所以 archived 恒 false（她那版「能不能建」就看这份列表读得回来）。
function toLocalProject(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  return { id: row.id, name: row.name, prefix: row.prefix ?? '', archived: false };
}

// 她那版建一个项目：本机那道门 + 服务器那一份，只有这一处实现，两个路由都调它。
// 顺序：清洗名字 → 过门（软链/别名/越界都在门里）→ 服务器建。
// 服务器明确拒了、或者请求根本没发出去 ⇒ 这次建出来的空文件夹收掉，原来就有的不动；
// 服务器那头成没成说不清（超时、回话读不懂、5xx）⇒ 文件夹留着（可能已经建成了），
// 回一句「没回明白」，⛔ 回成「建失败」（她再点一次会撞同名）。
const PROJECT_UNSURE = '服务器没回明白，刷新看板看看项目在不在';
// 服务器回 4xx 才是明确拒；5xx 可能是建好了才出的错，算说不清。
// timeout 不在这一行：它分两种，连上了等不到回话才是说不清，连都没连上就是没发出去。
const UNCLEAR_CODES = new Set(['disconnected', 'receive_failed', 'invalid_json', 'response_too_large', 'incomplete_response']);
// HomeConnection 在 network / timeout 上带的 connected（只有这里读）：连上过 ⇒ 请求可能已经落到那头。
const CONNECTED_CODES = new Set(['network', 'timeout']);

// 家里「收没收下这一笔」说不清的判法只有这一份：建项目（重试会撞同名）和
// forward 的写那一支（鼠会当成没写进去再写一遍）都照它分。
function homeWriteUnclear(error) {
  return error?.unclear === true
    || UNCLEAR_CODES.has(error?.code)
    || (CONNECTED_CODES.has(error?.code) && error.connected === true)
    || /^http_5/.test(error?.code || '');
}
const PROJECT_OFFLINE = '家里连不上，项目建不了';
const HOME_KEY_REJECTED = '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。';

// 同名建项目在本机排队：两发同时在途时，「这发被拒、收掉自己刚建的空文件夹」
// 会收掉另一发刚建成的那一份（回话带着 folder，文件夹却没了，之后再建还撞同名）。
// 只排 createHomeProject 这一步，建好的项目不进队。
const creating = new Map();

function queuedCreate(clean, run) {
  const previous = creating.get(clean) || Promise.resolve();
  const current = previous.then(run, run);
  const settled = current.then(() => {}, () => {});
  creating.set(clean, settled);
  settled.then(() => { if (creating.get(clean) === settled) creating.delete(clean); });
  return current;
}

async function createHomeProject({ documents, homeBridge, name, prefix }) {
  const clean = ProjectDocuments.cleanProjectName(name);
  return queuedCreate(clean, () => createOneHomeProject({ documents, homeBridge, clean, prefix }));
}

async function createOneHomeProject({ documents, homeBridge, clean, prefix }) {
  const folder = documents.ensureProjectFolder(clean);
  try {
    const row = await homeBridge.requestData('post', '/api/projects', {
      name: clean,
      ...(prefix === undefined || prefix === null || prefix === '' ? {} : { prefix }),
    });
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id) {
      const error = new Error(PROJECT_UNSURE);
      error.unclear = true;
      throw error;
    }
    return { ...toLocalProject(row), folder: folder.name };
  } catch (error) {
    const unclear = homeWriteUnclear(error);
    if (!unclear && folder.created) {
      // 收文件夹自己抛错（里面已经被人写进东西 ⇒ ENOTEMPTY）不能顶掉原来那个错：
      // 照 project-registry 的写法挂在 cleanupError 上，原话照旧往上抛，文件夹留着。
      try { documents.removeEmptyProjectFolder(folder.name); } catch (cleanupError) { error.cleanupError = cleanupError; }
    }
    if (unclear) {
      error.unclear = true;
      error.statusCode = 502;
      error.message = PROJECT_UNSURE;
    } else if (!(error.statusCode >= 400 && error.statusCode < 500)) {
      // 请求没出去、家里关着（既不是明确拒，也不是说不清）：文件夹已经收了，回一句人话。
      error.statusCode = 502;
      error.offline = true;
      error.message = PROJECT_OFFLINE;
    }
    throw error;
  }
}

function toLocalMap(payload) {
  const convert = (item) => ({
    ...item,
    ...(Array.isArray(item.threads) ? { threads: item.threads.map((thread) => {
      const local = {
        ...thread,
        name: thread.thread,
        status: mapValue('status', thread.status, 'local'),
        ...(thread.kind !== undefined ? { kind: mapValue('kind', thread.kind, 'local') } : {}),
        ...(thread.blocked !== undefined ? { blocked_by: thread.blocked } : {}),
      };
      delete local.thread;
      delete local.blocked;
      return local;
    }) } : {}),
    ...(Array.isArray(item.children) ? { children: item.children.map(convert) } : {}),
  });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  return {
    ...convert(payload),
    ...(Array.isArray(payload.items) ? { items: payload.items.map(convert) } : {}),
    ...(payload.item ? { item: convert(payload.item) } : {}),
  };
}

function toLocalWrite(payload, convert = toLocalThread) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  return Object.hasOwn(payload, 'data') ? { ...payload, data: convert(payload.data) } : payload;
}

function toLocalOrderDetail(order) {
  if (!order || typeof order !== 'object' || Array.isArray(order)) return order;
  let timeline = order.timeline;
  if (typeof timeline === 'string') timeline = JSON.parse(timeline || '[]');
  return { ...order, timeline: Array.isArray(timeline) ? timeline : [] };
}

function toLocalError(payload) {
  const upstream = payload && typeof payload === 'object' ? payload : {};
  if (upstream.error && typeof upstream.error === 'object' && !Array.isArray(upstream.error)) {
    return {
      error: upstream.error.code || 'bad_request',
      detail: upstream.error.message || upstream.detail,
      ...(Array.isArray(upstream.error.fields) ? { fields: upstream.error.fields } : {}),
    };
  }
  return {
    error: typeof upstream.error === 'string' ? upstream.error : 'bad_request',
    ...(upstream.detail !== undefined ? { detail: upstream.detail } : {}),
  };
}

function homeKeyRejected(error) {
  if (error?.code !== 'unauthorized') return null;
  return { status: 403, body: { error: HOME_KEY_REJECTED, code: 'home_key_rejected' } };
}

// 自用版「能回给谁」：服务器的 id 照原样（工作区身份 id），name 换成本机鼠名。
// 对不上的（服务器上的鼠、已删的工作区）留服务器给的名字，⛔ 编一个。
function toLocalRecipients(payload, roster) {
  const list = Array.isArray(payload?.recipients) ? payload.recipients : [];
  const windows = Array.isArray(roster) ? roster : [];
  return {
    recipients: list.map((r) => {
      const matches = windows.filter((w) => w?.workspaceIdentity?.id === r?.id);
      const own = matches.find((w) => !w.side) || matches[0];
      return { id: r?.id, name: own ? (own.mouseName || own.displayName || own.id) : r?.name };
    }),
  };
}

module.exports = {
  PROJECT_UNSURE,
  VALUE_MAPS,
  createHomeProject,
  homeKeyRejected,
  homeWriteUnclear,
  mapValue,
  toHomeThreadCreate,
  toHomeThreadLog,
  toHomeThreadPatch,
  toLocalError,
  toLocalMap,
  toLocalOrderDetail,
  toLocalProject,
  toLocalRecipients,
  toLocalThread,
  toLocalWrite,
};
