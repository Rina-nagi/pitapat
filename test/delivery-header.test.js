const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  checkDelivery, checkDeliveryGate, formatDeliveryHeader, latestRuling, rulingClash, rulingOf, readHeader,
  DELIVERY_ADVANCE_HINT,
} = require('../src/lib/delivery-header');

const COMMIT = 'abcdef1234567890';

function delivery(overrides = {}) {
  return {
    tier: '重',
    types: ['普通'],
    handled_to: '无',
    repos: [{ name: 'mousecrew', base: '1234567', head: COMMIT.slice(0, 12) }],
    ...overrides,
  };
}

function params(overrides = {}, options = {}) {
  return checkDelivery(delivery(overrides), '正文', {
    commitHash: COMMIT,
    repoKnown: true,
    logs: [],
    dispatcher: null,
    ...options,
  });
}

function lines(overrides = {}, options = {}) {
  return params(overrides, options).problems.map(problem => problem.line);
}

test('参数齐且对得上时没有毛病', () => {
  assert.deepEqual(lines(), []);
});

test('tier 必带且只认轻中重', () => {
  assert.deepEqual(lines({ tier: undefined }), ['tier']);
  assert.deepEqual(lines({ tier: '巨大' }), ['tier']);
  for (const tier of ['轻', '中', '重']) assert.deepEqual(lines({ tier }), []);
});

test('types 必带、只认三个、普通不混写', () => {
  assert.deepEqual(lines({ types: undefined }), ['types']);
  assert.deepEqual(lines({ types: [] }), ['types']);
  assert.ok(lines({ types: ['别的'] }).includes('types'));
  assert.ok(lines({ types: ['普通', '界面'] }).includes('types'));
  assert.ok(lines({ types: ['修bug', '修bug'] }).includes('types'));
  assert.deepEqual(lines({ types: ['修bug', '界面'], bug: '输入 → 边界 → 输出', samples: 'sample.png' }), []);
});

test('bug 和 types 互相约束', () => {
  assert.deepEqual(lines({ types: ['修bug'] }), ['bug'], '有修bug 缺 bug');
  assert.deepEqual(lines({ types: ['修bug'], bug: '输入 → 输出' }), ['bug'], '只有一个箭头');
  assert.deepEqual(lines({ bug: '输入 → 边界 → 输出' }), ['bug'], 'types 没有修bug 不许带');
  assert.deepEqual(lines({ types: ['修bug'], bug: '输入 → 边界 → 输出' }), []);
});

test('samples 和 types 互相约束', () => {
  assert.deepEqual(lines({ types: ['界面'] }), ['samples']);
  assert.deepEqual(lines({ samples: 'sample.png' }), ['samples'], 'types 没有界面不许带');
  assert.deepEqual(lines({ types: ['界面'], samples: 'sample.png' }), []);
});

test('repos 各项的形状和提交号', () => {
  assert.deepEqual(lines({ repos: undefined }), ['repos'], '认得出仓时必带');
  assert.deepEqual(lines({ repos: [] }), ['repos']);
  assert.deepEqual(lines({ repos: 'x' }), ['repos']);
  assert.deepEqual(lines({ repos: [{ name: 'mousecrew', base: '1234567', head: 'zzzzzzz' }] }), ['repos']);
  assert.deepEqual(lines({ repos: [{ name: '', base: '1234567', head: COMMIT }] }), ['repos']);
  assert.deepEqual(lines({ repos: [{ name: 'mousecrew', base: 'xxx', head: COMMIT }] }), ['repos']);
  assert.deepEqual(lines({ repos: [{ name: 'new-repo', base: '无', head: COMMIT }] }), []);
  assert.deepEqual(lines({ repos: [{ name: 'mousecrew', base: '1234567', head: '9999999' }] }), ['repos'], 'head 和 commit 对不上');
  assert.deepEqual(lines({ repos: [
    { name: 'one', base: '1234567', head: '9999999' },
    { name: 'two', base: '7654321', head: COMMIT.slice(0, 7) },
  ] }), [], '多仓时一项对上就行');
});

test('认不出仓且没带提交号时 repos 可以不带；带了提交号就必须带', () => {
  const unknown = { repoKnown: false, commitHash: undefined };
  assert.deepEqual(lines({ repos: undefined }, unknown), [], '都认不出可以不带');
  assert.deepEqual(lines({ repos: undefined }, { repoKnown: false, commitHash: COMMIT }), ['repos'], '带了提交号必带 repos');
});

test('handled_to 跟单上最新裁定', () => {
  const logs = [
    { action: 'comment', agent_name: 'dispatcher', detail: 'C-001 第一条' },
    { action: 'comment', agent_name: 'other', detail: 'C-999 不算' },
    { action: 'comment', agent_name: 'dispatcher', detail: '# C-003 最新' },
  ];
  const options = { logs, dispatcher: 'dispatcher' };
  assert.deepEqual(lines({ handled_to: 'C-003' }, options), []);
  assert.deepEqual(lines({ handled_to: 'C-003；退回 B1' }, options), []);
  assert.equal(lines({ handled_to: '无' }, options).includes('handled_to'), true);
  assert.equal(lines({ handled_to: 'C-999' }, options).includes('handled_to'), true);
  assert.equal(lines({ handled_to: '写了没有号' }, options).includes('handled_to'), true);
});

