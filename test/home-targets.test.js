const test = require('node:test');
const assert = require('node:assert');
const homeTargets = require('../src/lib/homeTargets');

function mouse(workspace, id, aliases, window, side = null, address = id, windowAliases = []) {
  return {
    id: window, workspace, homeIdentity: { id: address, aliases: windowAliases },
    workspaceIdentity: { id, aliases: aliases || [] },
    ...(side ? { side } : {}),
  };
}

test('the longest matching window name keeps direct side addressing inside one mouse', () => {
  const roster = [
    mouse('one', 'qingtuan', ['青团'], 'w-main', null, 'qingtuan', ['青团']),
    mouse('one', 'qingtuan', ['青团'], 'w-second', { parent: 'w-main' },
      'qingtuan-s12345678', ['青团 · 二号']),
  ];
  assert.deepEqual(homeTargets(roster, { content: '@青团 · 二号 看一下' }, 'group'), ['w-second']);
  assert.deepEqual(homeTargets.resolve(roster, { content: '@青团 · 二号 看一下' }, 'group'),
    { windowTargets: ['w-second'], mouseTargets: [] });
  assert.deepEqual(homeTargets(roster, { content: '@青团 看一下' }, 'group'), ['w-main', 'w-second']);
  assert.deepEqual(homeTargets.resolve(roster, { content: '@青团 看一下' }, 'group'),
    { windowTargets: [], mouseTargets: ['w-main', 'w-second'] });
  assert.deepEqual(homeTargets(roster, { content: '@青团 · 二号 和 @青团 都看' }, 'group'),
    ['w-main', 'w-second']);
});

test('mentions resolve before the sender mouse is skipped', () => {
  const roster = [
    mouse('one', '青团', [], 'w-main'),
    mouse('two', '青团二号', ['青团 · 二号'], 'w-second'),
  ];
  assert.deepEqual(homeTargets(roster, { content: '@青团 · 二号 看一下', sender: '青团 · 二号' }, 'group'), []);
  assert.deepEqual(homeTargets(roster, { content: '@青团 看一下', sender: '青团 · 二号' }, 'group'), ['w-main']);
});

test('group matching stays case-sensitive while dm matches the workspace identity target', () => {
  const roster = [mouse('cat-seat', 'cat', [], 'w-cat'), mouse('dog-seat', 'dog', [], 'w-dog')];
  assert.deepEqual(homeTargets(roster, { content: '@Cat see this' }, 'group'), []);
  assert.deepEqual(homeTargets(roster, { content: '@cat see this' }, 'group'), ['w-cat']);
  assert.deepEqual(homeTargets(roster, { target: 'cat' }, 'dm'), ['w-cat']);
});

test('dm to a distinct published window address stays exact while a mouse target keeps all candidates', () => {
  const roster = [mouse('cat-seat', 'cat', [], 'w-cat'),
    mouse('cat-seat', 'cat', [], 'w-second', null, 'cat-second')];
  assert.deepEqual(homeTargets.resolve(roster, { target: 'cat-second' }, 'dm'),
    { windowTargets: ['w-second'], mouseTargets: [] });
  assert.deepEqual(homeTargets.resolve(roster, { target: 'cat' }, 'dm'),
    { windowTargets: [], mouseTargets: ['w-cat', 'w-second'] });
  assert.deepEqual(homeTargets.resolve(roster, { target: 'missing' }, 'dm'),
    { windowTargets: [], mouseTargets: [] });
});

