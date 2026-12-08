export const orderStates = { draft: '草稿', assigned: '待接单', in_progress: '进行中', submitted: '待审核', auditing: '审核中', rejected: '待修改', accepted: '已通过 · 等合并', pending_restart: '待上线', deployed: '已上线', verified: '已验证', closed: '已完成', paused: '已暂停', cancelled: '已取消', blocked: '阻塞中' };

export const orderStatusText = status => Object.hasOwn(orderStates, status) ? orderStates[status] : '状态未知';
