import { useCallback, useEffect, useRef, useState } from 'react';
import startUserReportNotifications from './userReportNotifications.js';

export default function useOrderNotifications({ client, agents, onOpen, onError, onReveal }) {
  const [request, setRequest] = useState(null), context = useRef(null);
  const consume = useCallback(opened => setRequest(current => current === opened ? null : current), []);
  context.current = { agents, onOpen, onError, onReveal };
  useEffect(() => {
    if (typeof Notification !== 'function') return;
    return startUserReportNotifications({ client, getAgents: () => context.current.agents,
      onOpen: id => context.current.onOpen(id), onError: message => context.current.onError(message),
      onOpenOrder: id => { setRequest({ id }); context.current.onReveal(); },
      createNotification: (title, options) => new Notification(title, options) });
  }, [client]);
  return { request, consume };
}
