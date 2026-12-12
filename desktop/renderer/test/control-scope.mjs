import { readFileSync } from 'node:fs';

export const controlComponents = [
  { name: 'Button', marker: 'button', file: 'src/Button.jsx' },
  { name: 'IconButton', marker: 'icon-button', file: 'src/IconButton.jsx' },
  { name: 'Switch', marker: 'switch', file: 'src/Switch.jsx' },
  { name: 'SegmentedControl', marker: 'segmented', file: 'src/SegmentedControl.jsx' },
  { name: 'Field', marker: 'field', file: 'src/Field.jsx' },
];
export const controlScopes = [
  { file: 'src/BrainFavoritePicker.jsx', start: '  return <div', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/BrainFavorites.jsx', start: '  return <section', end: '\n}', required: ['Button', 'IconButton'] },
  { file: 'src/DeliveryFlowFields.jsx', start: '  return <div', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/DeliveryFlowSettings.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/DeliveryFlowProjectDialog.jsx', start: '  return <Dialog', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/OrderDeliveryFlow.jsx', start: '  return <div', end: '\n}', required: ['Button'] },
  { file: 'src/OrderReviewActions.jsx', start: '  return <section className="order-review" aria-label=', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/InspectorOrders.jsx', start: '  return <div className="board-view">', end: '\n}', required: ['Button', 'Field', 'IconButton'] },
  { file: 'mobile/MobileReviewOrders.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'mobile/MobileOrderDetail.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/OnboardingDocs.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/OnboardingBuild.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/OnboardingGuide.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/WorkspaceDocs.jsx', start: '  return <section className="workspace-docs"', end: '\n}', required: ['Button'] },
  { file: 'src/WorkspaceDocEditor.jsx', start: '  return <>', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/WorkspaceDocPicker.jsx', start: '  return <Dialog', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/WorkspaceConversationRelay.jsx', start: '  return <section', end: '\n}', required: ['Switch'] },
  { file: 'src/WorkspaceCrossDeviceRelay.jsx', start: '  return <div', end: '\n}', required: ['Switch'] },
  { file: 'src/WorkspaceSideLimit.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/WorkspaceSettingsDialog.jsx', start: '  return <>', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/GlobalSettingsPage.jsx', start: '  return <div', end: '\n}', required: ['Button', 'Field'], unchanged: '<input type="checkbox" checked={crew.profileSynced === true} disabled={syncBusy || typeof crew.profileSynced !== \'boolean\'} onChange={event => { if (event.target.checked) { setSyncError(\'\'); setSyncConfirm(true); } else saveSync(false); }} />' },
  { file: 'src/ArchivedWorkspaces.jsx', start: '  return <section', end: '\n}', required: ['Button'] },
  { file: 'src/board/BoardThreadActions.jsx', start: '      <Button variant="primary" size="compact" disabled={!selected || busy} onClick={existing', end: '\n    </div>', required: ['Button'] },
  { file: 'src/LoginDialog.jsx', start: '<div className="login-opening">', end: '</div>}', required: ['SegmentedControl', 'Button', 'Field'] },
  { file: 'src/LoginDialog.jsx', start: '<Button className="login-opening-next"', end: '</Button>', required: ['Button'] },
  { file: 'src/LoginDialog.jsx', start: '    actions={', end: '</>}>', required: ['Button'] },
  { file: 'src/LoginDialog.jsx', start: '{state.conflictId && <Button', end: '</Button>}', required: ['Button'] },
  { file: 'src/LoginDialog.jsx', start: '<Field id="login-window-name"', end: '/>', required: ['Field'] },
  { file: 'src/LoginDialog.jsx', start: '<div className="login-launch">', end: '\n        </div>', required: ['Field', 'IconButton'] },
  { file: 'src/LoginApiSettings.jsx', start: '  return <div className="login-api-settings">', end: '\n}', required: ['Field', 'Button'] },
  { file: 'src/MagpieModelChoice.jsx', start: '  return <div', end: '\n}', required: ['Field', 'Button'] },
  { file: 'src/LoginPrompt.jsx', start: '  return <form', end: '</form>', required: ['Field', 'Button'] },
  { file: 'src/LoginProviderChoices.jsx', start: '<div>{status.usable &&', end: '</div>', required: ['Button'] },
  { file: 'src/LoginProviderChoices.jsx', start: '<Field aria-label={loginCopy.filterProviders}', end: '/>', required: ['Field'] },
  { file: 'src/LoginNotification.jsx', start: '<Button onClick={copy}', end: '</Button>', required: ['Button'] },
  { file: 'src/ImportDialog.jsx', start: '    actions={', end: '</>}>', required: ['Button'] },
  { file: 'src/ImportDialog.jsx', start: '<section className="import-close-confirm"', end: '</section>', required: ['Button'] },
  { file: 'src/ImportDialog.jsx', start: '<div className="import-file-box">', end: '</div>', required: ['Button'] },
  { file: 'src/ImportDialog.jsx', start: '{state.step === 3 && <>', end: '\n    </div>', required: ['Button'], allowedNative: ['input'] },
  { file: 'src/DevicePage.jsx', start: '<div className="device-backend-actions">', end: '</div>', required: ['Button'] },
  { file: 'src/DeviceAgents.jsx', start: '    const controls =', end: '</>;', required: ['Button'] },
  { file: 'src/DeviceKeys.jsx', start: '<span className="device-keys-actions">', end: '</span>', required: ['Button'] },
  { file: 'src/DeviceLogs.jsx', start: '<div className="device-log-filters">', end: '</div>', required: ['Field'], allowedNative: ['input'] },
  { file: 'src/ResidentServices.jsx', start: '<div className="resident-services-heading">', end: '</Button></div>', required: ['Button'] },
  { file: 'src/ResidentServices.jsx', start: '<div className="resident-service-actions">', end: '</div>', required: ['Button'] },
  { file: 'src/ResidentServices.jsx', start: '<SegmentedControl className="resident-service-log-tabs">', end: '</SegmentedControl>', required: ['SegmentedControl', 'Button'] },
  { file: 'src/PhonePage.jsx', start: '  return <section className="phone-page"', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/PhoneOffer.jsx', start: '  return <section className="phone-section phone-offer"', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/TelegramPairingDialog.jsx', start: '<label>Telegram Bot Token', end: '</label>', required: ['Field'] },
  { file: 'src/DesktopSidebar.jsx', start: '<SegmentedControl className="tabs"', end: '</SegmentedControl>', required: ['SegmentedControl', 'Button'] },
  { file: 'src/DesktopSidebar.jsx', start: '<IconButton className="sidebar-add"', end: '</IconButton>', required: ['IconButton'] },
  { file: 'src/CollectedSideWindows.jsx', start: '  return <section className="collected-side-windows"', end: '</section>', required: ['Button'] },
  { file: 'src/DeviceSidebarSection.jsx', start: '<IconButton className="sidebar-device-toggle"', end: '</IconButton>', required: ['IconButton'] },
  { file: 'src/LoginExpiryBanner.jsx', start: '  return <section className=', end: '</section>', required: ['Button'] },
  { file: 'src/WindowEnvSettings.jsx', start: '  return <fieldset', end: '\n}', required: ['Button'] },
  { file: 'src/NameValueRow.jsx', start: '  return <div', end: '\n}', required: ['Button', 'IconButton', 'Field'] },
  { file: 'src/WindowSettings.jsx', start: '  return <Dialog', end: '\n}', required: ['Button', 'Switch', 'Field'] },
  { file: 'src/ModelSelector.jsx', start: '  return <div', end: '\n}', required: ['Button', 'Field'] },
  { file: 'src/ApprovalCard.jsx', start: '<div className="approval-actions">', end: '</div>', required: ['Button'] },
  { file: 'src/MeetingApprovalCard.jsx', start: '<div className="meeting-request-actions approval-actions">', end: '</div>', required: ['Button'] },
  { file: 'src/AddDeviceDialog.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/DeviceKeyDialog.jsx', start: 'actions={', end: '{loginCopy.swapDismiss}</Button>}', required: ['Button'] },
  { file: 'src/DeviceKeyDialog.jsx', start: '{state.conflictId ?', end: ': state.disconnected', required: ['Button'] },
  { file: 'src/DeviceProviderDeleteDialog.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/DeviceProviderDeleteDialog.jsx', start: '<ul className="device-provider-blocked-list">', end: '</ul>', required: ['Button'] },
  { file: 'src/RestartBackendDialog.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/ResidentServices.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/PhoneConfirmDialog.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/AvatarEditor.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/TelegramPairingDialog.jsx', start: '<Button className="telegram-disconnect"', end: '</Button>', required: ['Button'] },
  { file: 'src/TelegramPairingDialog.jsx', start: '<Button type="submit" variant="primary" className="telegram-connect"', end: '</Button>', required: ['Button'] },
  { file: 'src/SidebarCreateDialog.jsx', start: 'actions={', end: '</>}', required: ['Button'] },
  { file: 'src/DeviceConnectionStatus.jsx', start: '<span className="device-retry">', end: '{error &&', required: ['Button'] },
  { file: 'src/main.jsx', start: '<div className="workspace-actions">', end: '</div>', required: ['IconButton'] },
  { file: 'src/BrowserPanel.jsx', start: '<form className="browser-addressbar"', end: '</form>', required: ['IconButton'], allowedNative: ['input'] },
  { file: 'src/MobileIconButton.jsx', start: '  return <span', end: '\n}', required: ['IconButton'] },
  { file: 'src/FilePreviewMode.jsx', start: '  return <Tooltip', end: '</IconButton>', required: ['IconButton'] },
];
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const once = (source, token, file) => {
  const at = source.indexOf(token);
  if (at < 0 || source.indexOf(token, at + token.length) >= 0) throw Error(`名单读坏：${file} 范围不存在或不唯一 ${token}`);
  return at;
};

