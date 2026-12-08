const collectRenderedContrast = require('./rendered-contrast.cjs');

module.exports = async function inspectRemainingDialogContrast(js, report, context) {
  const selectors = [
    ['title', 'dialog[open].ui-dialog:not(.window-settings) .ui-dialog-heading h2'],
    ['selected tab', 'dialog[open].window-settings [role=tab][aria-selected=true]'],
    ['action', 'dialog[open].ui-dialog .ui-dialog-actions button:not(:disabled),dialog[open] .telegram-connect:not(:disabled),dialog[open] .telegram-disconnect:not(:disabled)'],
    ['body', 'dialog[open].ui-dialog .ui-dialog-body>p,dialog[open].ui-dialog .login-body h2,dialog[open].ui-dialog .login-body>p'],
    ['avatar', 'dialog[open] .avatar-crop-placeholder,dialog[open] .avatar-zoom'],
    ['telegram', 'dialog[open] .telegram-status,dialog[open] .telegram-form label,dialog[open] .telegram-form input,dialog[open] .telegram-link,dialog[open] .telegram-connected strong,dialog[open] .telegram-connected p'],
    ['device', 'dialog[open].device-key-dialog h3,dialog[open] .device-provider-blocked-list li,dialog[open] .device-provider-delete-safe,dialog[open] .device-connect-progress li,dialog[open] .device-read-counts'],
    ['create', 'dialog[open].sidebar-create-dialog label,dialog[open].sidebar-create-dialog :is(.create-note,[role=status]),dialog[open].sidebar-create-dialog legend'],
  ];
  const contrasts = await js('(' + collectRenderedContrast.toString() + ')(' + JSON.stringify(selectors) + ')');
  report.contrasts.push({ context, contrasts });
};
