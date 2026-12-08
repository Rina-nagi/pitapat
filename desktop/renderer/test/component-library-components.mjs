import { controlComponents } from './control-scope.mjs';

export default [
  ...controlComponents.map(({ name, file }) => ({ name, file, exported: 'default' })),
  { name: 'TabList', file: 'src/TabList.jsx', exported: 'default' },
  { name: 'CloseButton', file: 'src/CloseButton.jsx', exported: 'default' },
  { name: 'CopyStatus', file: 'src/CopyStatus.jsx', exported: 'default' },
  { name: 'GroupCard', file: 'src/GroupCard.jsx', exported: 'default' },
  ...['Dialog', 'ConfirmDialog', 'ContextMenu'].map(name => ({ name, file: `src/${name}.jsx`, exported: 'default' })),
  ...['Stack', 'Row', 'Grid'].map(name => ({ name, file: 'src/Layouts.jsx', exported: name })),
  ...['LoadingState', 'EmptyState', 'ErrorState'].map(name => ({ name, file: 'src/StatusMessage.jsx', exported: name })),
];