export function checkControlScopes(scopes = controlScopes, components = controlComponents, readSource = read) {
  if (!scopes.length || !components.length) throw Error('名单读坏：控件或调用范围为空');
  const load = file => { try { return readSource(file); } catch { throw Error(`名单读坏：文件不存在 ${file}`); } };
  const names = new Set();
  for (const entry of components) {
    const source = load(entry.file);
    if (names.has(entry.name) || !source.includes(`export default function ${entry.name}(`) || !source.includes(`data-ui-control="${entry.marker}"`)) throw Error(`名单读坏：控件名称或标记不匹配 ${entry.file}`);
    names.add(entry.name);
  }
  const issues = [];
  for (const entry of scopes) {
    const source = load(entry.file), start = once(source, entry.start, entry.file);
    const end = source.indexOf(entry.end, start + entry.start.length);
    if (end < 0) throw Error(`名单读坏：${entry.file} 范围结尾不存在`);
    let block = source.slice(start, end + entry.end.length);
    if (!entry.required?.length || entry.required.some(name => !names.has(name) || !new RegExp(`<${name}\\b`).test(block))) throw Error(`名单读坏：${entry.file} 没找到登记控件`);
    if (entry.unchanged) { once(block, entry.unchanged, entry.file); block = block.replace(entry.unchanged, ''); }
    for (const match of block.matchAll(/<(input|select|textarea)\b/g)) {
      if (!entry.allowedNative?.includes(match[1])) issues.push(`${entry.file} 已迁移范围出现原生 ${match[1]}`);
    }
  }
  return issues;
}
