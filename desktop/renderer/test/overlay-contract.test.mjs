import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cssRules, migratedStyles, checkStyles } from './theme-contract.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const dialogs = ['LoginDialog.jsx', 'ImportDialog.jsx', 'RenameDialog.jsx', 'ArchiveDialog.jsx', 'board/ProjectCreateDialog.jsx', 'board/ProjectEditDialog.jsx', 'board/ProjectArchiveDialog.jsx', 'board/AskReplyDialog.jsx', 'AddDeviceDialog.jsx', 'DeviceKeyDialog.jsx', 'DeviceProviderDialog.jsx', 'DeviceProviderDeleteDialog.jsx', 'RestartBackendDialog.jsx', 'AgentConfirmDialog.jsx', 'ResidentServices.jsx', 'PhoneConfirmDialog.jsx', 'WindowSettings.jsx', 'AvatarEditor.jsx', 'TelegramPairingDialog.jsx', 'SidebarCreateDialog.jsx'];
const styles = ['src/dialog.css', 'src/confirm-dialog.css', 'src/context-menu.css'];

test('migrated dialog lifecycles and two native menus have one owner each', () => {
  for (const file of dialogs) {
    const source = read(`src/${file}`);
    assert.match(source, /import (?:Dialog|ConfirmDialog) from/);
    let lifecycle = source;
    if (file === 'AvatarEditor.jsx') {
      assert.equal((source.match(/useEffect\(\(\) => \(\) => image\?\.close\(\)/g) || []).length, 1, 'the current bitmap is released');
      assert.equal((source.match(/result\.image\?\.close\(\)/g) || []).length, 1, 'stale prepared bitmaps are released');
      assert.equal((source.match(/if \(signal\.aborted\) bitmap\.close\(\)/g) || []).length, 1, 'stale prefill bitmap is released');
      const preparation = read('src/avatarImage.js');
      assert.equal((preparation.match(/decoded\.close\(\)/g) || []).length, 1, 'the full bitmap is released after resizing');
      assert.equal((preparation.match(/decoded\?\.close\(\)/g) || []).length, 1, 'failed preparation releases the decoded bitmap');
      lifecycle = source.replace(/result\.image\?\.close\(\)|image\?\.close\(\)|if \(signal\.aborted\) bitmap\.close\(\)/g, '');
      assert.match(source, /closeButtonRef=\{closeButton\} initialFocusRef=\{closeButton\}/, 'avatar explicitly retains close-button focus');
    }
    assert.doesNotMatch(lifecycle, /<dialog\b|showModal|\.close\(|login-(?:primary|secondary|back|dialog)|profile-dialog/);
  }
  const editor = read('src/MeetingApprovalCard.jsx').split('export function MeetingRequestEditor')[1].split('export default function MeetingApprovalCard')[0];
  assert.match(editor, /<Dialog\b/); assert.doesNotMatch(editor, /showModal|\.close\(/);
  assert.match(read('src/Dialog.jsx'), /node\.showModal\(\)/);
  assert.match(read('src/Dialog.jsx'), /node\.close\(\)/);
  assert.match(read('src/Dialog.jsx'), /<CloseButton ref=\{closeButtonRef\}/);
  const main = read('src/main.jsx');
  assert.doesNotMatch(main, /modal-backdrop|className="modal"|dialog-close/);
  assert.match(main, /<SessionHistoryDialog[^\n]*returnFocusRef=\{historyReturn\}/);
  assert.match(read('src/SessionHistoryDialog.jsx'), /<Dialog[^\n]*title="会话记录"[^\n]*returnFocusRef=\{returnFocusRef\}/);
  assert.match(main, /ref=\{historyReturn\} className="conversation-menu-button" aria-label="会话菜单"/);
  assert.doesNotMatch(read('src/profile.css'), /\.profile-dialog|\.archive-dialog/);
  for (const file of ['src/style.css', 'src/live.css']) assert.doesNotMatch(read(file), /\.modal\b|\.dialog-close/);
  for (const file of ['WindowRow.jsx', 'GroupMemberMenu.jsx']) {
    const source = read(`src/${file}`);
    assert.match(source, /<ContextMenu\b/);
    assert.doesNotMatch(source, /showPopover|pointerdown|focusin|ArrowDown|Home.*End|<(?:div|nav|menu)\b[^>]*\brole="menu"/);
  }
  assert.match(read('src/ContextMenu.jsx'), /popover="manual"/);
  assert.doesNotMatch(read('src/profile.css'), /\.window-context-menu/);
});

test('login project creation reuses the board dialog as a native sibling and the selected device client', () => {
  const source = read('src/LoginDialog.jsx');
  assert.match(source, /import ProjectCreateDialog from '\.\/board\/ProjectCreateDialog\.jsx'/);
  assert.match(source, /<\/Dialog>\{state\.creatingProject && <ProjectCreateDialog[^\n]*api=\{flow\.client\.api\}/);
  assert.doesNotMatch(source, /\/api\/projects|project-create-form/);
});

test('the migrated overlay CSS is registered in full and every layer references a declared theme token', () => {
  const theme = read('src/theme.css');
  for (const file of styles) {
    const entry = migratedStyles.find(item => item.file === file);
    assert.deepEqual(entry, { file });
    assert.ok(checkStyles(migratedStyles, name => read(name) + (name === file ? '\n.probe{color:#123456}' : '')).some(issue => issue.startsWith(`${file}:`) && issue.includes('.probe color:#123456')));
    for (const rule of cssRules(read(file))) for (const match of rule.body.matchAll(/z-index\s*:\s*([^;]+)/g)) {
      const token = /^var\((--layer-[\w-]+)\)$/.exec(match[1].trim());
      assert.ok(token, `${file} ${rule.selectors.join(', ')} uses a theme layer`);
      assert.ok(theme.includes(`${token[1]}:`), `${token[1]} is declared`);
    }
  }
  for (const [file, selector] of [['src/dialog.css', '.ui-dialog'], ['src/dialog.css', '.ui-dialog::backdrop'], ['src/context-menu.css', '.ui-context-menu']]) {
    assert.match(cssRules(read(file)).find(rule => rule.selectors.includes(selector))?.body || '', /z-index\s*:\s*var\(--layer-/);
  }
  for (const file of ['Dialog.jsx', 'ConfirmDialog.jsx', 'ContextMenu.jsx']) {
    assert.doesNotMatch(read(`src/${file}`), /#[\da-f]{3,8}\b|\brgba?\(|\bhsla?\(/i, `${file}: inline colors cannot bypass theme CSS`);
    assert.doesNotMatch(read(`src/${file}`), /(?:\bzIndex\s*:|\.zIndex\s*=)\s*['"]?\d/, `${file}: inline layers cannot bypass theme CSS`);
  }
  assert.deepEqual(checkStyles(migratedStyles), []);
});
