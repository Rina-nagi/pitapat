import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildSync } from 'esbuild';
import { migratedStyles, checkStyles, checkJsxSpacing, cssRules } from './theme-contract.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('renderer CSS uses the single theme and font literals are limited to frozen debt', () => {
  assert.deepEqual(checkStyles(migratedStyles), []);
  assert.match(read('src/style.css'), /@import '\.\/typography\.css';/);
  assert.match(read('mobile/main.jsx'), /import '\.\.\/src\/typography\.css';/);
  for (const file of ['src/style.css', 'src/conversation.css', 'src/inspector.css']) assert.doesNotMatch(read(file), /\.conversation-menu-button/);
  assert.match(read('src/chat-header.css'), /\.conversation-menu-button svg/);
});

test('removing an ordinary rule from a whole-file style does not require registry edits', () => {
  const file = 'src/side-panel.css', css = read(file);
  const changed = css.replace(/\.side-panel-task-tab>button:first-child\{[^{}]*\}/, '');
  assert.notEqual(changed, css);
  assert.deepEqual(checkStyles(migratedStyles, name => name === file ? changed : read(name)), []);
});

test('tool cards use shared surface roles for bodies and headings', () => {
  const rules = cssRules(read('src/conversation.css'));
  for (const [selector, background] of [['.trace-block', 'var(--surface)'], ['.trace-block summary', 'var(--surface)']]) {
    const matches = rules.filter(rule => rule.selectors.includes(selector));
    assert.equal(matches.length, 1, selector);
    assert.deepEqual([...matches[0].body.matchAll(/(?:^|;)\s*(background(?:-[a-z]+)?)\s*:\s*([^;]+)/g)].map(match => [match[1], match[2].trim()]), [['background', background]], selector);
  }
});

test('pending and resolved approval cards keep backgrounds in shared theme rules', () => {
  const rules = cssRules(read('src/approval.css'));
  for (const file of ['src/ApprovalCard.jsx', 'src/MeetingApprovalCard.jsx']) assert.match(read(file), /className=\{`[^`]*approval-card-frame/);
  for (const selector of ['.approval-card-frame', '.approval-card-frame.resolved']) {
    const matches = rules.filter(rule => rule.selectors.includes(selector));
    assert.equal(matches.length, 1, selector);
    assert.deepEqual([...matches[0].body.matchAll(/(?:^|;)\s*(background(?:-[a-z]+)?)\s*:\s*([^;]+)/g)].map(match => [match[1], match[2].trim()]), selector === '.approval-card-frame' ? [['background', 'var(--surface)']] : [], selector);
  }
});

