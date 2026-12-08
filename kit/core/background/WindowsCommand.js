const PREFIX = '(builtin read -r s </proc/$$/stat;builtin read -r w </proc/$$/winpid;builtin printf \'%s\\n%s\\n%s\\n\' "$$" "$w" "$s") 2>/dev/null >"$MOUSECREW_GROUP_FILE"||builtin :; ';

class WindowsCommand {
  static get prefix() {
    return PREFIX;
  }

  static get maxLength() {
    return Math.floor((8000 - PREFIX.length) / 100) * 100;
  }

  constructor(command) {
    if (command.length > WindowsCommand.maxLength) {
      throw new Error(`Windows 上一条命令最长 ${WindowsCommand.maxLength} 个字符，长的写进脚本文件再跑`);
    }
    this.text = PREFIX + command;
  }
}

module.exports = WindowsCommand;
