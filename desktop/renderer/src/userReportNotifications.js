export default function startUserReportNotifications({ client, getAgents, onOpen, onOpenOrder, onError, createNotification }) {
  if (client.device()?.kind !== 'local') return;
  const seen = new Map(), active = new Map();
  let initialized = false, disposed = false, pending = null;
  const close = id => {
    const entry = active.get(id);
    active.delete(id);
    entry?.notification.close();
  };
  const apply = notifications => {
    const ids = new Set(notifications.map(item => item.id));
    for (const [id, entry] of active) if (entry.kind === 'approval' && !ids.has(id)) close(id);
    for (const item of notifications) {
      const previous = seen.get(item.id);
      seen.set(item.id, item.revision);
      if (item.closed) { close(item.id); continue; }
      if (!initialized && !item.orderId) continue;
      if (previous !== undefined && (item.kind !== 'approval' || item.revision <= previous || !active.has(item.id))) continue;
      close(item.id);
      let notification;
      try {
        notification = createNotification(item.title, { body: item.body, tag: item.id, ...(previous !== undefined ? { silent: true } : {}) });
      } catch { continue; }
      active.set(item.id, { kind: item.kind, notification });
      notification.onclick = () => {
        if (disposed || active.get(item.id)?.notification !== notification) return;
        if (typeof client.bridge?.focusMainWindow === 'function') client.bridge.focusMainWindow();
        else globalThis.window?.focus?.();
        if (item.orderId) onOpenOrder(item.orderId);
        else if (item.windowId && Object.hasOwn(getAgents(), item.windowId)) onOpen(item.windowId);
        close(item.id);
      };
      notification.onclose = () => { if (active.get(item.id)?.notification === notification) active.delete(item.id); };
    }
    initialized = true;
  };
  const read = async () => {
    if (disposed || pending || client.device()?.kind !== 'local' || client.device()?.state !== 'ready') return;
    const request = new AbortController(); pending = request;
    try {
      const data = await client.api('/api/user-notifications', { cache: 'no-store', signal: request.signal });
      if (disposed || pending !== request || request.signal.aborted) return;
      if (!Array.isArray(data.notifications) || data.notifications.some(item => !item || typeof item.id !== 'string' || !['report', 'approval'].includes(item.kind) || typeof item.title !== 'string' || typeof item.body !== 'string' || typeof item.closed !== 'boolean' || !Number.isInteger(item.revision) || (item.windowId !== null && typeof item.windowId !== 'string') || (item.orderId !== undefined && (typeof item.orderId !== 'string' || !item.orderId)))) throw new Error('通知暂时读不到，请稍后重试。');
      apply(data.notifications);
    } catch (error) {
      if (!disposed && pending === request && !request.signal.aborted) onError(error.message);
    } finally { if (pending === request) pending = null; }
  };
  const unsubscribe = client.subscribe(() => {
    pending?.abort(); pending = null;
    void read();
  });
  const timer = setInterval(read, 5000);
  void read();
  return () => {
    disposed = true; clearInterval(timer); unsubscribe(); pending?.abort(); pending = null;
    for (const id of active.keys()) close(id);
  };
}
