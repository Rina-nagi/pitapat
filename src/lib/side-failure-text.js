'use strict';

function reasonFor(failure) {
  const stepName = failure.step || failure.error?.step || '分窗';
  const code = failure.code || failure.error?.code;
  if (code === 'legacy_recipient_role') return '升级前挂着的一条，缺收件角色，没法判断该进哪';
  if (code === 'window_config_missing') return '这个工作区还没定用哪个模型';
  if (code === 'order_brain_conflict' || code === 'order_brain_unavailable') return failure.error?.message || '单上的模型无法使用';
  if (code === 'thread_archived') return '这条线已经归档';
  if (code === 'thread_finished') return '这条线已经结束';
  if (code === 'private_no_side') return '私有线不能开副窗';
  if (code === 'thread_not_found') return '找不到这条线';
  if (code === 'order_thread_missing') return '工单没有挂线';
  if (code === 'side_missing' || code === 'window_missing') return '目标窗口已经不在了';
  if (code === 'timeout' || failure.type === 'timeout') return `${stepName} 超时`;
  return `${stepName}没走通（${code || failure.error?.name || 'unknown'}）`;
}

function originalLine(message) {
  const content = message?.record?.message?.content;
  const line = typeof content === 'string' ? content.split(/\r?\n/, 1)[0].trim() : '';
  return Array.from(line || '（原话为空）').slice(0, 120).join('');
}

function nextStepFor(message, failure) {
  const code = failure.code || failure.error?.code;
  const thread = failure.destination || failure.thread;
  const orderId = message?.record?.message?.orderRef?.id;
  if (code === 'window_config_missing') return '下一步：先问用户要用哪个模型，再用 workspace_brain_set 记上。';
  if (['thread_archived', 'thread_finished', 'private_no_side'].includes(code)) {
    return '下一步：问用户这件事还要不要继续。';
  }
  if (orderId && thread) return `下一步：用 thread_show 读「${thread}」；还要做就重新派工单 ${orderId}。`;
  if (thread) return `下一步：用 thread_show 读「${thread}」，再决定是否重试。`;
  return '下一步：核对目标窗口和线程，再决定是否重试。';
}

function reportFor({ message, failure, mouse, destination }) {
  return `【系统】${mouse} 的消息没送进 ${destination}：${reasonFor(failure)}。原话第一行：${originalLine(message)}。原话只在这次内存投递里，报告后不再保留。${nextStepFor(message, failure)}`
    .replaceAll('@', '＠');
}

module.exports = { reasonFor, reportFor };
