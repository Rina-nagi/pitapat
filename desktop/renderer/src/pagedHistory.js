// 「一个聊天拿着的消息」：最近一页 + 往前翻出来的几页，在原始行上拼成一串（旧→新）。
// 单聊 / App 工单群 / 家里群三处共用：认同一条只按行身份（单聊/工单群每行带库里整数 id，
// 家里群用 homeMessageId——它的行没有整数 id），⛔ 拿正文、时刻去猜。
// 拼好的整串才交给 reconcileHistory / groupHistoryMessages 换成界面的消息；本文件不碰它们。
//
// 顺序靠数组本身（页是连续拼进来的），id 只做身份不比较大小——家里群的 homeMessageId 不一定是数。
// 记号（older）不透明：原样拿原样递回，⛔ 本文件不拼不铸。裁剪只整段（页）裁：每段记着「读它那一回顺便带回来的 older」
// （= 再往前一页的记号）；裁掉最老一段后，older 退到新段头那一回带回来的（= 重读被裁段的记号），不断链。

export const PAGE_CAP_ROWS = 1000;   // 拿着超过这个数就从最老的整段裁（见 trim）

export const emptyHeld = () => ({ rows: [], older: null, reading: false, failed: false, unsupported: false, segments: [], epoch: 0 });   // epoch：整串换过一代就涨（在飞的往前读凭它认「我读的串还在不在」）

const indexOfId = (rows, id, idOf) => rows.findIndex(row => idOf(row) === id);

// 刷新合最近一页：新页第一行出现的位置起、整串尾巴换成新页；它之前的旧行留下
// （往前翻出的几页、滑出最近页的那几条都活下来——桌面也一样）。新页一行都没有 ⇒ 这个聊天空了，整串清掉。
// 记号：拿着的比新页深（at>0）⇒ 深记号留着（新页的记号指的页已经拿着了）；没翻过（at=0）⇒ 用新页回包刷；
// 段头的 olderAfter 永远记「读那一段那回带回来的」（裁剪回退要用，见 trim）。
// 新页第一行在拿着的串里找不到（at<0：换了会话/中间断出缺口）⇒ 整串换新的，旧行不糊上去（⛔ 缺口）。
// 老回包行没带 id ⇒ 退化回整串替换、不翻页。
// 刷新这一路并完就照同一个上限裁（不往前翻也不能一直涨）；keepIds = 要保的行（记位置那条 + 屏上露着的）。
// ⛔ 刷新不碰「正在读」：在飞的往前读回来（成或败）才放。
export function mergeLatest(held, freshRows, freshOlder, idOf, keepIds = new Set(), out = null) {
  if (!freshRows.length) return { ...emptyHeld(), reading: held.reading, segments: [], epoch: held.epoch + 1 };
  if (idOf(freshRows[0]) == null) return { ...emptyHeld(), rows: freshRows, reading: held.reading, epoch: held.epoch + 1 };
  const firstId = idOf(freshRows[0]);
  const at = indexOfId(held.rows, firstId, idOf);
  // 断网太久接不上：没有缺口优先，整串换新的；epoch 涨一代——在飞的往前读回来不许拼进新串（⛔ 缺口）
  if (at < 0) return { ...emptyHeld(), rows: freshRows, older: freshOlder ?? null, reading: held.reading, segments: [{ firstId, olderAfter: freshOlder ?? null }], epoch: held.epoch + 1 };
  const rows = [...held.rows.slice(0, at), ...freshRows];
  const segments = [...held.segments.filter(seg => indexOfId(rows, seg.firstId, idOf) >= 0 && seg.firstId !== firstId),
    { firstId, olderAfter: freshOlder ?? null }];
  return trim({ ...held, rows, older: at > 0 ? held.older : (freshOlder ?? null), failed: false, segments }, idOf, keepIds, out);
}

