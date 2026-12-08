export const resetCreditOutcomes = {
  reset: '重置了',
  nothingToReset: '现在不需要重置，卡没扣',
  noCredit: '没有卡了',
  alreadyRedeemed: '这次已经用过了',
};

export function resetCreditFailure(error) {
  const rejected = {
    '409:reset_in_progress': '已经在用了，等一下',
    '503:codex_not_installed': '本机没找到 codex 命令行',
    '502:codex_rejected': 'codex 没让用（多半是没登录）',
  }[`${error.status}:${error.code}`];
  return { text: rejected || (error.status === 504 && error.code === 'codex_timeout'
    ? '没等到回话，卡可能已经用掉了，过一会儿看张数'
    : '出错了，可以重试'), retry: !rejected };
}
