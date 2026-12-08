const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let gate;
test.before(async () => { gate = await import('../desktop/renderer/test/native-button-contract.mjs'); });

function fixture(sources, origin = '', legacy = '') {
  const [start, current] = gate.nativeButtonLedgers;
  return file => file === start ? origin : file === current ? legacy : sources[file] ?? gate.readNativeFile(file);
}
const file = 'src/NativeExample.jsx';
const originRow = (item = 'row', count = 1, source = file) => `${source}\t${item}\t${count}`;
const legacyRow = (item = 'row', count = 1, source = file) => `${originRow(item, count, source)}\tF6 别的单改完的那几份`;
const issues = (source, origin = '', legacy = '') => gate.checkNativeButtons(fixture({ [file]: source }, origin, legacy), [file]);

function diskIssues(t, source, origin = '', legacy = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-button-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of [[file, source], [gate.nativeButtonLedgers[0], origin], [gate.nativeButtonLedgers[1], legacy]]) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return gate.checkNativeButtons(name => name === file || gate.nativeButtonLedgers.includes(name)
    ? fs.readFileSync(path.join(root, name), 'utf8') : gate.readNativeFile(name), [file]);
}

test('变量标签和组件属性经过文件读口报原生按钮，行号取标签起点', async t => {
  const examples = [
    ['三元', "const Row = condition ? 'button' : 'div';\nconst view = <Row/>;", 2],
    ['let先声明后赋值', "let Row; if (condition) Row = 'button';\nconst view = <Row/>;", 2],
    ['var先声明后赋值', "var Row; Row = condition ? 'button' : 'div';\nconst view = <Row/>;", 2],
    ['与', "const Row = condition && 'button';\nconst view = <Row/>;", 2],
    ['或', "const Row = Component || 'button';\nconst view = <Row/>;", 2],
    ['空值', "const Row = Component ?? 'button';\nconst view = <Row/>;", 2],
    ['解构默认', "const { as: Row = 'button' } = props;\nconst view = <Row/>;", 2],
    ['参数默认', "function View(Row = 'button') {\nreturn <Row/>; }", 2],
    ['参数解构默认', "function View({ as: Row = 'button' }) {\nreturn <Row/>; }", 2],
    ['默认参数同名var', "function View(Row = 'button') { var Row;\nreturn <Row/>; }", 2],
    ['解构默认参数同名var', "function View({ as: Row = 'button' }) { var Row;\nreturn <Row/>; }", 2],
    ['数组默认参数块内var', "function View([Row = 'button']) { { var Row; }\nreturn <Row/>; }", 2],
    ['模板字串', 'const Row = `button`;\nconst view = <Row/>;', 2],
    ['字面属性', 'const view = <Layout as="button"/>;', 1],
    ['分支属性', "const view = <StatusMessage as={condition ? 'button' : 'div'}/>;", 1],
    ['绑定属性', "let tag; tag = 'button';\nconst view = <Field as={tag}/>;", 2],
    ['createElement绑定', "import {createElement as make} from 'react';\nconst Row = condition ? 'button' : 'div';\nconst view = make(Row, {});", 3],
    ['无props原生按钮', "import React from 'react';\nconst view = React.createElement('button');", 2],
    ['无props默认参数绑定按钮', "import {createElement as make} from 'react';\nfunction View(Row = 'button') { var Row;\nreturn make(Row); }", 3],
    ['下划线组件变量', "const _Row = 'button';\nconst view = <_Row/>;", 2],
    ['下划线组件属性', 'const view = <_Layout as="button"/>;', 1],
    ['跨多行标签', "const Row = 'button';\nconst view = (\n<Row\n className=\"row\"/>);", 3],
    ['数组解构判不清报红', "const [Row] = ['button'];\nconst view = <Row/>;", 2],
    ['对象解构判不清报红', "const {tag: Row} = {tag: 'button'};\nconst view = <Row/>;", 2],
  ];
  for (const [title, source, line] of examples) await t.test(title, child => {
    const actual = diskIssues(child, source);
    assert.equal(actual.length, 1, source);
    assert.match(actual[0], new RegExp(`NativeExample\\.jsx:${line} 原生 button：请用 Button`));
  });
});

