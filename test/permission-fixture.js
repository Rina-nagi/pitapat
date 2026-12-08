const fs = require('node:fs');
const path = require('node:path');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

const windowsRights = new Map([
  [0o000, ['read']],
  [0o111, ['read']],
  [0o300, ['read']],
  [0o444, ['write']],
  [0o500, ['write']],
  [0o555, ['write']],
  [0o644, ['read']],
]);

let fixture;
function windows() {
  if (!fixture) fixture = new WindowsAclFixture();
  return fixture;
}

// 施加（denialPlan）和撤销（clear）共用这一套走法，⛔ 两边各写一份认法。两件事分开判，别拿一个当两个用：
//   往下走：入口照 stat 判（跟链接）；入口以下照 Dirent 判（子项里的链接不跟进，只处理链接自己）。
//           这是「施加和撤的范围一样」那一条。
//   给权限位：按 stat 以后真是什么判，和以前的 denialPlan 一致——目录下面一个指向目录的链接子项，
//           照旧拿 RD,X / DE,DC，⛔ 因为它不往下走就当成文件给 RD / DE。
// 顺序是先这个、再它的子项（撤销要先撤自己，才列得出里面的东西）。
// 出错的（stat 不出来的坏链接、列不出来的目录）交给 onError：施加那边照抛，撤销那边记下来接着走。
function walkTree(target, visit, onError) {
  const step = (file, descend) => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      onError(error);
      return;
    }
    visit(file, stat.isDirectory());
    if (!(descend ?? stat.isDirectory())) return;
    let entries;
    try {
      entries = fs.readdirSync(file, { withFileTypes: true });
    } catch (error) {
      onError(error);
      return;
    }
    for (const entry of entries) step(path.join(file, entry.name), entry.isDirectory());
  };
  step(target, undefined);
}

// 拒绝的位只取 POSIX 那个 mode 真收走的那几位：
//   读：列目录 + 穿过目录（RD,X）/ 打开文件（RD），generic 的 R 在 Windows 上还捎带读属性、会挡住 utimes
//   目录读不了要连后代一起拒：Windows 默认开着绕过遍历检查（SeChangeNotifyPrivilege），
//   拿到完整路径就能打开里面的文件，光拒目录自己拦不住（POSIX 上目录 000 以后里面的东西够不着）。
//   写：写数据 + 追加（WD,AD），generic 的 W 同理太宽
// 目录上的「写不了」在 POSIX 还意味着里面的东西删不掉，所以目录还要拒
//   自己的 FILE_DELETE_CHILD（DC：别人从我这儿删子项的权力），以及每个后代自己的删除权
//   （Windows 删一个对象有两条路：对象自己的删除，或者父目录的 DC；两条都得堵），
//   后代是目录的再加自己的 DC。
// 后代的删除用具体权限 DE（DELETE 这一位），⛔ 不用 icacls 的简单权限 D：D 那一组里捎带
//   SYNCHRONIZE，而打开文件、列目录都要这一位，拒了它连读都进不去（读子项、列子目录、
//   恢复时列后代全被挡）。
// ⛔ 别把「只拒子项」当够用：那样父目录的 DC 仍然授权删掉它们。
function denialPlan(target, mode) {
  const kinds = windowsRights.get(mode);
  if (!kinds) throw new Error(`no Windows denial for mode ${mode.toString(8)}`);
  const plan = [];
  for (const kind of kinds) {
    walkTree(target, (file, isDirectory) => {
      if (kind === 'read') return void plan.push([file, isDirectory ? 'RD,X' : 'RD']);
      if (file === target) return void plan.push([file, isDirectory ? 'WD,AD,DC' : 'WD,AD']);
      return void plan.push([file, isDirectory ? 'DE,DC' : 'DE']);
    }, error => { throw error; });
  }
  return plan;
}

// 拒绝是逐条用 icacls 设上去的，中途可能失败（icacls 非 0 就抛）。已经设上的那几条
// 必须在这里就撤掉再抛：调用点的 finally 还没建立，不能让半套拒绝漏在外面。
function deny(target, mode) {
  const applied = [];
  try {
    for (const [file, rights] of denialPlan(target, mode)) {
      windows().deny(file, rights);
      applied.push(file);
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      try {
        windows().clearDenial(file);
      } catch {
        // 回滚这一层是尽力而为；原始失败(error)才是要抛出去的那个。
      }
    }
    throw error;
  }
}

// 恢复走的是和施加同一套（walkTree）：撤的范围就是施加的范围，一个不多一个不少。
// 撤销尽力而为：某一项撤不掉，它的兄弟和后辈照样撤完，第一处错误留到最后照抛（同 deny() 那边的回滚）。
function clear(target) {
  const failures = [];
  walkTree(target, file => {
    try {
      windows().clearDenial(file);
    } catch (error) {
      failures.push(error);
    }
  }, error => failures.push(error));
  if (failures.length) throw failures[0];
}

function restrict(target, mode) {
  if (process.platform !== 'win32') {
    fs.chmodSync(target, mode);
    return;
  }
  deny(target, mode);
}

function allow(target, mode) {
  if (process.platform !== 'win32') {
    fs.chmodSync(target, mode);
    return;
  }
  clear(target);
}

// 同 restrict，但只在 Windows 上有动作（目录是 mkdir({mode}) 建的，POSIX 没有可加的）。
function restricted(target, mode) {
  if (process.platform === 'win32') deny(target, mode);
}

function release(target, mode) {
  if (!fs.existsSync(target)) return;
  allow(target, mode);
}

// POSIX 的恢复是各调用点自己那行 chmod（照 base 原样留着），这里只撤 Windows 的拒绝。
function releaseOnWindows(target) {
  if (process.platform === 'win32') release(target);
}

// 每条拒绝都在 finally 里撤：正常结束、断言红、中间动作抛错三条路都撤得掉，
// 而且撤在临时对象清理之前。restore 就是调用点原本 allow 用的那个 mode
// （POSIX 这一支照原样 chmod 回去，不靠 stat 猜）。对象已经不存在就跳过——
// 原来写在 t.after 里的恢复本来也带这个判断。
function restricting(target, mode, restore, body) {
  restrict(target, mode);
  try {
    return body();
  } finally {
    release(target, restore);
  }
}

async function restrictingAsync(target, mode, restore, body) {
  restrict(target, mode);
  try {
    return await body();
  } finally {
    release(target, restore);
  }
}

function errno(code) {
  return process.platform === 'win32' ? 'EPERM' : code;
}

function deniedText(posixPattern, windowsPattern) {
  return process.platform === 'win32' ? windowsPattern : posixPattern;
}

module.exports = {
  restrict, allow, restricted, releaseOnWindows, restricting, restrictingAsync,
  errno, deniedText, deny,
};