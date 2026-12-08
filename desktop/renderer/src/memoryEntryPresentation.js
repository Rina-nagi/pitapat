export const memoryKeyGroups = [
  { field: 'triggers', title: '触发词', hint: '说到这些词，就会直接叫出这条记忆。' },
  { field: 'aliases', title: '别名', hint: '命中时加分；六个字以上完全一致，也会直接叫出。' },
  { field: 'antiTriggers', title: '反触发', hint: '只靠意思相近进入候选时，碰到这些词就会被拦下。' },
];

export const memoryBonusScales = [
  { field: 'valence', title: '开心还是难过', low: '难过', high: '开心', min: -1 },
  { field: 'arousal', title: '平静还是激动', low: '平静', high: '激动', min: 0 },
  { field: 'tension', title: '放松还是紧绷', low: '放松', high: '紧绷', min: 0 },
  { field: 'confidence', title: '记得多确定', low: '不太确定', high: '很确定', min: 0 },
];

export const memoryTitle = entry => entry.title || Array.from(entry.content).slice(0, 40).join('');
export const memoryDate = value => value ? Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : value : '未填写';

export const memoryOffline = '暂时连不上记忆库，请检查连接后重试。';

export function memoryError(error) {
  if (error.status === 422) return error.message;
  if (error.code === 'home_required') return '这个工作区的原话住在家那台，请回家那台查看记忆库。';
  if (error.code === 'home_unreachable') return '家里的记忆库这次没连上，请等家连通后再试。';
  if (error.code === 'home_rejected') return '家里的记忆库拒绝了这次请求，请检查家里这扇窗口的状态。';
  if (error.code === 'not_local') return '这个工作区不在这台电脑上，请到它所在的电脑查看记忆库。';
  if (error.code === 'archive_not_ready') return '原话库还没准备好，请稍后重试。';
  if (error.code === 'not_in_review') return '这条记忆已经不在待审里，请刷新列表。';
  if (error.status === 404) return error.code === 'unknown_workspace' ? '找不到这个工作区，请重新选择。' : '找不到这条记忆，可能已经被删除，请刷新列表。';
  if (error.status === 500) return `后台读取或保存记忆时出错了，请稍后重试。${error.message ? ` ${error.message}` : ''}`;
  if (error.status === 409) return `暂时不能操作这条记忆。${error.message || ''}`;
  return error.status ? error.message : memoryOffline;
}

export function memoryFeedback({ demoted = [], warnings = [] }) {
  const reasons = { too_short: '少于两个字，已丢掉', too_long: '太长，已降成别名', common_word: '是常用词，已降成别名', common_in_chat: '在聊天里太常见，已降成别名' };
  return [...demoted.map(item => `“${item.word}”：${reasons[item.reason] || item.reason}${typeof item.ratio === 'number' ? `（${(item.ratio * 100).toFixed(2)}%）` : ''}。`), ...warnings.map(item => item.code === 'not_callable' ? '触发词都太常用，靠触发词叫不出来。' : item.code === 'similar' ? '跟另一条很像。' : item.code)].join(' ');
}
