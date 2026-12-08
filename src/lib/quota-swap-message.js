'use strict';

const REASONS = {
  cybersecurity_hold: '网安停窗，要等人放开',
  session_rejected_hold: '会话被模型拒了，要换会话', unsupported: '这个模型接不了交接',
  collected: '副窗已经收起', removed: '窗口已经删除', unknown_agent: '窗口已经不在了',
  invalid_mouse_config: '模型配置无效', invalid_roster: '窗口名册配置冲突',
  seat_not_local: '不是本机窗口', same_brain: '已经是这个模型',
  roster_out_of_sync: '窗口名册暂时不同步', roster_update_failed: '窗口名册暂时写不进去',
  forge_failed: '新会话没建成', adopt_failed: '新会话没接上', switch_failed: '新会话没切过去',
  failed: '这次没有换成', agent_busy: '窗口还在忙',
  unrestorable: '这只换过去就换不回原样，没换',
  workspace_wake_memory_unsupported: '这个模型读不了工作区的开窗记忆',
};

const CARRIED = { none: '没带上交接', mechanical: '机械摘要', handoff: '已带交接',
  continued: '沿用原会话', empty: '原会话没内容' };
const clean = value => String(value).replaceAll('@', '＠');
const label = brain => clean(`${brain.runner}/${brain.provider}/${brain.model || '默认型号'}${brain.account ? `/${brain.account}` : ''}`);
const reset = value => new Date(value).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const reasonText = reason => REASONS[reason] || '这次没有换成，详情已记在后台日志';
const span = minutes => (minutes % 1440 === 0 ? `${minutes / 1440} 天` : `${minutes / 60} 小时`);
const used = (provider, over) => `${clean(provider)} ${over.map(row => `${span(row.minutes)}额度用了 ${Math.round(row.usedPercent)}%`).join('、')}`;

function quotaSwapMessage({ name, workspace, swap, kind, collected, over, queued = [], refused = [], window, reason, carried }) {
  const head = `【壳子报的，不是 ${clean(name)} 自己说的】\n工作区 ${clean(workspace)}：`;
  const time = `本机时间 ${reset(swap.resetsAt)}`;
  const target = label(swap.fallback.brain);
  if (kind === 'blocked') return `${head}${used(swap.provider, over)}，备用模型${reason === 'login' ? '没登录' : '那家也到线了'}，所以没换；到线的窗口停到 ${time} 重置。`;
  if (kind === 'backup') return `${head}备用模型 ${target} 那家也到线了，不再换第三个；到线的窗口停到这份额度重置。`;
  if (kind === 'failure') return `${head}${clean(window)} 没${reason.returning ? '换回' : '换成备用模型'}：${reasonText(reason.code)}。约 ${time} 重置。${carried ? `交接：${CARRIED[carried]}。` : ''}`;
  if (kind === 'returned') {
    return `${head}换回来了：${swap.returned.map(clean).join('、')}。${collected.length ? `还收着的 ${collected.map(clean).join('、')} 等接回时再换。` : ''}原重置时刻是 ${time}。`;
  }
  const rejected = refused.map(row => `${clean(row.name)}（${reasonText(row.reason)}）`).join('、');
  return `${head}${used(swap.provider, over)}，改用 ${target}，约 ${time} 换回。排上了：${queued.map(clean).join('、') || '无'}。${rejected ? `没换：${rejected}。` : ''}`;
}

const quotaSwapReason = reason => Object.hasOwn(REASONS, reason) ? reason : 'failed';

module.exports = { quotaSwapMessage, quotaSwapReason };
