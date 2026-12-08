import { useEffect, useRef, useState } from 'react';
import { agentActions } from './deviceStatus.js';
import { sessionChangeLocked } from './windowStatus.js';

const actionStates = new WeakMap();
function actionState(client) {
  if (!actionStates.has(client)) actionStates.set(client, { pending: new Set(), restarting: false, listeners: new Set() });
  return actionStates.get(client);
}
const actionReasons = { 'already-running': '它的进程本来就在', 'already-starting': '它正在起来', restarting: '它正在重启，起来了就好' };

export default function useDeviceActions(client, value) {
  const [actions] = useState(() => actionState(client)), [pending, setPending] = useState(() => new Set(actions.pending));
  const [restarting, setRestarting] = useState(actions.restarting), [confirmRestart, setConfirmRestart] = useState(false), [tailRefresh, setTailRefresh] = useState(0);
  const current = useRef(value), mounted = useRef(false);
  current.current = value;
  useEffect(() => { if (!value.connected) setConfirmRestart(false); }, [value.connected]);
  useEffect(() => {
    mounted.current = true;
    const update = reply => {
      setPending(new Set(actions.pending)); setRestarting(actions.restarting);
      if (reply?.backend && current.current.active) {
        if (reply.text) current.current.setNotice?.(reply.text);
        if (current.current.recovery && ['error', 'backend_down'].includes(client.device()?.state)) setTailRefresh(value => value + 1);
      }
    };
    actions.listeners.add(update); update();
    return () => { mounted.current = false; actions.listeners.delete(update); };
  }, [actions]);
  const onAction = async (id, action) => {
    const value = current.current, room = value.rooms[id];
    if (!mounted.current || !value.connected || client.device()?.state !== 'ready' || actions.pending.has(id) || !agentActions(value.agents[id], value.canRestart).includes(action)) return;
    if (action !== 'abort' && sessionChangeLocked(room)) return;
    if (action === 'abort' && !value.abort) return;
    actions.pending.add(id); actions.listeners.forEach(fn => fn());
    const revision = client.revision();
    const notify = text => { if (mounted.current && current.current.connected && current.current.agents[id] && revision === client.revision()) current.current.setNotice?.(text); };
    try {
      if (action === 'abort') await value.abort(id);
      else {
        const result = await client.api(`/api/agent/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
        if (result.ok) notify(action === 'wake' ? '正在叫它起来' : result.interrupted ? '已重启，正在跑的那一轮被打断了' : '已重启');
        else notify(actionReasons[result.reason] || result.reason || '请求没有完成，请稍后重试。');
      }
    } catch (error) {
      notify(error.status === 409 ? '这只小机每一轮现起进程，没有能重启的' : error.message || '请求没有完成，请稍后重试。');
    } finally { actions.pending.delete(id); actions.listeners.forEach(fn => fn()); }
  };
  const restartBackend = async () => {
    const device = client.device(), value = current.current;
    if (!mounted.current || !value.active || !value.visible || actions.restarting || !device || !(device.state === 'ready' || (device.kind === 'ssh' && device.state === 'backend_down') || (device.kind === 'local' && ['error', 'backend_down'].includes(device.state))) || !client.bridge?.restartBackend) return;
    setConfirmRestart(false); actions.restarting = true; actions.listeners.forEach(fn => fn());
    let reply = '';
    try {
      const result = await client.bridge.restartBackend(client.deviceId);
      if (device.kind === 'ssh') reply = result.ok ? '已经让那台重启后台了，起来以后这一页会自己接上。' : result.reason === 'not_a_service' ? '那台的后台不是装成服务起的，这里重启不了。可以开个终端自己看看。' : result.reason === 'already_restarting' ? '上一次重启还没回话，等一下。' : result.reason === 'restart_failed' ? `重启没成功：${result.detail}` : '重启没成功，请稍后再试。';
    } catch (error) {
      reply = error.code === 'device_offline' ? '那台设备没连上。' : error.code === 'unknown_device' ? '那台设备已不在清单里。' : error.message || '重启没成功，请稍后再试。';
    } finally {
      actions.restarting = false; actions.listeners.forEach(fn => fn({ backend: true, text: reply }));
    }
  };
  const requestRestart = () => {
    if (!current.current.active || !current.current.visible || actions.restarting || !client.bridge?.restartBackend) return;
    if (client.device()?.kind === 'ssh' && client.device()?.state === 'ready') setConfirmRestart(true);
    else restartBackend();
  };
  return { pending, restarting, confirmRestart, setConfirmRestart, tailRefresh, onAction, restartBackend, requestRestart };
}
