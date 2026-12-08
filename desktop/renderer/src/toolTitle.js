export default function toolTitle({ name, display }) {
  const fallback = name || 'Tool';
  if (!display || typeof display !== 'object' || Array.isArray(display)) return fallback;
  if (typeof display.note === 'string' && display.note.length) return display.note;
  const file = typeof display.file === 'string' && display.file ? ` ${display.file}` : '文件';
  switch (display.action) {
    case 'read': return `在读${file}`;
    case 'edit': return `在改${file}`;
    case 'write': return `在写${file}`;
    case 'run': return '在跑一条命令';
    case 'search': return '在找文件';
    case 'fetch': return '在读网页';
    case 'web': return '在网上搜';
    default: return fallback;
  }
}