test('组件值、遮蔽、条件中的字串和非标签属性经文件读口放过', async t => {
  const examples = [
    ['调用结果', 'const Row = entryIcon(entry); const view = <Row/>;'],
    ['成员访问', 'const Row = icons[name]; const view = <Row/>;'],
    ['导入组件', "import Row from './Row.jsx'; const view = <Row/>;"],
    ['无默认参数', 'function View(Row) { return <Row/>; }'],
    ['内层遮蔽', "const Row = 'button'; function View(Row) { return <Row/>; }"],
    ['块遮蔽', "const Row = 'button'; { const Row = Component; const view = <Row/>; }"],
    ['默认参数仍被块内let遮蔽', "function View(Row = 'button') { { let Row = Component; return <Row/>; } }"],
    ['无默认参数与var重声明仍遮蔽外层', "const Row = 'button'; function View(Row) { var Row; return <Row/>; }"],
    ['函数体var不继承外层变量', "const Row = 'button'; function View() { var Row; return <Row/>; }"],
    ['小写原生标签不取同名变量', "const label = 'button'; const view = <label/>;"],
    ['原生标签属性不决定标签类型', 'const view = <div as="button"/>;'],
    ['带连字符原生标签属性不决定标签类型', "const X = 'button'; const view = <X-panel as=\"button\"/>;"],
    ['无props默认导入组件', "import React from 'react'; function Row() { return <div/>; } const view = React.createElement(Row);"],
    ['无props命名导入组件', "import {createElement as make} from 'react'; import Row from './Row.jsx'; const view = make(Row);"],
    ['无props运行时组件', "import {jsx as make} from 'react/jsx-runtime'; const Row = icons[name]; const view = make(Row);"],
    ['只在判断条件', "const Row = kind === 'button' ? Panel : Frame; const view = <Row/>;"],
    ['函数是组件', "const Row = () => 'button'; const view = <Row/>;"],
    ['类型角色数据无障碍', '<Button type="button" role="button" data-kind="button" aria-label="button"/>;'],
    ['注释字符串正文', "// <button/>\nconst text = '<button/>'; const view = <p>button</p>;"],
  ];
  for (const [title, source] of examples) await t.test(title, child => assert.deepEqual(diskIssues(child, source), [], source));
});

test('已有一笔原生旧账不能吸收新增变量标签', t => {
  const source = "const first = <button className=\"row\"/>;\nconst Row = 'button';\nconst extra = <Row className=\"row\"/>;";
  const actual = diskIssues(t, source, originRow(), legacyRow());
  assert.equal(actual.length, 1);
  assert.match(actual[0], /NativeExample\.jsx:1,3 原生 button/);
  assert.match(actual[0], /实际 2 \/ 旧账 1/);
});

test('原生按钮统一门：全部桌面和手机JSX与现账逐键逐次一致', () => {
  assert.deepEqual(gate.checkNativeButtons(), []);
});

test('原生按钮门认多行、条件、map和同一行多处JSX，报原行和共用组件', () => {
  for (const [source, line, count] of [
    ['const view = <button>操作</button>;', 1, 1],
    ['const view = <button\n {...props}\n className="x">操作</button>;', 1, 1],
    ['const view = <button className="x" disabled={busy} {...props}>操作</button>;', 1, 1],
    ['const earlier = null;\nconst view = <button/>;', 2, 1],
    ['const view = <div>{open && <button>操作</button>}</div>;', 1, 1],
    ['const view = items.map(item => <button key={item}>操作</button>);', 1, 1],
    ['const view = <><button/><button/></>;', 1, 2],
  ]) {
    const found = gate.nativeButtonOccurrences(file, () => source);
    assert.equal(found.length, count);
    assert.ok(found.every(item => item.line === line));
    const message = issues(source).join('\n');
    assert.ok(message.includes(`NativeExample.jsx:${line}`));
    assert.match(message, /原生 button：请用 Button.*IconButton 或 TabList；关闭键用 CloseButton/);
  }
});