test('没有裁定时 handled_to 要以无开头，不带也行', () => {
  assert.deepEqual(lines({ handled_to: '无' }), []);
  assert.deepEqual(lines({ handled_to: '无（没有裁定）' }), []);
  const without = { ...delivery() };
  delete without.handled_to;
  assert.deepEqual(checkDelivery(without, '正文', { commitHash: COMMIT, repoKnown: true }).problems, []);
  assert.equal(lines({ handled_to: 'C-001' }).includes('handled_to'), true);
});

test('note 开头手写抬头报一条并点出参数名', () => {
  const handwritten = ['处理到：无', '档：中', '仓：无', '类型：普通', '修bug：无', '外观：无', '', '正文'].join('\n');
  const result = checkDeliveryGate({
    delivery: delivery(), note: handwritten,
    prepared: { repoKnown: true }, commitHash: COMMIT, logs: [], dispatcher: null,
    sameMouse: (left, right) => left === right, askProblems: [],
  });
  const problem = result.problems.find(p => p.line === 'note');
  assert.ok(problem, JSON.stringify(result.problems));
  for (const name of ['tier', 'types', 'handled_to', 'repos']) {
    assert.ok(problem.why.includes(name), name);
  }
});

test('不带 delivery 整个拒、必填格一次报齐；认不出的键报出来', () => {
  const missing = checkDelivery(undefined, '正文', {});
  for (const line of ['delivery', 'tier', 'types']) {
    assert.ok(missing.problems.some(p => p.line === line), `缺 ${line}：` + JSON.stringify(missing.problems));
  }
  assert.deepEqual(lines({ wat: 1 }), ['delivery']);
  assert.ok(checkDelivery('字符串', '正文', {}).problems.some(p => p.line === 'delivery'));
});

test('一次报全所有毛病', () => {
  const problems = lines({ tier: '巨大', types: undefined, bug: 'x', samples: 'y' });
  for (const line of ['types', 'tier', 'bug', 'samples']) assert.ok(problems.includes(line), line);
});

test('写回六行：仓一仓一行、bug 和外观不适用的写无、界面写未经人确认', () => {
  const full = formatDeliveryHeader({
    handled_to: { missing: false, value: 'C-002；退回 B1' }, tier: '中', types: ['修bug', '界面'],
    repos: { required: true, valid: [
      { name: 'one', base: '1234567', head: 'aaaaaaa', tree: '/tmp/tree one' },
      { name: 'two', base: '无', head: 'bbbbbbb', tree: null },
    ] },
    bug: '输入 → 边界 → 输出', samples: '/tmp/sample.png',
  });
  assert.equal(full, [
    '处理到：C-002；退回 B1',
    '档：中',
    '仓：one 1234567→aaaaaaa · 交付树 /tmp/tree one',
    '仓：two 无→bbbbbbb',
    '类型：修bug、界面',
    '修bug：输入 → 边界 → 输出',
    '外观：未经人确认，样张在 /tmp/sample.png',
  ].join('\n'));

  const plain = formatDeliveryHeader({
    handled_to: { missing: false, value: '无' }, tier: '重', types: ['普通'],
    repos: { required: true, valid: [{ name: 'mousecrew', base: '1234567', head: COMMIT.slice(0, 12), tree: null }] },
    bug: null, samples: null,
  });
  assert.equal(plain, [
    '处理到：无',
    '档：重',
    `仓：mousecrew 1234567→${COMMIT.slice(0, 12)}`,
    '类型：普通',
    '修bug：无',
    '外观：无',
  ].join('\n'));
  const cells = readHeader(plain).cells;
  assert.equal(cells.find(cell => cell.name === '档').value, '重', '写回去的六行照旧能被读出来');
});

test('写回时没带上 repos 的不写仓行，不填的格按现状空着', () => {
  const forced = formatDeliveryHeader({
    handled_to: { missing: true, value: '' }, tier: null, types: [],
    repos: { required: true, valid: [] }, bug: null, samples: null,
  });
  assert.equal(forced.split(/\r?\n/).some(line => line.startsWith('仓：')), false);
  assert.equal(forced.split(/\r?\n/).some(line => line.startsWith('处理到：')), false);
});

test('合法省掉的格写「无」：没裁定的 handled_to、不必带的 repos', () => {
  const plain = formatDeliveryHeader({
    handled_to: { missing: false, value: '无' }, tier: '中', types: ['普通'],
    repos: { required: false, valid: [] }, bug: null, samples: null,
  });
  assert.equal(plain, [
    '处理到：无',
    '档：中',
    '仓：无',
    '类型：普通',
    '修bug：无',
    '外观：无',
  ].join('\n'));
});

test('bug 要正好两个箭头，少了多了都拒', () => {
  assert.deepEqual(lines({ types: ['修bug'], bug: '输入 → 边界 → 输出' }), []);
  assert.deepEqual(lines({ types: ['修bug'], bug: '输入 → 输出' }), ['bug']);
  assert.deepEqual(lines({ types: ['修bug'], bug: '输入 → 边界 → 输出 → 又多一个' }), ['bug']);
});

