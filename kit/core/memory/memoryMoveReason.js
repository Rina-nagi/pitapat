'use strict';

const REASONS = Object.freeze({
  not_registered: '家里还没有对应的记忆窗口，等名册连上后再试，本机原件保留着',
  import_conflict: '家里已收下的记忆发生变化，本机原件保留着',
  count_changed: '本机记忆数量或内容有变化，没有挪开，稍后重试',
  count_mismatch: '家确认的记忆条数对不上，没有挪开，稍后重试',
  row_too_large: '一条记忆超过搬迁请求上限，本机原件保留着',
  memory_move_failed: '记忆暂时连不上或读不了，本机原件保留着，稍后再试',
});

function memoryMoveReason(code) {
  return REASONS[code] || REASONS.memory_move_failed;
}

module.exports = memoryMoveReason;