// trim 的第二段（只剩一段还超上限时用，见下）：从最老那头按行往里裁，碰到要保的行就停。
// older 不动——记号不透明，本文件拼不出「新头之前」的那一个。家里群那边由 homeGroupState 在裁后
// 把记号改到新串头（每一行自己带着家给的记号，那一层只把新串头那行的原文换上去）；单聊/工单群这段路够不着：
// 刷新每次只并一页（≤200 行）添一段，直播不走这里，单段超上限不会出现。
const trimHeadRows = (held, idOf, keepIds, out) => {
  const { rows } = held;
  const over = rows.length - PAGE_CAP_ROWS;
  if (over <= 0) return held;
  let guard = rows.length;   // 要保的最靠上一行：裁到它前面就停（⛔ 裁她屏上露着的）
  for (const id of keepIds) { const at = indexOfId(rows, id, idOf); if (at >= 0 && at < guard) guard = at; }
  const cutAt = Math.min(over, guard);
  if (cutAt <= 0) return held;
  if (out) out.rowTrimmed = cutAt;   // 「这次按行裁掉了几行」给调用方认（家里群快照路改记号凭它；整段裁不记）
  const rest = rows.slice(cutAt);
  const segments = held.segments.length ? [{ ...held.segments[0], firstId: idOf(rest[0]) }, ...held.segments.slice(1)] : [];
  return { ...held, rows: rest, segments };
};

// 往前读出来的一页插头上（那一页整个比这串老）：按身份去重、记段头（olderAfter = 这回带回来的 older）。
// 空页（before 越过最早）：不动串，只记「没有了」。beforeToken 参数只是调用方的账本，本文件不用。
export function prependPage(held, page, idOf) {
  if (!page.messages.length) return { ...held, older: page.older ?? null, reading: false, failed: false };
  const have = new Set(held.rows.map(idOf));
  const rows = [...page.messages.filter(row => !have.has(idOf(row))), ...held.rows];
  const firstId = idOf(rows[0]);
  const segments = [{ firstId, olderAfter: page.older ?? null }, ...held.segments.filter(seg => seg.firstId !== firstId)];
  return { ...held, rows, older: page.older ?? null, reading: false, failed: false, segments };
}

// 读失败（断线 / invalid_before / 超时）：一条不动，记 failed 让顶上那行进重试态。
export const markFailed = held => ({ ...held, reading: false, failed: true });
export const markReading = held => ({ ...held, reading: true, failed: false });

// 只从最老那头整段往里裁，裁到行数回 cap 以内；要保的行（记着位置的那条、屏幕上露着的每一条）
// 在哪段哪段就停——宁可超上限也不在中间剪出口子。裁完 older 退到新段头那一回带回来的记号（= 重读被裁段），
// 不管裁没裁，older 都指着拿着的最老那条之前，裁完再往前翻接得上。
// ⛔ 只在刷新（mergeLatest 之后）这一路裁：往前读拼上的那一页就是最老那段，当场裁会把刚读的裁掉、同一页反复读。
export function trim(held, idOf, keepIds = new Set(), out = null) {
  let { rows, segments, older } = held;
  while (rows.length > PAGE_CAP_ROWS && segments.length > 1) {
    const [oldest, ...rest] = segments;
    const cutId = rest[0].firstId;
    const cutAt = indexOfId(rows, cutId, idOf);
    if (cutAt <= 0) break;   // 段头对不上行（不该发生）：不硬裁，留着
    if ([...keepIds].some(id => { const at = indexOfId(rows, id, idOf); return at >= 0 && at < cutAt; })) break;   // 保护段不裁
    rows = rows.slice(cutAt);
    older = rest[0].olderAfter;
    segments = rest;
  }
  // 只剩一段还超上限（直播一行一行追加上来的，没有更老的整段可裁）：从最老那头按行裁，碰到要保的行就停。
  // 一段都没有（空快照起 / 老家桥的行没 id，没记过段）⇒ 同一套按行裁（这些也照样封顶）。
  // 多于一段而循环停下了（要保的段挡着）⇒ 宁可超上限，不动。
  if (rows.length > PAGE_CAP_ROWS && segments.length <= 1) return trimHeadRows({ ...held, rows, older, segments }, idOf, keepIds, out);
  return { ...held, rows, older, segments };
}

// 直播来的一行挂尾巴：同身份的在原位换（回声），没见过的追加；顺序靠数组，不排序。
// fallbackIdOf：家里群的行可能没 homeMessageId，退到行自己的 uuid（同一运行期内稳）。
export function appendRow(held, row, idOf, fallbackIdOf = () => null) {
  const id = idOf(row) ?? fallbackIdOf(row);
  const at = id != null ? held.rows.findIndex(item => (idOf(item) ?? fallbackIdOf(item)) === id) : -1;
  if (at < 0) return { ...held, rows: [...held.rows, row] };
  return { ...held, rows: [...held.rows.slice(0, at), row, ...held.rows.slice(at + 1)] };
}