test('原生按钮门认React命名、默认、命名空间导入和转译后JSX工厂，不认普通函数或被遮蔽名字', () => {
  for (const source of [
    `import React from 'react'; const view = React.createElement('button', {className: 'row'});`,
    `import * as R from 'react'; const view = R.createElement('button', {});`,
    `import { createElement as make } from 'react'; const view = make('button', {});`,
    `import { jsx as make } from 'react/jsx-runtime'; const view = make('button', {});`,
    `import { jsxDEV as make } from 'react/jsx-dev-runtime'; const view = make('button', {});`,
  ]) assert.equal(gate.nativeButtonOccurrences(file, () => source).length, 1, source);
  const safe = `import React, {createElement} from 'react'; function Panel(React, createElement) { return [React.createElement('button'), createElement('button')]; } const node = other('button'); const holder = class React { render() { return React.createElement('button'); } };`;
  assert.deepEqual(gate.nativeButtonOccurrences(file, () => safe), []);
});

test('默认参数里的React工厂不受函数体var遮蔽，真正的参数和函数名绑定仍遮蔽', () => {
  for (const [source, shadowed] of [
    [`import React from 'react';\nfunction view(el = React.createElement('button')) { var React; return el; }`, `import React from 'react';\nfunction view(React, el = React.createElement('button')) { var React; return el; }`],
    [`import {createElement as make} from 'react';\nconst view = (el = make('button')) => { var make; return el; };`, `import {createElement as make} from 'react';\nconst view = (make, el = make('button')) => { var make; return el; };`],
    [`import * as factories from 'react/jsx-runtime';\nconst view = function(el = factories.jsx('button')) { var factories; return el; };`, `import * as factories from 'react/jsx-runtime';\nconst view = function factories(el = factories.jsx('button')) { var factories; return el; };`],
    [`import React from 'react';\nfunction view({[React.createElement('button')]: el}) { var React; return el; }`, `import React from 'react';\nfunction outer(React) { function view({[React.createElement('button')]: el}) { var React; return el; } }`],
  ]) {
    const actual = issues(source);
    assert.equal(actual.length, 1, source);
    assert.match(actual[0], /NativeExample\.jsx:2 原生 button：请用 Button/);
    assert.deepEqual(issues(shadowed), [], shadowed);
  }
});

test('switch判别式不受case词法绑定遮蔽，case内绑定和函数var仍按各自作用域遮蔽', () => {
  for (const [source, shadowed] of [
    [`import React from 'react';\nswitch (React.createElement('button')) { default: let React; React.createElement('button'); }`, `import React from 'react';\nswitch (0) { case React.createElement('button'): let React; React.createElement('button'); }`],
    [`import {createElement as make} from 'react';\nswitch (make('button')) { case 0: const make = () => null; make('button'); }`, `import {createElement as make} from 'react';\nfunction view() { switch (make('button')) { case 0: var make; make('button'); } }`],
  ]) {
    const actual = issues(source);
    assert.equal(actual.length, 1, source);
    assert.match(actual[0], /NativeExample\.jsx:2 原生 button：请用 Button/);
    assert.deepEqual(issues(shadowed), [], shadowed);
  }
});

test('原生按钮标识取className原文并按文件和标识计次数，字符串和表达式不混写', () => {
  const source = 'const view = <><button className="row"/><button className="row"/><button className={\n `row ${open ? \'on\' : \'off\'}`\n}/><button/></>;';
  assert.deepEqual(gate.nativeButtonOccurrences(file, () => source).map(value => value.item), ['row', 'row', "`row ${open ? 'on' : 'off'}`", '-']);
  assert.equal(gate.nativeButtonOccurrences(file, () => `const view = <button className={ (open ? 'yes' : 'no') }/>;`)[0].item, "(open ? 'yes' : 'no')");
  assert.equal(gate.nativeButtonOccurrences(file, () => `import {createElement} from 'react'; const view = createElement('button', {className: (open ? 'yes' : 'no')});`)[0].item, "(open ? 'yes' : 'no')");
  assert.deepEqual(issues('const view = <button className="row"/>;', originRow(), legacyRow()), []);
  assert.match(issues('const view = <><button className="row"/><button className="row"/></>;', originRow(), legacyRow()).join('\n'), /实际 2 \/ 旧账 1/);
  assert.match(issues('const view = null;', originRow(), legacyRow()).join('\n'), /旧账多了，删掉或减次数/);
});