test('a structured to keeps the published window address and does not add mention recipients', () => {
  const roster = [
    mouse('kimi-seat', 'kimi', ['潮'], 'w-main'),
    mouse('kimi-seat', 'kimi', ['潮'], 'w-side', { parent: 'w-main' }, 'kimi-s12345678'),
    mouse('other-seat', 'other', [], 'w-other'),
  ];
  assert.deepEqual(homeTargets(roster, { content: '@other', sender: 'visitor', to: ['kimi-s12345678'] }, 'group'),
    ['w-side']);
  assert.deepEqual(homeTargets.resolve(roster,
    { content: '@other', sender: 'visitor', to: ['kimi-s12345678'] }, 'group'),
    { windowTargets: ['w-side'], mouseTargets: [] });
  assert.deepEqual(homeTargets(roster, { content: '没有 at', sender: 'kimi', to: ['kimi-s12345678'] }, 'group'), ['w-side']);
  assert.deepEqual(homeTargets(roster, { content: '@kimi', sender: 'visitor', to: ['missing'] }, 'group'), []);
});

test('a mouse reaches its own side window by address, but no window hears its own message', () => {
  const roster = [
    mouse('kimi-seat', 'kimi', ['潮'], 'w-main'),
    mouse('kimi-seat', 'kimi', ['潮'], 'w-side', { parent: 'w-main' }, 'kimi-s12345678', ['潮 · 某条线']),
  ];
  assert.deepEqual(homeTargets(roster, { content: '@潮 · 某条线 看一下', sender: 'kimi' }, 'group'), ['w-side']);
  assert.deepEqual(homeTargets(roster, { content: '转一下', sender: 'kimi', to: ['kimi-s12345678'] }, 'group'),
    ['w-side']);
  assert.deepEqual(homeTargets(roster, { content: '给自己', sender: 'kimi', to: ['kimi'] }, 'group'), []);
  assert.deepEqual(homeTargets(roster,
    { content: '给自己', sender: '潮 · 某条线', to: ['kimi-s12345678'] }, 'group'), []);
});

test('a structured mouse identity remains mouse-level when only side windows exist', () => {
  const roster = [
    mouse('kimi-seat', 'kimi', ['潮'], 'w-old', { parent: null }, 'kimi-s11111111'),
    mouse('kimi-seat', 'kimi', ['潮'], 'w-recent', { parent: null }, 'kimi-s22222222'),
  ];
  assert.deepEqual(homeTargets.resolve(roster, { content: '', sender: 'visitor', to: ['kimi'] }, 'group'),
    { windowTargets: [], mouseTargets: ['w-old', 'w-recent'] });
  assert.deepEqual(homeTargets.resolve(roster,
    { content: '', sender: 'visitor', to: ['kimi', 'kimi-s22222222'] }, 'group'),
    { windowTargets: ['w-recent'], mouseTargets: ['w-old', 'w-recent'] });
});

test('a malformed or empty to falls back to aliases', () => {
  const roster = [mouse('kimi-seat', 'kimi', ['潮'], 'w-main')];
  assert.deepEqual(homeTargets(roster, { content: '@潮 看一下', sender: 'visitor', to: [] }, 'group'), ['w-main']);
  assert.deepEqual(homeTargets(roster, { content: '@潮 看一下', sender: 'visitor', to: 'kimi' }, 'group'), ['w-main']);
  assert.deepEqual(homeTargets(roster, { content: '@潮 看一下', sender: 'visitor', to: [42] }, 'group'), ['w-main']);
});

test('带「不再叫人」记号的话不叫醒任何窗口，连点名它的 to 也不叫', () => {
  const roster = [
    mouse('kimi-seat', 'kimi', ['潮'], 'w-main'),
    mouse('kimi-seat', 'kimi', ['潮'], 'w-side', { parent: 'w-main' }, 'kimi-s12345678', ['潮 · 副窗']),
  ];
  assert.deepEqual(homeTargets.resolve(roster,
    { content: '@潮 看一下', sender: 'visitor', noDispatch: true }, 'group'),
    { windowTargets: [], mouseTargets: [] });
  assert.deepEqual(homeTargets.resolve(roster,
    { content: '', sender: 'visitor', to: ['kimi-s12345678'], noDispatch: true }, 'group'),
    { windowTargets: [], mouseTargets: [] });
});

