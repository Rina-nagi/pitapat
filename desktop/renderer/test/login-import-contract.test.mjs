import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlScopes, controlComponents, checkControlScopes } from './control-scope.mjs';
import { checkNativeButtons, readNativeFile } from './native-button-contract.mjs';
import { insertNativeButton } from './native-button-fixture.mjs';
import { migratedStyles, checkStyles, cssRules } from './theme-contract.mjs';
import { mountLoginImport } from './login-import-fixture.mjs';
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const loginFiles = ['LoginDialog', 'LoginDevices', 'LoginApiSettings', 'LoginPrompt', 'LoginProviderChoices', 'LoginNotification', 'ImportDialog'];
const scopes = controlScopes.filter(s => loginFiles.some(file => s.file === `src/${file}.jsx`));
test('login/import stylesheet registry is whole-file, desktop only, without duplicate wildcard entries', () => {
  for (const file of ['src/login.css', 'src/import.css']) {
    const entries = migratedStyles.filter(e => e.file === file); assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], { file });
  }
  assert.deepEqual(checkStyles(migratedStyles), []);
});
test('login/import old shells, native control overrides and dead classes are removed at their owners', () => {
  const login = read('src/login.css'), imports = read('src/import.css');
  assert.doesNotMatch(login, /\.login-(?:dialog|heading|footer|finished|model-label|model-note|option-end|provider-heading|ready-dot|replace|variants)\b|\.login-option\[aria-checked|\.login-option em|\.login-opening \.ui-field-control\{|\.login-opening \.ui-button:disabled/);
  assert.doesNotMatch(imports, /\.import-(?:auto-choice|compression-cost|compression-items|compression-title|more-row|progress|route|scan-unavailable|success|success-mark|success-note)\b|\.import-compression-actions button/);
  for (const file of [...loginFiles.map(f => `src/${f}.jsx`), 'src/login.css', 'src/import.css']) assert.doesNotMatch(read(file), /login-primary|login-secondary/, file);
  assert.doesNotMatch(read('src/live.css'), /\.login-option|\.import-example/);
  assert.doesNotMatch(read('src/profile.css'), /\.rename-label/);
  assert.doesNotMatch(read('src/close-button.css'), /\.login-close/);
  assert.doesNotMatch(read('src/LoginDevices.jsx'), /<footer|继续/);
  for (const selector of ['.login-body', '.login-body h2', '.login-option', '.login-api-settings']) assert.ok(login.includes(selector));
  const oldButtonStyles = cssRules(login).filter(rule => rule.selectors.some(selector => /^\.login-(?:option|connection-card|provider-card|provider-toggle)(?=$|:|\[)/.test(selector))).flatMap(rule => rule.declarations.filter(declaration => /^(?:font|color|background|border|padding|box-shadow|outline|cursor)(?:-|$)/.test(declaration.property)));
  assert.deepEqual(oldButtonStyles, []);
  assert.match(read('src/LoginDialog.jsx'), /<ErrorState>\{state\.error\}<\/ErrorState>/);
});
for (const [i, scope] of scopes.entries()) test(`login/import native gate ${i} rejects native button: ${scope.file} ${scope.start}`, () => {
  const source = read(scope.file), changed = insertNativeButton(source, scope.start);
  assert.ok(checkNativeButtons(f => f === scope.file ? changed : readNativeFile(f)).some(issue => issue.startsWith(`${scope.file}:`) && issue.includes('原生 button')));
});
for (const [file, start, tag] of [['src/LoginApiSettings.jsx', '  return <div className="login-api-settings">', 'input'], ['src/ImportDialog.jsx', '{state.step === 3 && <>', 'select']]) test(`${file} rejects raw ${tag} without banning native checkboxes`, () => {
  const source = read(file).replace(start, start + `<${tag}></${tag}>`);
  assert.ok(checkControlScopes(controlScopes, controlComponents, f => f === file ? source : read(f)).some(issue => issue.endsWith(`原生 ${tag}`)));
});
for (const [file, anchor] of [['src/LoginDialog.jsx', '<div className="login-options login-scroll-options">'], ['src/LoginConnectionChoices.jsx', '<div className="login-connection-choices">'], ['src/LoginProviderChoices.jsx', '<Button variant="disclosure" className="login-provider-toggle"']]) test(`selection sections are also covered by the native button gate: ${anchor}`, () => {
  assert.ok(read(file).includes(anchor)); const changed = insertNativeButton(read(file), anchor);
  assert.ok(checkNativeButtons(f => f === file ? changed : readNativeFile(f)).some(issue => issue.startsWith(`${file}:`) && issue.includes('原生 button')));
});
test('API key stays a masked local value and is cleared before saving', () => {
  let h, submitted;
  h = mountLoginImport('LoginApiSettings.jsx', { draft: { kind: 'custom', name: 'Sample', api: 'openai-completions', baseUrl: 'https://example.test', model: 'sample', input: ['text'], contextWindow: '' }, models: [], errors: {}, onSet() {}, onProbe() {}, onSave(value) { submitted = value; assert.equal(h.nodes(h.render()).find(n => n.props['aria-label'] === 'API key').props.value, ''); } });
  let tree = h.render(), field = h.nodes(tree).find(n => n.props['aria-label'] === 'API key');
  assert.equal(field.props.type, 'password'); assert.equal(field.props.autoComplete, 'off'); assert.equal(field.props.spellCheck, false);
  field.props.onChange({ target: { value: 'sample-key-not-real' } }); tree = h.render();
  assert.doesNotMatch(renderToStaticMarkup(tree).replace(/<[^>]*>/g, ''), /sample-key-not-real/);
  h.nodes(tree).find(n => n.type === 'button' && n.props.className.includes('login-api-save')).props.onClick(); assert.equal(submitted, 'sample-key-not-real'); h.close();
});