test('冻结起点按键和次数限制现账，删一处再别处补一处不能换账', () => {
  assert.throws(() => issues('const view = <button className="new"/>;', originRow(), legacyRow('new')), /超出起点账/);
  assert.throws(() => issues('const view = null;', originRow(), legacyRow('row', 2)), /超出起点账/);
  const other = 'src/OtherExample.jsx';
  const load = fixture({ [other]: 'const view = <button className="row"/>;' }, originRow(), legacyRow('row', 1, other));
  assert.throws(() => gate.checkNativeButtons(load, [other]), /超出起点账/);
});

test('账先读坏再扫代码，栏数、正整数、唯一键和清账人都必须有效', () => {
  for (const legacy of [legacyRow() + '\textra', legacyRow('row', 0), legacyRow('row', -1), legacyRow('row', '1.5'), legacyRow() + '\n' + legacyRow(), legacyRow().replace('F6 别的单改完的那几份', '谁都可以'), legacyRow().replace('F6 别的单改完的那几份', '接不住：')]) {
    let scanned = false;
    const load = fixture({ [file]: 'const view = <button/>;' }, originRow(), legacy);
    assert.throws(() => gate.checkNativeButtons(name => { if (name === file) scanned = true; return load(name); }, [file]), /旧账读坏/);
    assert.equal(scanned, false);
  }
  assert.throws(() => issues('const view = null;', originRow() + '\n' + originRow(), legacyRow()), /旧账读坏/);
  assert.throws(() => issues('const view = <button', '', ''), /扫描读坏/);
  assert.deepEqual(issues('const view = <button className="row"/>;', originRow(), legacyRow().replace('F6 别的单改完的那几份', '接不住：现有特殊交互')), []);
});

test('共用控件、四个归属方、字符串注释和type属性不是新原生按钮', () => {
  const source = `const snippet = '<button>'; const view = <><Button variant="card" type="button"/><IconButton/><MobileIconButton/><TabList/>{/* <button/> */}</>;`;
  assert.deepEqual(gate.nativeButtonOccurrences(file, () => source), []);
  for (const shared of ['src/Button.jsx', 'src/IconButton.jsx', 'src/CloseButton.jsx', 'src/Switch.jsx', 'src/Dialog.jsx']) assert.deepEqual(gate.nativeButtonOccurrences(shared, () => 'const view = <button/>;'), []);
});

test('真实ContextMenu和SidePanel的查询选择器不多计原生按钮，真加一处仍会响', () => {
  for (const [name, token] of [['src/ContextMenu.jsx', "querySelector('button')"], ['src/SidePanel.jsx', "closest('button')"]]) {
    const source = gate.readNativeFile(name), changed = source.replace(token, token.replace("'button'", "'div'"));
    assert.notEqual(source, changed);
    const actual = gate.nativeButtonOccurrences(name, () => source);
    assert.deepEqual(gate.nativeButtonOccurrences(name, () => changed), actual);
    assert.equal(gate.nativeButtonOccurrences(name, () => source + '\nconst extra = <button/>;').length, actual.length + 1);
  }
});

test('原生按钮提示的variant从Button真源读，不在门里写死名单', () => {
  const button = gate.readNativeFile('src/Button.jsx');
  const changed = button.replace('Object.freeze([', "Object.freeze(['gate-added-variant', ");
  assert.notEqual(changed, button);
  const load = fixture({ [file]: 'const view = <button/>;', 'src/Button.jsx': changed });
  assert.match(gate.checkNativeButtons(load, [file]).join('\n'), /variant 取 gate-added-variant \/ /);
});