// A mousecrew home stamps its own mention resolution on the row; the member
// resolves from that field instead of re-parsing the text with different names.
test('家带了 mentions 栏 ⇒ 照栏递、不重新按正文认', () => {
  const roster = [
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-main', null, 'mouse-two'),
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-side', { parent: 'w-two-main' }, 'mouse-two-s12345678'),
    mouse('seat-one', 'mouse-one', [], 'w-one'),
  ];
  // The home resolved @窗口名 to the window and @鼠名 to the mouse: the member
  // cannot see these names in the text but resolves from the field.
  const msg = {
    content: '@测二主窗 和 @测二鼠 看一下', sender: 'visitor',
    mentions: [{ id: 'w-two-main', mouseTarget: false }, { id: 'w-two-main', mouseTarget: true }],
  };
  assert.deepEqual(homeTargets.resolve(roster, msg, 'group'),
    { windowTargets: ['w-two-main'], mouseTargets: ['w-two-main'] });
  // The text says a name the member doesn't know — it doesn't matter, the field wins.
  const blind = { ...msg, content: '@some-name-the-member-never-heard' };
  assert.deepEqual(homeTargets(roster, blind, 'group'), ['w-two-main']);
});

test('家带了 mentions 栏、正文 @ 的是别的名字 ⇒ 照栏递不照正文', () => {
  const roster = [
    mouse('seat-one', 'mouse-one', ['Alpha'], 'w-alpha'),
    mouse('seat-two', 'mouse-two', ['Beta'], 'w-beta'),
  ];
  const msg = {
    content: '@Alpha hello', sender: 'visitor',
    mentions: [{ id: 'w-beta', mouseTarget: true }],
  };
  assert.deepEqual(homeTargets.resolve(roster, msg, 'group'),
    { windowTargets: [], mouseTargets: ['w-beta'] });
});

test('mentions 栏坏了（不是数组、形状不对）⇒ 谁也不递，⛔ 退回按正文认', () => {
  const roster = [
    mouse('seat-one', 'mouse-one', ['Alpha'], 'w-alpha'),
  ];
  // Empty array = the home said nobody (or the field was malformed — C-002).
  assert.deepEqual(homeTargets.resolve(roster,
    { content: '@Alpha hello', sender: 'visitor', mentions: [] }, 'group'),
    { windowTargets: [], mouseTargets: [] });
});

test('家没带 mentions 栏（旧版家）⇒ 照旧按正文认', () => {
  const roster = [
    mouse('seat-one', 'mouse-one', ['Alpha'], 'w-alpha'),
  ];
  assert.deepEqual(homeTargets(roster, { content: '@Alpha hello', sender: 'visitor' }, 'group'),
    ['w-alpha']);
  // mentions: null is the same as absent — old home.
  assert.deepEqual(homeTargets(roster, { content: '@Alpha hello', sender: 'visitor', mentions: null }, 'group'),
    ['w-alpha']);
});

test('mentions 栏里叫窗的走 windowTargets、叫鼠的走 mouseTargets，发话那扇窗不叫自己', () => {
  const roster = [
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-main', null, 'mouse-two'),
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-side', { parent: 'w-two-main' }, 'mouse-two-s12345678'),
  ];
  // Calling the side window by name: windowTargets.
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'visitor',
    mentions: [{ id: 'mouse-two-s12345678', mouseTarget: false }],
  }, 'group'), { windowTargets: ['w-two-side'], mouseTargets: [] });
  // Calling the mouse: mouseTargets.
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'visitor',
    mentions: [{ id: 'mouse-two', mouseTarget: true }],
  }, 'group'), { windowTargets: [], mouseTargets: ['w-two-main'] });
  // The sender never hears itself.
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'mouse-two',
    mentions: [{ id: 'mouse-two', mouseTarget: true }],
  }, 'group'), { windowTargets: [], mouseTargets: [] });
  // A mention id that matches no local window is skipped.
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'visitor',
    mentions: [{ id: 'no-such-window', mouseTarget: false }],
  }, 'group'), { windowTargets: [], mouseTargets: [] });
});

