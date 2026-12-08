export default function notifyLoginExpiries({ agents, seen, createNotification, focusMainWindow, onOpen }) {
  const expired = Object.entries(agents || {}).filter(([, agent]) => agent?.login?.needed && agent.login.since);
  const fresh = expired.filter(([id, agent]) => !seen.has(`${id}:${agent.login.since}`));
  for (const [id, agent] of fresh) seen.add(`${id}:${agent.login.since}`);
  if (!fresh.length) return null;
  const names = fresh.map(([id, agent]) => agent.displayName || id);
  let notification;
  try {
    notification = createNotification('Claude 登录过期', {
      body: `${fresh.length === 1 ? names[0] : names.join('、')} 要重新登录，消息先攒着`,
    });
  } catch {
    return null;
  }
  notification.onclick = () => {
    if (typeof focusMainWindow === 'function') focusMainWindow();
    else globalThis.window?.focus?.();
    onOpen(fresh[0][0]);
    notification.close?.();
  };
  return notification;
}
