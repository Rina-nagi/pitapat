// Why a collected side cannot be resumed, in words she can act on: a full workspace,
// a collect in flight, or whatever the backend said. The send path shows this line and
// leaves her sentence in the box.
export function resumeSideWindowError(error, limit) {
  if (error?.code === 'side_limit') {
    const responseLimit = /^这个工作区的副窗满了（(\d+)）$/.exec(error.message || '');
    const currentLimit = responseLimit ? Number(responseLimit[1]) : limit;
    if (Number.isSafeInteger(currentLimit)) return `这个工作区的副窗满了（${currentLimit}），等有副窗收了再叫`;
  }
  if (error?.code === 'collect_in_flight') return '正在收，稍等再叫';
  return error?.message || '这只副窗暂时叫不回来。';
}

const blankSessionRefusals = {
  agent_busy: '小机手上还有事，停下再开。',
  side_collected: '这只副窗收起着，开不了空白会话；什么都没变。',
  session_rotation_unsupported: '这个窗口开不了空白会话；什么都没变。',
};
const verdictHoldCodes = ['cybersecurity_hold', 'session_rejected_hold'];
const holdCodes = ['quota_hold', ...verdictHoldCodes];

export function sessionChangeError(error, { localSessionId, blank, ifUnheld }) {
  if (ifUnheld && verdictHoldCodes.includes(error?.code)) return '这个窗口刚被判停，什么都没变。';
  if (blank && blankSessionRefusals[error?.code]) return blankSessionRefusals[error.code];
  if (!blank && error?.status === 409) {
    if (holdCodes.includes(error.code)) return error.message;
    return localSessionId ? '小机在忙，等它说完再切换会话。' : '小机在忙，等它说完再洗脸。';
  }
  return '请求没有完成，请检查连接后重试；会话是否已切换，请查看会话记录。';
}