test('mentions 栏的 noDispatch 照旧：谁也不叫', () => {
  const roster = [mouse('seat-one', 'mouse-one', ['Alpha'], 'w-alpha')];
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'visitor', noDispatch: true,
    mentions: [{ id: 'w-alpha', mouseTarget: true }],
  }, 'group'), { windowTargets: [], mouseTargets: [] });
});

// B3：栏里的 id 是家地址（成员推上去的 homeIdentity.id）；它撞上别扇窗的本机 id 时，
// 家地址映射赢。
test('栏里的家地址碰另窗的本机 id ⇒ 按家地址找窗', () => {
  const roster = [
    { id: 'addr-b', workspaceIdentity: { id: 'mouse-a', aliases: [] },
      homeIdentity: { id: 'addr-a', aliases: [] } },
    { id: 'w-b', workspaceIdentity: { id: 'mouse-b', aliases: [] },
      homeIdentity: { id: 'addr-b', aliases: [] } },
  ];
  // 'addr-b' 既是第一扇的本机 id、又是第二扇的家地址。栏指的是第二扇。
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'visitor', mentions: [{ id: 'addr-b', mouseTarget: false }],
  }, 'group'), { windowTargets: ['w-b'], mouseTargets: [] });
});

// B4：主窗明点同鼠副窗（叫窗），副窗要收得到；回声过滤只排除发话窗本身。
test('主窗明点同鼠副窗不被回声过滤吞掉；发话窗自己照旧不收', () => {
  const roster = [
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-main', null, 'mouse-two'),
    mouse('seat-two', 'mouse-two', ['测二鼠'], 'w-two-side', { parent: 'w-two-main' }, 'mouse-two-s12345678'),
  ];
  // 主窗发话（sender 是它的家地址，恰和鼠 id 相同），栏里明点副窗。
  assert.deepEqual(homeTargets.resolve(roster, {
    content: '@测二鼠 · 副窗 看一下', sender: 'mouse-two',
    mentions: [{ id: 'mouse-two-s12345678', mouseTarget: false }],
  }, 'group'), { windowTargets: ['w-two-side'], mouseTargets: [] });
  // 叫鼠的照旧不叫自己这一只的所有窗。
  assert.deepEqual(homeTargets.resolve(roster, {
    content: 'x', sender: 'mouse-two',
    mentions: [{ id: 'mouse-two-s12345678', mouseTarget: true }],
  }, 'group'), { windowTargets: [], mouseTargets: [] });
});

// B1：家算出来谁也没叫（空栏）⇒ 谁也不递，⛔ 按正文猜。
test('栏是空的（家说谁也没叫）⇒ 正文里 @ 了谁也不递', () => {
  const roster = [mouse('seat-one', 'mouse-one', ['Alpha'], 'w-alpha')];
  assert.deepEqual(homeTargets.resolve(roster, {
    content: '@Alpha hello', sender: 'visitor', mentions: [],
  }, 'group'), { windowTargets: [], mouseTargets: [] });
});

test('a group echo from one companion main window does not wake the sibling main window', () => {
  const roster = [
    mouse('companion', 'companion', ['Companion'], 'comp-a', null, 'companion', ['Companion']),
    { id: 'comp-b', workspace: 'companion', workspaceIdentity: { id: 'companion', aliases: ['Companion'] } },
  ];
  assert.deepEqual(homeTargets(roster, { content: '@Companion 在吗' }, 'group'), ['comp-a', 'comp-b'],
    'positive control: an unaddressed body reaches both main windows');
  const echo = homeTargets(roster, { content: '@Companion 在吗', sender: 'companion' }, 'group');
  assert.deepEqual(echo, [], 'the echo of its own group message goes nowhere');
});
