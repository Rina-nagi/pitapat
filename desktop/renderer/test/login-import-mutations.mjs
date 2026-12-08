import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlScopes } from './control-scope.mjs';
import { insertNativeButton } from './native-button-fixture.mjs';
const root = fileURLToPath(new URL('../../..', import.meta.url)), renderer = path.join(root, 'desktop/renderer'), output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Expected absolute report directory');
mkdirSync(output, { recursive: true });
const cases = [];
const add = (name, file, old, next, suite, pattern) => cases.push({ name, file, old, change: source => source.replace(old, next), suite, pattern });
const registrySuite = 'controls-migration.test.mjs', registryPattern = 'only migrated control scopes';
for (const [i, scope] of controlScopes.filter(s => /src\/(?:LoginDialog|LoginApiSettings|LoginPrompt|LoginProviderChoices|LoginNotification|ImportDialog)\.jsx$/.test(s.file)).entries()) cases.push({ name: 'native-button-' + i, file: scope.file, old: scope.start, change: source => insertNativeButton(source, scope.start), suite: registrySuite, pattern: '原生按钮统一门' });
add('bad-control-marker', 'test/control-scope.mjs', "start: '<Field id=\"login-window-name\"',", "start: '<Field id=\"missing-login-name\"',", registrySuite, registryPattern);
add('native-input', 'src/LoginApiSettings.jsx', '  return <div className="login-api-settings">', '  return <div className="login-api-settings"><input />', registrySuite, registryPattern);
add('native-select', 'src/ImportDialog.jsx', '{state.step === 3 && <>', '{state.step === 3 && <><select />', registrySuite, registryPattern);
for (const file of ['LoginDialog', 'ImportDialog']) add('native-shell-' + file, `src/${file}.jsx`, '  return <Dialog', '  flow.showModal(); return <dialog', 'overlay-contract.test.mjs', 'migrated dialog lifecycles');
add('old-import-button', 'src/ImportDialog.jsx', '<p className="login-preview-note">', '<p className="login-primary">', 'overlay-contract.test.mjs', 'migrated dialog lifecycles');
const life = 'login-import-lifecycle.test.mjs';
add('connect', 'src/LoginDialog.jsx', '    flow.connect();', '', life, 'login lifecycle idle × mount');
add('login-dispose', 'src/LoginDialog.jsx', 'return () => flow.dispose();', 'return () => {};', life, 'login lifecycle idle × unmount');
add('import-dispose', 'src/ImportDialog.jsx', 'useEffect(() => () => flow.dispose(), [flow]);', 'useEffect(() => () => {}, [flow]);', life, 'import lifecycle idle × unmount');
add('login-close-disabled', 'src/LoginDialog.jsx', 'closeDisabled={state.cancelling && !state.disconnected}', '', life, 'login lifecycle cancelling × cross');
add('import-close-disabled', 'src/ImportDialog.jsx', 'closeDisabled={!!state.busy && !state.compression}', '', life, 'import lifecycle busy × cross');
add('beforeunload', 'src/ImportDialog.jsx', "    window.addEventListener('beforeunload', preventWindowClose);", '', life, 'import lifecycle compression × beforeunload');
add('login-word', 'src/LoginDialog.jsx', 'size={12} />返回</Button>', 'size={12} />Back</Button>', life, 'actions stay in the shared footer');
add('import-word', 'src/ImportDialog.jsx', 'size={12} />Back</Button>', 'size={12} />返回</Button>', life, 'actions stay in the shared footer');
add('device-footer', 'src/LoginDevices.jsx', '})}</div></>;', '})}</div><footer>继续</footer></>;', 'login-import-contract.test.mjs', 'old shells, native control');
for (const [name, file, selector, declaration] of [['login-color', 'src/login.css', '.login-option{', 'color:#123456;'], ['import-font', 'src/import.css', '.import-compression{', 'font-size:10px;'], ['borrowed-heading', 'src/login.css', '.login-body h2{', 'color:#123456;']]) add(name, file, selector, selector + declaration, 'login-import-contract.test.mjs', 'stylesheet registry');
add('bad-selector', 'test/theme-contract.mjs', "{ file: 'src/login.css', colors: 'all', fonts: 'all' }", "{ file: 'src/login.css', colors: 'all', fonts: 'all', exceptions: [{ selector: '.missing-login-selector', property: 'color', value: '#123456', reason: '读取失败对照。' }] }", 'overlay-contract.test.mjs', 'migrated overlay CSS');
add('focus', 'src/LoginDialog.jsx', 'initialFocusRef={closeButton}', '', 'login-import-render.test.mjs', 'measured text');
add('aux-role', 'src/login.css', '.login-option small{display:block;font:var(--font-aux)/var(--line-aux) var(--ui);', '.login-option small{display:block;', 'login-import-render.test.mjs', 'measured text');
add('disabled-style', 'src/login.css', '.login-preview-note{margin:var(--space-2)', '.login-shell .ui-button:disabled{opacity:.3}\n.login-preview-note{margin:var(--space-2)', 'login-import-render.test.mjs', 'measured text');
add('device-selection-reset', 'src/LoginDialog.jsx', "setSelectedDevice(''); setPickDevice(false);", 'setPickDevice(false);', 'device-login.test.mjs', 'device picker reentry clears');
add('prompt-autocomplete', 'src/LoginPrompt.jsx', 'autoComplete="off" spellCheck={false}', 'spellCheck={false}', 'login-flow.test.mjs', 'typed secret stays in password');
add('history-contrast', 'test/login-import-driver.cjs', '.login-option:not(:disabled) small', '.login-option:not(:disabled):not(.session-history-list .login-option) small', 'login-import-render.test.mjs', 'measured text');
add('placeholder-opacity', 'src/login.css', '.login-preview-note{margin:var(--space-2)', '.login-shell input::placeholder{opacity:.99}\n.login-preview-note{margin:var(--space-2)', 'login-import-render.test.mjs', 'measured text');
add('import-list-height', 'src/import.css', `.import-dialog .ui-dialog-body:has(.import-conversations){display:flex;flex-direction:column}
.import-dialog .ui-dialog-body:has(.import-conversations)>:not(.login-body){flex-shrink:0}
.import-dialog .login-body:has(>.import-conversations){display:flex;flex-direction:column;min-height:0}
.import-dialog .login-body:has(>.import-conversations)>:not(.import-conversations){flex-shrink:0}
.import-dialog .login-body:has(>.import-conversations)>.import-example{align-self:flex-start}
.import-dialog .login-body:has(>.import-conversations)>h2{margin-bottom:0}
`, '', 'login-import-render.test.mjs', 'measured text');
const summaries = [];
for (const row of cases) {
  const file = path.join(renderer, row.file), original = readFileSync(file, 'utf8');
  if (original.split(row.old).length !== 2) throw Error(row.name + ' mutation anchor not unique');
  let run;
  try {
    writeFileSync(file, row.change(original));
    run = spawnSync(process.execPath, ['--test', '--test-name-pattern=' + row.pattern, path.join(renderer, 'test', row.suite)], { cwd: root, env: process.env, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
    const log = run.stdout + run.stderr; writeFileSync(path.join(output, row.name + '.log'), log);
    if (run.error) throw run.error;
    const failures = log.split('\n').filter(line => /^✖|^not ok/.test(line));
    if (run.status === 0 || !failures.some(line => new RegExp(row.pattern).test(line))) throw Error(row.name + ': expected named assertion did not fail');
    summaries.push({ name: row.name, file: row.file, failures }); console.log('EXPECTED RED ' + row.name + ': ' + failures[0]);
  } finally { writeFileSync(file, original); if (readFileSync(file, 'utf8') !== original) throw Error(row.name + ': restoration differs'); }
}
writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summaries, null, 2));
console.log(`PASS ${summaries.length} real-file mutations, each restored`);
