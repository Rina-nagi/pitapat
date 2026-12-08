'use strict';

const ERRORS = {
  changed_since_preview: [409, '文件已经变了，请重新查看以后再搬。'],
  move_in_progress: [409, '这个工作区正在搬 Hook，请稍后再试。'],
  windows_busy: [409, '有 Claude 窗口正在干活，等它们停下再搬。'],
  symlink_refused: [409, '有路径是链接、越出工作区或无法检查，没有搬动原文件。'],
  manifest_invalid: [409, 'App 的 Hook 清单读不了，请先改好。'],
  nothing_to_move: [409, '没有可以搬入的 Hook。'],
  manifest_too_long: [409, '搬完的 Hook 清单超过了接头的上限，没有搬动原文件。'],
  backup_failed: [500, '备份没有写好，没有搬动原文件；已写好的备份保留。'],
  rolled_back: [500, '搬 Hook 时写入失败，原文件已经恢复，备份保留。'],
  restore_failed: [500, '搬 Hook 时写入失败，部分文件没有恢复，请用备份恢复。'],
};

class ClaudeHookMoveError extends Error {
  constructor(code, details) {
    const [status, message] = ERRORS[code];
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

module.exports = ClaudeHookMoveError;
