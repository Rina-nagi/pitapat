import usage from './guides/usage.md?raw';
import faq from './guides/faq.md?raw';
import move from './guides/move.md?raw';

export const userGuides = [
  { id: 'usage', name: '使用指南.md', markdown: usage },
  { id: 'faq', name: '常见问题.md', markdown: faq },
  { id: 'move', name: '从别的工具搬过来.md', markdown: move },
];