test('单上有裁定时 handled_to 必带，省掉或留空都拒', () => {
  const logs = [{ action: 'comment', agent_name: 'dispatcher', detail: 'C-001 裁定' }];
  const options = { logs, dispatcher: 'dispatcher' };
  const missing = { ...delivery() };
  delete missing.handled_to;
  assert.equal(lines(missing, options).includes('handled_to'), true, '省掉要拒');
  assert.equal(lines({ handled_to: '' }, options).includes('handled_to'), true, '留空要拒');
  assert.equal(lines({ handled_to: 'C-001' }, options).includes('handled_to'), false);
});

test('hint 是带字段的 order_advance 样例', () => {
  assert.match(DELIVERY_ADVANCE_HINT, /order_advance\(\{/);
  assert.match(DELIVERY_ADVANCE_HINT, /tier: "中"/);
  assert.match(DELIVERY_ADVANCE_HINT, /types: \["普通"\]/);
  assert.match(DELIVERY_ADVANCE_HINT, /repos:/);
});

test('工作流交审样例能被真实校验器读到并通过', () => {
  const skill = fs.readFileSync(path.join(__dirname, '../kit/seat/skills/mousecrew-workflow/交审和裁定.md'), 'utf8');
  const match = /### 交审调用样例\s+```json\n([\s\S]*?)\n```/.exec(skill);
  assert.ok(match, 'skill 里必须保留可复制的交审调用样例');
  const sample = JSON.parse(match[1]);
  const { id, commit, note, ...params } = sample;
  assert.equal(typeof note, 'string');
  const result = checkDelivery(params, note, {
    commitHash: commit, repoKnown: true, logs: [], dispatcher: null,
  });
  assert.deepEqual(result.problems, [], JSON.stringify(result.problems));
});

test('工作流合同的可复制骨架自带档位格', () => {
  const contract = fs.readFileSync(path.join(__dirname, '../kit/seat/skills/mousecrew-workflow/合同.md'), 'utf8');
  const match = /## 正文骨架\s+```\n([\s\S]*?)\n```/.exec(contract);
  assert.ok(match, '合同必须保留可复制的正文骨架');
  assert.match(match[1], /^> 档：轻 \/ 中$/m);
});

test('rulingOf reads only an opening C number; latestRuling keeps its old answer', () => {
  assert.deepEqual(rulingOf('C-003 先按 A 做'), { number: 3, label: 'C-003' });
  assert.deepEqual(rulingOf('**C-012** 改口'), { number: 12, label: 'C-012' });
  assert.deepEqual(rulingOf('# C-007 再说一次'), { number: 7, label: 'C-007' });
  assert.equal(rulingOf('写了 C-003 在中间'), null);
  assert.equal(rulingOf('C-3 位数不够'), null);
  assert.equal(rulingOf(null), null);

  const logs = [
    { id: 1, agent_name: 'dispatcher', action: 'comment', detail: 'C-001 先说' },
    { id: 2, agent_name: 'worker', action: 'comment', detail: 'C-009 别人写的' },
    { id: 3, agent_name: 'dispatcher', action: 'comment', detail: 'C-002 后来' },
    { id: 4, agent_name: 'dispatcher', action: 'comment', detail: '这不是裁定' },
  ];
  assert.equal(latestRuling(logs, 'dispatcher'), 2);
  assert.equal(latestRuling(logs, null), null);
});

test('rulingClash refuses only the dispatcher repeating a number already on the order', () => {
  const logs = [
    { id: 11, agent_name: 'dispatcher', action: 'comment', detail: 'C-001 先按 A 做', ts: '2026-11-25 10:00:00' },
    { id: 12, agent_name: 'dispatcher', action: 'comment', detail: 'C-005 后面又改', ts: '2026-11-25 11:00:00' },
  ];
  const clash = rulingClash({ logs, detail: '# C-001 再说一遍', author: 'dispatcher', dispatcher: 'dispatcher' });
  assert.equal(clash.existing.id, 11);
  assert.equal(clash.existing.ruling, 'C-001');
  assert.match(clash.error, /C-001 这张单上已经有了/);
  assert.match(clash.error, /#11/);
  assert.match(clash.error, /C-006/);
  assert.deepEqual(clash.existing.ts, new Date('2026-11-25T10:00:00Z').toLocaleString('sv-SE').replace('T', ' '));

  assert.equal(rulingClash({ logs, detail: 'C-001 引用', author: 'worker', dispatcher: 'dispatcher' }), null, '别人写的不算');
  assert.equal(rulingClash({ logs, detail: 'C-002 跳号', author: 'dispatcher', dispatcher: 'dispatcher' }), null, '号不连着不算');
  assert.equal(rulingClash({ logs, detail: 'C-001 再一次', author: 'dispatcher', dispatcher: null }), null, '没有派单人的单不算');
  assert.equal(rulingClash({ logs, detail: '只是留言', author: 'dispatcher', dispatcher: 'dispatcher' }), null);
});
