const collectRenderedContrast = require('./rendered-contrast.cjs');

module.exports = async function inspectSidebarContrast(js, report, context) {
  const selectors = [
    ['workspace-empty', report.label === 'before' ? '.empty-workspace' : '.empty-workspace > [role=status]'], ['file-empty', '.side-panel-start > [role=status] p'], ['browser-empty', '.browser-start > [role=status] p'],
    ['thread', '.window-side-thread'], ['collected', '.window-row.is-collected .window-side-thread'], ['tooltip', '.ui-tooltip:popover-open'], ['approval', '.window-approval-badge'],
    ['expiry', '.login-expiry-banner strong,.login-expiry-banner small,.login-expiry-banner p,.login-expiry-help'],
  ];
  const contrasts = await js('(' + collectRenderedContrast.toString() + ')(' + JSON.stringify(selectors) + ')');
  const failed = contrasts.filter(item => item.ratio < 4.5);
  report.contrasts.push({ context, contrasts });
  if (report.label === 'after' && failed.length) throw Error(context + ': rendered-sidebar-contrast: ' + JSON.stringify(failed));
};
