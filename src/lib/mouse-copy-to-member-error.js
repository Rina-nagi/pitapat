'use strict';

const reasons = {
  bad_source: { message: '来源不是家本机可用的工作区，或认领身份会让名册冲突。' },
  other_origin: { message: '这个身份的原身在别处，或未登记的成员名册也收着它。' },
  already_body: { message: '那台已有这只鼠的身体工作区，不用再拷。' },
  name_taken: { message: '那台已有同名或同身份的工作区，请选覆盖或保留两个。', fromMember: true },
  bad_target: { message: '覆盖目标不在那台、已锁定，或已经是登记鼠的原身或身体。', fromMember: true },
  no_workspace_root: { message: '那台没有设置工作区根文件夹，不能新建。', fromMember: true },
  member_outdated: { message: '那台的 App 版本太旧，先更新再往那台拷。' },
  target_busy: { message: '那台的目标工作区有窗口正在工作，等它说完再拷。', fromMember: true },
};

class MouseCopyToMemberError extends Error {
  constructor(code) {
    super(reasons[code].message);
    this.code = code;
    this.statusCode = 409;
  }

  static known(code) { return Object.hasOwn(reasons, code); }
  static fromMember(code) { return reasons[code]?.fromMember === true; }
}

module.exports = MouseCopyToMemberError;
