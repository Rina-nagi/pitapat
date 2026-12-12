const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const PAIR_NAME = { env: /^[A-Za-z_][A-Za-z0-9_]*$/, headers: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/ };
const PAIR_NAME_ERROR = { env: '名字只能用字母、数字和 _，不能以数字开头。', headers: '名字里有不能用的字符。' };
export const PAIR_LEGEND = { env: '环境变量', headers: '请求头' };
export const pairKind = type => type === 'url' ? 'headers' : 'env';

const nameKey = value => value.toLowerCase().replaceAll('_', '-');
const argList = text => text.split('\n').filter(line => line.trim());
let sequence = 0;
const pairRow = (name = '', saved = false) => ({ id: ++sequence, name, value: '', shown: false, saved, original: saved ? name : null });

export function emptyDraft(workspaceId) {
  return { name: '', type: 'command', command: '', args: '', url: '', env: [], headers: [], workspaceIds: workspaceId ? [workspaceId] : [], touched: {} };
}

export function draftFrom(entry) {
  const rows = list => (list || []).map(item => ({ ...pairRow(item.name, true), filled: item.filled }));
  return { name: entry.name, type: entry.type, command: entry.command || '', args: (entry.args || []).join('\n'), url: entry.url || '', env: rows(entry.env), headers: rows(entry.headers), workspaceIds: [...entry.workspaceIds], touched: {} };
}

export const addPair = (draft, kind) => ({ ...draft, [kind]: [...draft[kind], pairRow()] });

function nameError(name, entries, id) {
  if (!name) return '请填写名字。';
  if (!NAME_PATTERN.test(name)) return '只能用字母、数字、_ 和 -。';
  if (name.length > 32) return '最多 32 个字。';
  if (nameKey(name).startsWith('mousecrew')) return 'mousecrew 开头的名字不能用。';
  if (nameKey(name) === 'kimi-cu') return 'kimi-cu 不能用。';
  const same = entries.find(entry => entry.id !== id && nameKey(entry.name) === nameKey(name));
  return same ? `已经有「${same.name}」了，换个名字。` : null;
}

function urlError(value) {
  if (!value.trim()) return '请填写网址。';
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return '请填写完整的网址。'; }
  if (parsed.username || parsed.password) return '网址里不能带用户名和密码，放进请求头。';
  if (parsed.protocol === 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
  return parsed.protocol === 'http:' && loopback ? null : '要用 https://；http:// 只能连本机。';
}

function pairErrors(rows, kind) {
  return rows.map((row, index) => {
    if (!row.name) return row.value ? '请填写名字。' : null;
    if (!PAIR_NAME[kind].test(row.name)) return PAIR_NAME_ERROR[kind];
    return rows.findIndex(other => other.name === row.name) < index ? '这个名字重复了。' : null;
  });
}

export function checkDraft(draft, entries, id) {
  const kind = pairKind(draft.type);
  const errors = {
    name: nameError(draft.name, entries, id),
    command: draft.type === 'command' && !draft.command.trim() ? '请填写启动命令。' : null,
    url: draft.type === 'url' ? urlError(draft.url) : null,
    pairs: pairErrors(draft[kind], kind),
  };
  return { errors, valid: !errors.name && !errors.command && !errors.url && errors.pairs.every(error => !error) };
}

const sameList = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);

function pairChanges(rows, saved) {
  const values = {}, remove = saved.filter(item => !rows.some(row => row.original === item.name)).map(item => item.name);
  for (const row of rows) {
    if (row.original !== null && row.original !== row.name) remove.push(row.original);
    if (row.original !== row.name || row.value) values[row.name] = row.value;
  }
  return { values, remove };
}

export function createBody(draft) {
  const kind = pairKind(draft.type);
  const pairs = Object.fromEntries(draft[kind].map(row => [row.name, row.value]));
  const way = draft.type === 'command' ? { command: draft.command.trim(), args: argList(draft.args), env: pairs } : { url: draft.url.trim(), headers: pairs };
  return { name: draft.name, type: draft.type, ...way, workspaceIds: draft.workspaceIds };
}

export function changeBody(draft, entry) {
  const body = {}, kind = pairKind(draft.type), typeChanged = draft.type !== entry.type;
  if (draft.name !== entry.name) body.name = draft.name;
  if (typeChanged) body.type = draft.type;
  if (draft.type === 'command') {
    if (typeChanged || draft.command.trim() !== entry.command) body.command = draft.command.trim();
    if (typeChanged || !sameList(argList(draft.args), entry.args)) body.args = argList(draft.args);
  } else if (typeChanged || draft.url.trim() !== entry.url) body.url = draft.url.trim();
  const { values, remove } = pairChanges(draft[kind], typeChanged ? [] : entry[kind] || []);
  if (Object.keys(values).length) body[kind] = values;
  if (remove.length) body[kind === 'env' ? 'removeEnv' : 'removeHeaders'] = remove;
  if (!sameList([...draft.workspaceIds].sort(), [...entry.workspaceIds].sort())) body.workspaceIds = draft.workspaceIds;
  return body;
}

const REJECTED = {
  name: '这个名字不能用，换一个。',
  command: '请填写启动命令。',
  args: '参数里有不能用的字符。',
  url: '要用 https://；http:// 只能连本机。',
  env: '环境变量有填错的，检查一下。',
  headers: '请求头有填错的，检查一下。',
  workspaceIds: '有工作区已经不在了，重新勾一下。',
  workspaceId: '这个工作区已经不在了。',
};

export function saveFailure(error) {
  if (error?.status === 400 && REJECTED[error.field]) return { field: error.field, text: REJECTED[error.field] };
  if (error?.status === 404) return { text: '这一项已经不在了，请关掉后重新打开。' };
  if (error?.status === 409) return { text: 'MCP 清单文件读不了，没有保存。' };
  return { text: typeof error?.status === 'number' ? '没有保存成功，请重试。' : '连不上后台，没有保存。请检查连接后重试。' };
}

export const writeFailure = error => error?.status === 404 ? '这一项已经不在了。' : saveFailure(error).text;
