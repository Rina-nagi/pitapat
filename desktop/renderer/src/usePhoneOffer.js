import { useEffect, useRef, useState } from 'react';
import { createPhoneOfferReads } from './phoneOfferReads.js';
import { phoneDoorState } from './usePhonePage.js';

const initial = () => ({ homeId: null, homePhones: null, homeServe: null, loading: true, readError: '', sendError: '', pending: false, selected: '', notice: '' });
const sendable = (state, serve) => !state.loading && !state.pending && !state.readError && serve?.state === 'ready' && state.homeServe?.state === 'ready' && state.homePhones?.some(phone => phone.id === state.selected);

export default function usePhoneOffer(client, devices, deviceClient, serve) {
  const [state, setState] = useState(initial), runtime = useRef(null), inputs = useRef(null);
  inputs.current = { devices, serve };
  useEffect(() => {
    if (client.device().kind === 'local') return;
    const s = { state: initial(), disposed: false, generation: 0, homeClient: null, sendController: null };
    const update = patch => { if (!s.disposed) { s.state = { ...s.state, ...patch }; setState(s.state); } };
    const request = (target, route, options) => target.api(route, { cache: 'no-store', ...options });
    const loadHome = () => {
      if (s.homeClient && !s.state.pending && s.state.homeId !== client.deviceId) return reads.readHome(s.homeClient);
    };
    const selectHome = home => {
      s.generation++;
      s.sendController?.abort();
      reads.selectHome(home);
    };
    const acceptHome = ({ failed, homePhones, homeServe }) => {
      if (failed) update({ homePhones: null, homeServe: null, loading: false, readError: '读不到家的手机或手机入口，请先去家那台的「手机」页检查。' });
      else update({ homePhones, homeServe, loading: false, readError: '', selected: homePhones.some(phone => phone.id === s.state.selected) ? s.state.selected : '' });
    };
    const chooseHome = value => {
      if (s.disposed) return;
      const local = inputs.current.devices.find(device => device.kind === 'local')?.id;
      const homeId = value.locked ? (value.locked.homeKind === 'external' ? local : null) : value.homeDeviceId ?? local;
      const home = homeId && deviceClient(homeId);
      if (homeId !== s.state.homeId || home !== s.homeClient || !home) {
        selectHome(home);
        update({ ...initial(), homeId: homeId || null });
      }
      s.homeClient = home;
      if (!home) { update({ loading: false, readError: '无法确定家是哪台设备，请先在全局设置里检查中枢。' }); return; }
      if (homeId === client.deviceId) { update({ loading: false, readError: '' }); return; }
      void loadHome();
    };
    const acceptHub = ({ value, failed }) => {
      if (failed) {
        selectHome(null); s.homeClient = null;
        update({ ...initial(), loading: false, readError: '读不到家的设置，请重新检查。' });
      } else chooseHome(value);
    };
    const reads = createPhoneOfferReads(client, { acceptHub, acceptHome, parseDoor: phoneDoorState });
    const select = value => {
      if (s.disposed || s.state.pending) return;
      update({ selected: s.state.homePhones?.some(phone => phone.id === value) ? value : '', sendError: '', notice: '' });
    };
    const send = async () => {
      const door = inputs.current.serve;
      if (s.disposed || s.state.homeId === client.deviceId || !sendable(s.state, door)) return;
      const generation = s.generation, home = s.homeClient, homeUrl = s.state.homeServe.url, targetUrl = door.url;
      const phone = s.state.homePhones.find(item => item.id === s.state.selected);
      const current = () => !s.disposed && generation === s.generation;
      const controller = new AbortController(); s.sendController = controller;
      const signal = controller.signal;
      update({ pending: true, sendError: '', notice: '' });
      try {
        const identity = await request(client, '/api/home-group', { signal });
        if (!current()) return;
        const pair = await request(client, '/api/phone/codes', { method: 'POST', signal, body: { origin: new URL(homeUrl).origin, name: phone.name, homePhoneId: phone.id } });
        if (!current()) return;
        if (inputs.current.serve?.state !== 'ready' || inputs.current.serve.url !== targetUrl) throw new Error('这台的手机入口已变化，请重新检查后再递卡。');
        await request(home, '/api/phone/offers', { method: 'POST', signal, body: {
          phoneId: phone.id, deviceName: client.device().name, url: new URL(targetUrl).origin,
          code: pair.code, expiresAt: pair.expiresAt, ...(identity.device === null ? {} : { residenceDevice: identity.device }),
        } });
        if (current()) update({ notice: `打开${phone.name}上的 Pitapat，点「连上」就好。` });
      } catch (error) {
        if (current()) update({ sendError: error.message || '没能把连接卡交给家，请重试。' });
      } finally {
        if (s.sendController === controller) s.sendController = null;
        if (current()) update({ pending: false });
      }
    };
    runtime.current = { select, send, refresh: reads.readHub };
    const unsubscribe = client.bridge.onHubEvent(value => { reads.resetHub(); chooseHome(value); });
    update({}); void reads.readHub();
    const timer = setInterval(loadHome, 5000);
    return () => {
      s.disposed = true;
      clearInterval(timer); unsubscribe(); reads.dispose(); s.sendController?.abort(); runtime.current = null;
    };
  }, [client, deviceClient]);
  return { ...state, isHome: state.homeId === client.deviceId, canSend: !!sendable(state, serve), select: value => runtime.current?.select(value), send: () => runtime.current?.send(), refresh: () => runtime.current?.refresh() };
}
