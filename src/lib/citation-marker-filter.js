// Codex citation markers, single point of truth.
// 记号是私用区码位：U+E200 开头、U+E201 收尾、U+E202 分隔多个引用。
// - 成段的 cite 记号（U+E200 + "cite" + 零个或几个（U+E202 + 引用名）+ U+E201）整段去掉；
// - 别的名字（entity、filecite 之类）只去掉三个码位，中间的字原样留着——那里可能包着要给人看的字；
// - 落单的三个码位单个去掉；别的私用区字符一律不动；
// - 流式：看到 U+E200 先攒着，攒到看得出后面是不是 cite（到下一个 U+E202/U+E201 或名字明显不是为止）再定；
// - 开了头到收尾都没等来 U+E201：攒着的字放出来，只少那几个码位，正文一个不少。
//   等闭口途中撞见新的 U+E200 也算没等来——不跨新开口找闭口，那段按未闭合放字，新开口重新判定。

const OPEN = '\uE200';
const CLOSE = '\uE201';
const SEPARATOR = '\uE202';
const MARKERS = /[\uE200-\uE202]/g;

class CitationMarkerFilter {
  constructor() {
    // 攒着的尾巴永远以 OPEN 开头（或为空）：还没看出名字的开口，或等闭口的 cite 段。
    this.hold = '';
  }

  // 判定从 at（s[at] 是 OPEN）开始的段。返回 { consumed, emit }，或 null 表示还要等。
  decideSegment(s, at) {
    let j = at + 1;
    while (j < s.length && s[j] !== CLOSE && s[j] !== SEPARATOR) j++;
    const name = s.slice(at + 1, j);
    if (j === s.length) {
      // 名字还没读完：可能长成 cite（前缀阶段）就攒着，已经不可能了就按非 cite 处理。
      if (name.length <= 4 && 'cite'.startsWith(name)) return null;
      return { consumed: 1, emit: '' };
    }
    if (name === 'cite') {
      if (s[j] === CLOSE) return { consumed: j - at + 1, emit: '' };
      const end = s.indexOf(CLOSE, j + 1);
      const reopen = s.indexOf(OPEN, j + 1);
      if (reopen !== -1 && (end === -1 || reopen < end)) {
        // 没等到自己的闭口就撞上新开口：这段 cite 未闭合，到新开口前为止按落单处理
        //（码位去掉、字全留下），新开口留给下一轮判定。
        return { consumed: reopen - at, emit: s.slice(at, reopen).replace(MARKERS, '') };
      }
      if (end === -1) return null;
      return { consumed: end - at + 1, emit: '' };
    }
    // 非 cite：只丢开口码位，名字和里面的字都算正文。
    return { consumed: 1, emit: '' };
  }

  push(delta) {
    if (typeof delta !== 'string' || delta.length === 0) return '';
    const s = this.hold + delta;
    this.hold = '';
    let out = '';
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf(OPEN, i);
      const close = s.indexOf(CLOSE, i);
      const separator = s.indexOf(SEPARATOR, i);
      const next = [open, close, separator].filter((index) => index !== -1)
        .reduce((min, index) => Math.min(min, index), Infinity);
      if (next === Infinity) {
        out += s.slice(i);
        break;
      }
      out += s.slice(i, next);
      if (next === open) {
        const decided = this.decideSegment(s, next);
        if (!decided) {
          this.hold = s.slice(next);
          return out;
        }
        out += decided.emit;
        i = next + decided.consumed;
      } else {
        // 落单的收尾/分隔码位：单个去掉。
        i = next + 1;
      }
    }
    return out;
  }

  flush() {
    // 到边界（一条消息结束/一轮结束）仍没等到闭口的：码位去掉，字全放出来。
    const out = this.hold.replace(MARKERS, '');
    this.hold = '';
    return out;
  }

  static strip(text) {
    const filter = new CitationMarkerFilter();
    return filter.push(text) + filter.flush();
  }
}

module.exports = CitationMarkerFilter;
