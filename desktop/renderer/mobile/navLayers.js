// 手机页的「层」：从 MobileApp 的状态组合折出当前层栈（底→顶），空栈 = 最外层（列表）。
// 层栈由 MobileApp 的窗口、群、Dashboard、看板详情/回复、文件、窗口设置与工作区设置状态组成。
// 从设备页进窗口（openHistory）时 dashboardView 保持 'device'，所以窗口的下面依次是 dash-sub、dash——层数要算全，历史条目才推得对。
// 看板的功能地图和线详情能互相点进去，按打开的先后记在 boardPath 里，不按固定顺序折。
// 从首页 project 直接进看板（boardFrom）时底下没有 Dashboard 和看板列表两层，退掉最后一页就回 project。
// 底栏页签互切、窗口内「对话↔终端看板」不算层，不进这份模型。
// 首页搜索垫在最底下：从搜索结果点进去的窗口、群压在它上面，退回来还是那一页结果。对话里搜压在窗口上面，先收起它才离开窗口。
export function layerStack({ searchOpen = false, findOpen = false, selected = null, groupView = null, dashboardView = null, boardPath = [], boardAsk, boardOrder, boardFrom = null, filesVisible = false, settingsOpen = false, workspaceSettings = null } = {}) {
  const stack = [];
  if (searchOpen) stack.push('search');
  if (dashboardView && !boardFrom) stack.push('dash');
  if (dashboardView && dashboardView !== 'home' && !boardFrom) stack.push('dash-sub');
  if (dashboardView === 'work') stack.push(...boardPath.map(entry => `board-${entry.kind}`));
  if (dashboardView === 'work' && boardAsk) stack.push('board-reply');
  if (dashboardView === 'work' && boardOrder) stack.push('board-order');
  if (selected) stack.push('window');
  else if (!dashboardView && groupView) stack.push('group');
  if (selected && findOpen) stack.push('find');
  if (filesVisible) stack.push('files');
  if (settingsOpen) stack.push('settings');
  if (workspaceSettings) stack.push('workspace-settings');
  return stack;
}

// 每一层的上一层（把那一层从视图状态里关掉）。list 没有上一层。
export function closeView(view, top) {
  if (top === 'workspace-settings') return { ...view, workspaceSettings: null };
  if (top === 'settings') return { ...view, settingsOpen: false };
  if (top === 'files') return { ...view, filesVisible: false };
  if (top === 'find') return { ...view, findOpen: false };
  if (top === 'search') return { ...view, searchOpen: false };
  if (top === 'window') return { ...view, selected: null };
  if (top === 'group') return { ...view, groupView: null };
  if (top === 'board-order') return { ...view, boardOrder: null };
  if (top === 'board-reply') return { ...view, boardAsk: null };
  if ((top === 'board-thread' || top === 'board-map') && view.boardFrom && view.boardPath.length === 1) return { ...view, boardPath: [], boardFrom: null, dashboardView: null };
  if (top === 'board-thread' || top === 'board-map') return { ...view, boardPath: view.boardPath.slice(0, -1) };
  if (top === 'dash-sub') return { ...view, dashboardView: 'home' };
  if (top === 'dash') return { ...view, dashboardView: null };
  return view;
}
