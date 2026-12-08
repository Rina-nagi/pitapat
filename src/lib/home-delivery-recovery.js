function recoverHomeDelivery({ item, sideRouter, manager, divertTarget, say }) {
  if (!sideRouter) return false;
  const {
    id: _id,
    kind,
    windowId,
    target,
    receiptTarget,
    queuedAt: _queuedAt,
    diverting: _diverting,
    divertMethod,
    deliveryFailure: _deliveryFailure,
    opening: _opening,
    ...message
  } = item;
  if (kind === 'dm') message.target = receiptTarget || target;
  const record = { kind, message, recovered: true, ...(item.queuedAt ? { recoveredAt: item.queuedAt } : {}) };
  const source = manager.get(windowId);
  if (!source) return false;
  const enqueue = divertTarget(record, item.id, windowId);
  if (!divertMethod) {
    if (!sideRouter.failMessage) return false;
    void sideRouter.failMessage(
      { record, enqueue, homeDelivery: true },
      {
        attempts: 1,
        workspace: source.workspace,
        sourceId: windowId,
        error: { code: 'legacy_recipient_role' },
      },
    ).catch((error) => say(
      'warn',
      `分窗恢复失败处理异常（${error?.name || 'Error'}）`,
      { agent: windowId, kind: 'home-delivery' },
    ));
    return true;
  }
  return !!sideRouter[divertMethod]?.(record, windowId, () => enqueue);
}

module.exports = recoverHomeDelivery;
