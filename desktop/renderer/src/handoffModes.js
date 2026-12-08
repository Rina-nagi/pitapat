import { handoffModeUsesMemory } from './windowStatus.js';

export const handoffModes = [
  { value: 'work', label: '工作', description: '换窗时写一份工作交接，新窗口一打开就接着干活。', newSession: '会先写一份工作交接，再开新会话。' },
  { value: 'companion', label: '陪伴', description: '换窗时写一份压缩块，记着你们聊了什么、你的心情，新窗口还是那个 TA。', newSession: '会先写一份压缩块，再开新会话。' },
  { value: 'work-companion', label: '工作+陪伴', description: '压缩块照写、开窗就带；另外写一份工作交接，TA 要干活时自己去翻。', newSession: '会先写压缩块和工作交接，再开新会话。' },
];

export const defaultHandoffMode = workspace => handoffModes.some(mode => mode.value === workspace?.defaultCompactKind) ? workspace.defaultCompactKind : 'work';
export { handoffModeUsesMemory };
