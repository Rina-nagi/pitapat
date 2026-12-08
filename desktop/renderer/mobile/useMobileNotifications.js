import { useEffect, useRef, useState } from 'react';
import { takeNotificationAsk, takeNotificationOrder, takeNotificationWindow, listenNotificationWindow } from './notificationWindow.js';

export async function askForNotification(api, id) {
  try {
    const payload = await api('/api/asks');
    return Array.isArray(payload?.asks) ? payload.asks.find(row => String(row.id) === String(id)) || null : null;
  } catch { return null; }
}

export default function useMobileNotifications({ homeCrew, crew, selected, archived, homeConnected, choose, navigate, setNotice, api }) {
  const [target, setTarget] = useState(null), context = useRef(null), latest = useRef(0);
  context.current = { choose, navigate, setNotice, api };
  const receive = (kind, id) => { latest.current += 1; setTarget({ kind, id, turn: latest.current }); };
  useEffect(() => {
    const windowTarget = id => receive('window', id);
    const orderTarget = id => receive('order', id);
    const askTarget = id => receive('ask', id);
    const stop = listenNotificationWindow(windowTarget, globalThis.window, orderTarget, askTarget);
    const order = takeNotificationOrder(), ask = !order && takeNotificationAsk(), window = !order && !ask && takeNotificationWindow();
    if (order) orderTarget(order);
    else if (ask) askTarget(ask);
    else if (window) windowTarget(window);
    return stop;
  }, []);
  useEffect(() => {
    if (!target || !homeConnected || !homeCrew.agentsReady) return;
    const actions = context.current, { turn } = target;
    setTarget(null);
    if (target.kind === 'ask') {
      void askForNotification(actions.api, target.id).then(ask => {
        if (turn !== latest.current) return;
        actions.choose(null); actions.navigate({ kind: 'ask', ask });
      });
      return;
    }
    actions.navigate(target.kind === 'order' ? { kind: 'order', id: target.id } : null);
    if (target.kind === 'order') actions.choose(null);
    else if (Object.hasOwn(homeCrew.agents, target.id)) actions.choose(target.id);
    else { actions.choose(null); actions.setNotice('那个窗口已经不在了，先回到小机列表'); }
  }, [target, homeConnected, homeCrew.agentsReady, homeCrew.agents]);
  useEffect(() => {
    if (target || archived || !selected || !crew.agentsReady || crew.transport !== 'ready' || Object.hasOwn(crew.agents, selected)) return;
    const actions = context.current;
    actions.navigate(null); actions.choose(null); actions.setNotice('那个窗口已经不在了，先回到小机列表');
  }, [target, archived, selected, crew.agentsReady, crew.transport, crew.agents]);
}