test('literal guard rejects color, font and nested selector mutations with file and line', () => {
  for (const [file, change, expected] of [
    ['src/side-windows.css', '\n.window-side-thread{color:#123456}', /src\/side-windows\.css:\d+ .*color:#123456/],
    ['src/sidebar-create.css', '\n.empty-workspace{font-size:10px}', /src\/sidebar-create\.css:\d+ .*font-size:10px/],
    ['src/profile.css', '\n.window-row{background:#123456}', /src\/profile\.css:\d+ .*background:#123456/],
    ['src/approval.css', '\n.approval-actions{color:#123456}', /src\/approval\.css:\d+ .*color:#123456/],
    ['src/approval.css', '\n.approval-actions{font-size:10px}', /src\/approval\.css:\d+ .*font-size:10px/],
    ['src/button.css', '\nbutton.ui-button{color:#123456}', /src\/button\.css:\d+ .*color:#123456/],
    ['src/window-settings.css', '\n.window-settings{font-size:10px}', /src\/window-settings\.css:\d+ .*font-size:10px/],
    ['src/switch.css', '\n.ui-switch-track{background:#123456}', /src\/switch\.css:\d+ .*background:#123456/],
    ['src/meeting-approval.css', '\n.meeting-request-card{color:#123456}', /src\/meeting-approval\.css:\d+ .*color:#123456/],
    ['src/composer.css', '\n.composer{color:#123456}', /src\/composer\.css:\d+ .*color:#123456/],
    ['src/composer.css', '\n.composer{font-size:13px}', /src\/composer\.css:\d+ .*font-size:13px/],
    ['src/inspector.css', '\n@media(max-width:800px){.inspector-open .usage-strip{font-size:8px}}', /src\/inspector\.css:\d+ .*font-size:8px/],
    ['src/chat-header.css', '\n@container conversation-header(max-width:330px){.private-caption small{font:10px sans-serif}}', /src\/chat-header\.css:\d+ .*font:10px/],
    ['mobile/mobile.css', '\n.mobile-pair-form{color:#123456}', /mobile\/mobile\.css:\d+ .*color:#123456/],
    ['src/board.css', '\n.line-row{color:#123456}', /src\/board\.css:\d+ .*color:#123456/],
    ['src/document.css', '\n.document-markdown{font-size:13px}', /src\/document\.css:\d+ .*font-size:13px/],
    ['src/home-group.css', '\n.home-message-text{color:#123456}', /src\/home-group\.css:\d+ .*color:#123456/],
    ['src/terminal-board.css', '\n.terminal-board{color:#123456}', /src\/terminal-board\.css:\d+ .*color:#123456/],
    ['src/terminal.css', '\n.terminal-toolbar button{font-size:10px}', /src\/terminal\.css:\d+ .*font-size:10px/],
    ['mobile/mobile-window.css', '\n.mobile-shell .board-composer textarea{font-size:10px}', /mobile\/mobile-window\.css:\d+ .*font-size:10px/],
  ]) {
    const issues = checkStyles(migratedStyles, name => read(name) + (name === file ? change : ''));
    assert.ok(issues.some(issue => expected.test(issue)), issues.join('\n'));
    console.log(`mutation rejected: ${issues.find(issue => expected.test(issue))}`);
  }
});

test('font guard covers unregistered files, nested parents and shorthand while accepting theme values', () => {
  const cases = [
    ['src/todo-panel.css', '.probe{font-size:10px}'],
    ['mobile/mobile-board.css', '.probe{font:13px/1.4 var(--ui)}'],
    ['mobile/mobile.css', '.mobile-header h1{font-size:13px}'],
    ['src/todo-panel.css', '@media(width > 1px){.probe{font-size:10px; &:hover{opacity:.5} font-size:11px}}'],
    ['src/todo-panel.css', '.probe{font-size:.625REM!important}'],
    ['src/todo-panel.css', '.probe{font-size:var(--font-aux,10px)}'],
  ];
  for (const [file, css] of cases) {
    const issues = checkStyles(migratedStyles, name => read(name) + (name === file ? `\n${css}` : ''));
    assert.ok(issues.length && issues.every(issue => issue.startsWith(file + ':') && issue.includes('请用字号变量')), issues.join('\n'));
    if (css.includes('&:hover')) assert.equal(issues.length, 2);
    console.log(`font mutation rejected: ${issues.join(' | ')}`);
  }
  const allowed = '.allowed{font-weight:600;font-variant-numeric:tabular-nums;font:inherit;font:var(--font-aux)/1.4 var(--ui);font-size:0;font-family:"10px";font-size:var(--font-aux) /* 10px */}';
  assert.deepEqual(checkStyles(migratedStyles, name => read(name) + (name === 'src/todo-panel.css' ? `\n${allowed}` : '')), []);
});

test('font suggestions follow all matching root tokens from the theme, not copied sizes or mobile overrides', () => {
  const issues = checkStyles(migratedStyles, name => {
    if (name === 'src/theme.css') return read(name).replace('--font-aux: .75rem', '--font-aux: .625rem');
    return read(name) + (name === 'src/todo-panel.css' ? '\n.probe{font-size:10px;font-size:13px}' : '');
  });
  assert.equal(issues.length, 2);
  assert.match(issues[0], /请用字号变量；请用 var\(--font-aux\)$/);
  assert.match(issues[1], /var\(--font-control\) \/ var\(--font-code\)$/);
});

test('JSX fontSize checks named functions, spread objects and both conditional branches without rejecting zero or theme tokens', () => {
  for (const file of ['src/Example.jsx', 'mobile/Example.jsx']) for (const expression of [
    '{fontSize:10}', '{"fontSize":-10}', '{fontSize:active?10:0}', '{fontSize:active?0:10}',
    'active?{fontSize:10}:{}', 'active?{}:{fontSize:10}', '{...(active&&{fontSize:10})}',
  ]) {
    const code = `function Example(){return <div style={${expression}}/>}`;
    const issues = checkJsxSpacing([file], () => code);
    assert.equal(issues.length, 1, code);
    assert.match(issues[0], /Example.jsx:1 <div> fontSize:-?10；请用字号变量$/);
  }
  assert.deepEqual(checkJsxSpacing(['src/Example.jsx'], () => 'function Example(){return <div style={{fontSize:active?0:"var(--font-aux)",fontWeight:600}}/>}'), []);
});

test('JSX fontSize follows local constant style objects, aliases, spreads and conditional branches', () => {
  for (const file of ['src/Example.jsx', 'mobile/Example.jsx']) for (const body of [
    'const style={fontSize:10}; return <div style={style}/>;',
    'const base={fontSize:10}; const style=base; return <div style={style}/>;',
    'const base={fontSize:10}; const style={...base}; return <div style={style}/>;',
    'const style=active?{fontSize:10}:{}; return <div style={style}/>;',
    'const base={fontSize:10}; const style=active?{}:base; return <div style={style}/>;',
    'const base={fontSize:10}; return <div style={{...(active&&base)}}/>;',
    'const size=10; const style={fontSize:size}; return <div style={style}/>;',
    'const style={fontSize:10}; return (()=><div style={style}/>)();',
  ]) {
    const code = `function Example(){${body}}`, issues = checkJsxSpacing([file], () => code);
    assert.equal(issues.length, 1, code);
    assert.match(issues[0], /Example.jsx:1 <div> fontSize:10；请用字号变量$/);
  }
});

test('JSX fontSize resolves constants in their lexical scope without rejecting runtime values or unused objects', () => {
  const allowed = [
    'function Example(){const style={fontSize:0}; return <div style={style}/>}',
    'const size="var(--font-aux)"; function Example(){const style={fontSize:size}; return <div style={style}/>}',
    'const style={fontSize:10}; function Example(style){return <div style={style}/>}',
    'const style={fontSize:10}; function Example(){const style={fontSize:0}; return <div style={style}/>}',
    'const style={fontSize:10}; function Example(){{const style={fontSize:"var(--font-aux)"}; return <div style={style}/>}}',
    'const size="var(--font-aux)", style={fontSize:size}; function Example(){const size=10; return <div style={style}/>}',
    'function Example(size){const style={fontSize:size}; return <div style={style}/>}',
    'function Example(){const style=measureStyle(); return <div style={style}/>}',
    'function Example(){const unused={fontSize:10}, style={width:10}; return <div style={style}/>}',
  ];
  for (const code of allowed) assert.deepEqual(checkJsxSpacing(['src/Example.jsx'], () => code), [], code);
  const captured = 'const size=10, style={fontSize:size}; function Example(){const size="var(--font-aux)"; return <div style={style}/>}';
  assert.match(checkJsxSpacing(['src/Example.jsx'], () => captured)[0] ?? '', /fontSize:10；请用字号变量$/);
});

test('JSX fontSize catches literal mutations in real SidePanel and Conversation local style objects', () => {
  for (const [file, declaration] of [
    ['src/SidePanel.jsx', 'overlay && rect ? {'],
    ['src/Conversation.jsx', 'const dimensions = sized && !failed ? {'],
  ]) {
    const source = read(file), changed = source.replace(declaration, `${declaration} fontSize:10,`);
    assert.notEqual(changed, source, file);
    assert.deepEqual(checkJsxSpacing([file], () => source), []);
    const issues = checkJsxSpacing([file], () => changed);
    assert.equal(issues.length, 1, file);
    assert.ok(issues[0].startsWith(file + ':'), issues[0]);
    assert.match(issues[0], /fontSize:10；请用字号变量$/);
  }
});

test('device padding rejects a literal and accepts the same rule with a theme gap', () => {
  const file = 'src/connection-menu.css';
  const withPadding = value => checkStyles(migratedStyles, name => read(name) + (name === file ? `\n.connection-device{\n  padding:${value}\n}` : ''));
  const line = read(file).split('\n').length + 2;
  const expected = `${file}:${line} .connection-device padding:10px；请用 Stack / Row / Grid 的 gap，或 var(--space-N)`;
  assert.deepEqual(withPadding('10px'), [expected]);
  console.log(`mutation rejected: ${expected}`);
  assert.deepEqual(withPadding('var(--space-3)'), []);
});

test('CSS nesting checks the parent declarations before and after nested blocks', () => {
  const file = 'src/connection-menu.css', line = read(file).split('\n').length + 1;
  const check = (padding, margin, gap = 'var(--space-3)') => checkStyles(migratedStyles, name => read(name) + (name === file ?
    `\n.example{padding:${padding}; &:hover{opacity:.7}}\n.after{\n  @media(width > 30rem){ gap:${gap} }\n  &:focus{ opacity:.7 }\n  margin:${margin}\n}` : ''));
  const hint = '；请用 Stack / Row / Grid 的 gap，或 var(--space-N)';
  assert.deepEqual(check('10px', '2rem'), [`${file}:${line} .example padding:10px${hint}`, `${file}:${line + 4} .after margin:2rem${hint}`]);
  assert.deepEqual(check('0', '0', '1em'), [`${file}:${line + 2} .after gap:1em${hint}`]);
  assert.deepEqual(check('var(--space-3)', '0'), []);
});

test('a newly discovered CSS file outside the registry rejects handwritten color, spacing and font size', t => {
  const root = pathToFileURL(mkdtempSync(`${tmpdir()}${sep}theme-spacing-`) + sep);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const readFixture = file => readFileSync(new URL(file, root), 'utf8');
  for (const directory of ['src', 'mobile/nested', 'test']) mkdirSync(new URL(directory, root), { recursive: true });
  for (const file of ['theme-spacing-ledger', 'theme-spacing-ledger-origin', 'theme-font-ledger', 'theme-font-ledger-origin']) writeFileSync(new URL(`test/${file}.json`, root), '[]');
  writeFileSync(new URL('src/theme.css', root), ':root{--first-white:#fff;--second-white:#FFFFFFFF}');
  const registered = { file: 'src/registered.css' };
  writeFileSync(new URL(registered.file, root), '.registered{gap:0}');
  const file = 'mobile/nested/new.css';
  writeFileSync(new URL(file, root), [
    '.new{color:#ffffff;font-size:13px;padding:10px}',
    '.names{color:WhItE;background:linear-gradient(var(--surface),RebeccaPurple);border:1px solid var(--border, navy)}',
    '.masks{mask-image:linear-gradient(black 65%, transparent);-webkit-mask-image:linear-gradient(black 65%, transparent)}',
    '.nested{content:image-set(linear-gradient(var(--fallback, gold), transparent) 1x);-webkit-backdrop-filter:drop-shadow(0 0 5px blue)}',
    '.allowed{color:currentColor;color:inherit;color:initial;color:unset;color:revert;background:transparent;animation-name:gold;content:"white";background-image:url(white.svg#fff);border-color:var(--white) /* white */}',
    '.counters{content:counter(gold) counters(black,".");--number:counter(gold);--tab-label:attr(gold);color:env(gold);}',
    '.trivia{-moz-border-color:var(--white) /* black */;color:var(--ink) /* #fff */;content:"red /* blue */";background-image:url(white.svg#fff)}',
  ].join('\n'));
  const issues = checkStyles([registered], readFixture, root);
  assert.deepEqual(issues, [
    `${file}:1 .new color:#ffffff；请用 var(--first-white) / var(--second-white)`,
    `${file}:1 .new font-size:13px；请用字号变量`,
    `${file}:1 .new padding:10px；请用 Stack / Row / Grid 的 gap，或 var(--space-N)`,
    `${file}:2 .names color:WhItE`,
    `${file}:2 .names background:linear-gradient(var(--surface),RebeccaPurple)`,
    `${file}:2 .names border:1px solid var(--border, navy)`,
    `${file}:3 .masks mask-image:linear-gradient(black 65%, transparent)`,
    `${file}:3 .masks -webkit-mask-image:linear-gradient(black 65%, transparent)`,
    `${file}:4 .nested content:image-set(linear-gradient(var(--fallback, gold), transparent) 1x)`,
    `${file}:4 .nested -webkit-backdrop-filter:drop-shadow(0 0 5px blue)`,
  ]);
  console.log(`mutation rejected: ${issues[0]}`);
});

test('registered color initial values are rejected at the declaration line, not by the name alone', () => {
  const file = 'src/browser.css';
  const rules = [
    '@property --swatch {',
    '  syntax: "<color>"; inherits: true;',
    '  initial-value: red;',
    '}',
    '@layer example {',
    '  @PROPERTY --palette {',
    '    initial-value: navy gold; inherits: false;',
    "    syntax: '<length> | <color>+';",
    '  }',
    '}',
    '@property --swatch-hex { syntax: "<color>"; inherits: true; initial-value: #f00; }',
    '@property --animation { syntax: "<custom-ident>"; inherits: false; initial-value: red; }',
    '.example { animation-name: var(--animation); color: var(--ink); content: "initial-value: red"; }',
  ];
  const withRegistration = name => checkStyles(migratedStyles, other => read(other) + (other === name ? `\n${rules.join('\n')}` : ''));
  const line = read(file).split('\n').length + 1;
  assert.deepEqual(withRegistration(file), [
    `${file}:${line + 2} @property --swatch initial-value:red`,
    `${file}:${line + 6} @PROPERTY --palette initial-value:navy gold`,
    `${file}:${line + 10} @property --swatch-hex initial-value:#f00`,
  ]);
  assert.deepEqual(withRegistration('src/theme.css'), []);
});

test('spacing debt is exact, counted per selector, and removed when the declaration is gone', () => {
  const file = 'src/side-panel.css', selector = '.side-panel-open .composer-options', declaration = `${selector}{gap:6px}`;
  const change = fn => checkStyles(migratedStyles, name => name === file ? fn(read(name)) : read(name));
  assert.match(change(css => css + `\n${declaration}`)[0], /composer-options gap:6px；请用/);
  assert.match(change(css => css.replace(declaration, ''))[0], /composer-options gap:6px；CSS 已无.*请删间距旧账/);
});

for (const kind of ['font', 'spacing']) test(`${kind} debt is frozen per key and occurrence, not by total count`, () => {
  const file = `test/theme-${kind}-ledger.json`, entries = JSON.parse(read(file));
  for (const changed of [
    [...entries, entries[0]],
    [...entries.slice(1), [entries[0][0], '.replacement', ...entries[0].slice(2)]],
  ]) assert.throws(() => checkStyles(migratedStyles, name => name === file ? JSON.stringify(changed) : read(name)), /旧账读坏.*超出起点账/);
  const shrunk = entries.slice(1);
  assert.ok(checkStyles(migratedStyles, name => name === file ? JSON.stringify(shrunk) : read(name)).some(issue => issue.includes(entries[0][1])));
});

for (const kind of ['font', 'spacing']) for (const origin of ['', '-origin']) test(`${kind}${origin} ledger corruption is reported before new CSS violations`, () => {
  const ledger = `test/theme-${kind}-ledger${origin}.json`;
  const invalidOwner = JSON.parse(read(ledger));
  invalidOwner[0] = [...invalidOwner[0].slice(0, 4), 'someone'];
  for (const damaged of [undefined, '[', '{}', '[["src/side-panel.css",".x","gap"]]', JSON.stringify(invalidOwner)]) {
    assert.throws(() => checkStyles(migratedStyles, file => {
      if (file !== ledger) return read(file) + (file === 'src/todo-panel.css' ? '\n.probe{font-size:10px}' : '');
      if (damaged === undefined) throw Error('文件不存在');
      return damaged;
    }), /旧账读坏/);
  }
});

test('new theme-equivalent radii and touch dimensions fail, without applying a blanket length ban', () => {
  const file = 'src/board.css';
  const equivalent = [
    ['border-radius:12px', '--radius-card'], ['border-radius:9pt', '--radius-card'],
    ['border-radius:12px /* audit */ !important', '--radius-card'], ['-webkit-border-top-left-radius:0.5REM!important', '--radius-control'],
    ['min-height:44px', '--control-touch-size'], ['min-height:44.0px', '--control-touch-size'],
    ['min-height:44px /* audit */ !important', '--control-touch-size'], ['-ms-max-width:33pt', '--control-touch-size'],
    ['width:4.4e1PX', '--control-touch-size'], ['height:44px ! /* audit */ important', '--control-touch-size'],
  ];
  const rules = ['.probe{', ...equivalent.map(([declaration]) => `${declaration};`), '}',
    '.allowed{border-radius:7px;border-bottom-right-radius:8px /**/ 8px;border-start-start-radius:var(--radius-card);width:28px;height:32px;max-height:44%;min-width:44.01px;max-width:4/**/4px;content:"#fff";mask:url(icon.svg#abc)}',
  ].join('\n');
  const css = read(file);
  const firstDeclaration = css.split('\n').length + 2;
  const issues = checkStyles(migratedStyles, name => name === file ? `${css}\n${rules}` : read(name));
  assert.deepEqual(issues, equivalent.map(([declaration, token], index) =>
    `${file}:${firstDeclaration + index} .probe ${declaration}；请用 var(${token})`
  ));
});

test('spacing and font checks share comment normalization and retain source diagnostics', () => {
  const file = 'src/board.css', css = read(file);
  const rules = [
    '.probe{-o-gap:6px /* note */;font-size:13px /* note */;}',
    '.allowed{-moz-padding:var(--space-3) /* 6px */;font-size:var(--font-control) /* 13px */;}',
  ].join('\n');
  const line = css.split('\n').length + 1;
  assert.deepEqual(checkStyles(migratedStyles, name => name === file ? `${css}\n${rules}` : read(name)), [
    `${file}:${line} .probe -o-gap:6px /* note */；请用 Stack / Row / Grid 的 gap，或 var(--space-N)`,
    `${file}:${line} .probe font-size:13px /* note */；请用字号变量；请用 var(--font-control) / var(--font-code)`,
  ]);
});

test('every handwritten color is rejected even when it restores a former declaration', () => {
  const file = 'src/todo-panel.css';
  const selector = '.todo-panel-anchor .todo-panel-trigger';
  const oldValue = '#816174';
  assert.deepEqual(checkStyles(migratedStyles), []);
  const issues = checkStyles(migratedStyles, name => name === file ? read(name).replace('color:var(--ink-action)', `color:${oldValue}`) : read(name));
  const line = cssRules(read(file)).find(rule => rule.selectors.includes(selector)).declarations.find(declaration => declaration.property === 'color').line;
  assert.equal(issues.length, 1);
  assert.ok(issues[0].startsWith(`${file}:${line} ${selector} color:${oldValue}`), issues[0]);
});

test('the guard distinguishes missing theme or broken CSS from color violations', () => {
  const theme = 'src/theme.css';
  assert.throws(() => checkStyles(migratedStyles, name => {
    if (name === theme) throw Error('ENOENT');
    return read(name);
  }), { message: `名单读坏：文件不存在 ${theme}` });
  for (const file of [theme, 'src/todo-panel.css', 'mobile/mobile.css']) {
    const line = read(file).split('\n').length + 1;
    assert.throws(() => checkStyles(migratedStyles, name => name === file ? `${read(name)}\n.probe{color:rgb(1 2 3` : read(name)), error => {
      assert.ok(error.message.startsWith(`样式读坏：${file}:${line} `), error.message);
      return true;
    });
  }
});

test('JSX style rejects nonzero numeric spacing in both source trees', () => {
  const files = ['src/Example.jsx', 'mobile/Example.jsx'];
  assert.deepEqual(checkJsxSpacing(files, () => '\nconst node = <div style={{ paddingInline: 10, "rowGap": -2, margin: 0, gap: "var(--space-3)" }} />;'), files.flatMap(file => [
    `${file}:2 <div> paddingInline:10；请用 Stack / Row / Grid 的 gap，或 var(--space-N)`,
    `${file}:2 <div> rowGap:-2；请用 Stack / Row / Grid 的 gap，或 var(--space-N)`,
  ]));
  assert.deepEqual(checkJsxSpacing(), []);
});

test('JSX style checks both conditional branches and nested numeric values', () => {
  const files = ['src/Example.jsx', 'mobile/Example.jsx'];
  const code = [
    'const a = <div style={active ? { padding: 10 } : undefined} />;',
    'const b = <div style={active ? { padding: 0 } : { gap: small ? -2 : "var(--space-3)" }} />;',
    'const c = <div style={{ ...(enabled && { margin: 3, rowGap: 0 }) }} />;',
  ].join('\n');
  const hint = '；请用 Stack / Row / Grid 的 gap，或 var(--space-N)';
  assert.deepEqual(checkJsxSpacing(files, () => code), files.flatMap(file => [
    `${file}:1 <div> padding:10${hint}`, `${file}:2 <div> gap:-2${hint}`, `${file}:3 <div> margin:3${hint}`,
  ]));
  const themed = code.replace('padding: 10', 'padding: "var(--space-3)"').replace('-2', '0').replace('margin: 3', 'margin: 0');
  assert.deepEqual(checkJsxSpacing(files, () => themed), []);
});

function loadLayouts(dev) {
  const require = createRequire(import.meta.url), module = { exports: {} };
  const build = buildSync({ entryPoints: [fileURLToPath(new URL('../src/Layouts.jsx', import.meta.url))], bundle: true, write: false, format: 'cjs', external: ['react'], loader: { '.css': 'empty' }, define: { 'import.meta.env.DEV': String(dev) } });
  runInNewContext(build.outputFiles[0].text, { require, module, exports: module.exports });
  return module.exports;
}

test('Stack, Row and Grid only resolve theme gaps; invalid gaps fail in dev and fall back in production', () => {
  const themeGaps = [...read('src/theme.css').matchAll(/--space-(\d+)\s*:/g)].map(match => match[1]);
  const development = loadLayouts(true), production = loadLayouts(false);
  for (const [name, Layout] of Object.entries(development)) {
    const markup = gap => renderToStaticMarkup(React.createElement(Layout, { gap }));
    for (const gap of themeGaps) assert.ok(markup(gap).includes(`--layout-gap:var(--space-${gap})`));
    assert.throws(() => markup('10px'), /Unknown theme gap: 10px/);
    const fallback = renderToStaticMarkup(React.createElement(production[name], { gap: '10px' }));
    assert.ok(fallback.includes(`data-layout="${name.toLowerCase()}"`));
    assert.ok(!fallback.includes('--layout-gap'));
  }
});

test('font debt is exact, consumed once per selector, and removed after the CSS declaration', () => {
  const file = 'src/style.css', declaration = 'font:300 30px/1 var(--name-font)';
  assert.deepEqual(checkStyles(migratedStyles), []);
  const changed = checkStyles(migratedStyles, name => name === file ? read(name).replace(declaration, 'font:var(--font-page)/1 var(--name-font)') : read(name));
  assert.ok(changed.some(issue => /identity h1 font:.*CSS 已无.*请删字号旧账/.test(issue)));
  const duplicate = checkStyles(migratedStyles, name => read(name) + (name === file ? `\n.identity h1{${declaration}}` : ''));
  assert.ok(duplicate.some(issue => /identity h1 font:.*请用字号变量/.test(issue)));
});

test('broken migration lists fail closed instead of silently skipping a scope', () => {
  const broken = [
    [[], /名单读坏：名单为空/],
    [[...migratedStyles, { file: 'src/missing-theme.css' }], /名单读坏：文件不存在 src\/missing-theme\.css/],
  ];
  for (const [list, expected] of broken) {
    assert.throws(() => checkStyles(list), error => { console.log(`mutation rejected: ${error.message}`); return expected.test(error.message); });
  }
});
