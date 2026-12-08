import { useEffect, useRef, useState } from 'react';
import { createPhonePageReads } from './phonePageReads.js';
import useCopyText from './useCopyText.js';

export function phoneBaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/m/' && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}

export function phonePairingLink(url, code) {
  const base = phoneBaseUrl(url);
  return base && typeof code === 'string' && /^[A-Za-z0-9_-]+$/.test(code) ? `${base}#pair=${code}` : null;
}

export function webFrontOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

export function phoneDoorState(client, next) {
  const remote = client.device().kind !== 'local';
  const states = remote ? ['none', 'ready', 'no-tailscale', 'no-https', 'no-operator', 'conflict', 'unreachable', 'error'] : ['not-installed', 'not-running', 'off', 'stale', 'ready', 'conflict', 'error'];
  if (!states.includes(next?.state)) throw new Error('手机入口回包无法识别。');
  const url = phoneBaseUrl(remote && typeof next.url === 'string' ? next.url.replace(/\/$/, '') + '/m/' : next.url);
  if (next.state === 'ready' && !url) throw new Error('手机入口地址无法识别。');
  const detail = remote ? next.message : next.detail;
  return { state: next.state, url, detail: typeof detail === 'string' ? detail : '' };
}

export const canIssuePhoneCode = state => state.serve?.state === 'ready' && !!phoneBaseUrl(state.serve.url) && !state.codePending;
const initial = () => ({ serve: null, phones: null, listError: '', pair: null, codeError: '', codePending: false, origin: '', originError: '', servePending: false, revokePending: '', confirmation: null, notice: '', now: Date.now() });

export default function usePhonePage(client) {
  const [state, setState] = useState(initial), runtime = useRef(null);
  const { notice: copyNotice, copy } = useCopyText([client, state.pair]);
  useEffect(() => {
    const remote = client.device().kind !== 'local';
    const s = { state: initial(), disposed: false, controllers: new Set(), codeIntent: null, codeTimers: [] };
    const update = patch => { if (!s.disposed) { s.state = { ...s.state, ...patch }; setState(s.state); } };
    const write = async (method, route, body) => {
      const controller = new AbortController(); s.controllers.add(controller);
      try { return await client.api(route, { method, cache: 'no-store', signal: controller.signal, ...(body && { body }) }); }
      finally { s.controllers.delete(controller); }
    };
    const stopCode = () => { s.codeTimers.forEach(clearInterval); s.codeTimers = []; reads.selectCode(null); };
    const forgetCode = patch => { s.codeIntent = null; stopCode(); update({ pair: null, codePending: false, ...patch }); };
    function acceptServe({ value: serve, failed }) {
      if (failed) {
        if (s.state.pair?.state === 'live') forgetCode({ codeError: '暂时无法核对手机入口，二维码已收起。' });
        update({ serve: { state: 'error', url: null, detail: '没能读取手机入口，请重新检查。' } });
      } else {
        if (s.state.pair?.state === 'live' && (serve.state !== 'ready' || serve.url !== s.state.serve?.url)) forgetCode({ codeError: '手机入口已变化，请准备好后重新生成二维码。' });
        update({ serve });
      }
    }
    const acceptPhones = ({ value: phones, failed }) => update(failed ? { listError: '暂时读不到配过的手机，不能确定当前连接和推送状态。' } : { phones, listError: '' });
    function acceptCode({ value: data, failed }) {
      if (failed) update({ codeError: '暂时无法确认这张码是否已用，请稍候；不要重复分享旧码。' });
      else if (data.state === 'none' || data.expiresAt !== s.state.pair?.expiresAt) forgetCode({ codeError: '这张码已失效或被新的码替换，请重新生成。' });
      else if (data.state === 'used' && (!data.phone?.id || typeof data.phone.name !== 'string')) update({ codeError: '暂时无法确认这张码是否已用，请稍候；不要重复分享旧码。' });
      else if (data.state === 'used') {
        stopCode(); update({ pair: { state: 'used', phone: data.phone }, codeError: '' }); reads.readPhones(true);
      } else if (data.state === 'expired') {
        stopCode(); update({ pair: { state: 'expired' }, codeError: '' });
      } else update({ codeError: '' });
    }
    const reads = createPhonePageReads(client, { acceptServe, acceptPhones, acceptCode, parseDoor: next => phoneDoorState(client, next) });
    const generate = async () => {
      if (s.disposed || !canIssuePhoneCode(s.state)) return;
      const url = s.state.serve.url, typed = s.state.origin.trim(), origin = typed && webFrontOrigin(typed);
      if (typed && !origin) { update({ originError: '要填 https:// 开头、后面不带路径的地址，比如 https://example.com。' }); return; }
      forgetCode({ codePending: true, codeError: '', notice: '' });
      const intent = s.codeIntent = Symbol();
      try {
        const data = await write('POST', '/api/phone/codes', origin && { origin });
        if (s.disposed || intent !== s.codeIntent) return;
        const link = phonePairingLink(url, data?.code), expires = Date.parse(data?.expiresAt);
        if (!link || !Number.isFinite(expires)) throw new Error();
        if (s.state.serve?.state !== 'ready' || s.state.serve.url !== url) { forgetCode({ codeError: '手机入口已变化，请重新检查后再出码。' }); return; }
        update({ pair: { state: 'live', link, code: data.code, expiresAt: data.expiresAt }, now: Date.now() });
        reads.selectCode(intent);
        s.codeTimers = [setInterval(reads.readCode, 2000), setInterval(() => update({ now: Date.now() }), 1000)];
      } catch {
        if (intent === s.codeIntent) update({ codeError: '没能生成二维码，请重试。旧码可能已作废，请勿继续使用。' });
      } finally { if (intent === s.codeIntent) update({ codePending: false }); }
    };
    const copyTarget = () => {
      const pair = s.state.pair;
      if (pair?.state !== 'live') return null;
      return { value: pair.link, isValid: () => s.state.pair === pair && s.state.serve?.state === 'ready' && Date.parse(pair.expiresAt) > Date.now() };
    };
    const requestEnable = async () => {
      if (remote) {
        if (s.disposed || s.state.servePending || !s.state.serve || s.state.serve.state === 'ready') return;
        reads.resetServe(); update({ servePending: true, notice: '' });
        try {
          const next = await client.bridge.openPhoneDoor();
          update({ serve: phoneDoorState(client, next) });
        } catch { update({ serve: { state: 'error', url: null, detail: '没能开启这台的手机入口，请重新检查。' } }); }
        finally { update({ servePending: false }); }
        return;
      }
      if (s.disposed || s.state.servePending || !['off', 'stale'].includes(s.state.serve?.state) || !phoneBaseUrl(s.state.serve.url)) return;
      update({ confirmation: { kind: 'enable', url: s.state.serve.url }, notice: '' });
    };
    const requestRevoke = phone => {
      if (s.disposed || s.state.revokePending || !s.state.phones?.some(item => item.id === phone.id)) return;
      update({ confirmation: { kind: 'revoke', phone: { id: phone.id, name: phone.name } }, notice: '' });
    };
    const cancel = () => { if (!s.state.servePending && !s.state.revokePending) update({ confirmation: null }); };
    const confirm = async () => {
      const confirmation = s.state.confirmation;
      if (s.disposed || !confirmation || s.state.servePending || s.state.revokePending) return;
      if (confirmation.kind === 'enable') {
        if (!['off', 'stale'].includes(s.state.serve?.state) || s.state.serve.url !== confirmation.url) { update({ confirmation: null, notice: '入口状态已变化，请重新检查并确认。' }); return; }
        reads.resetServe(); update({ servePending: true });
        try {
          const next = await client.bridge.enablePhoneServe();
          if (s.disposed) return;
          if (!next || typeof next.state !== 'string') throw new Error();
          update({ serve: { state: next.state, url: phoneBaseUrl(next.url), detail: next.detail || '' }, confirmation: null });
        } catch { update({ confirmation: null, serve: { state: 'error', url: null, detail: '没能准备好手机入口，请重新检查后再试。' } }); }
        finally { update({ servePending: false }); }
      } else {
        const phone = confirmation.phone;
        reads.resetPhones(); update({ revokePending: phone.id });
        try {
          await write('DELETE', `/api/phone/phones/${encodeURIComponent(phone.id)}`);
          if (s.disposed) return;
          reads.resetPhones();
          update({ phones: s.state.phones?.filter(item => item.id !== phone.id), confirmation: null, notice: remote ? `${phone.name}在这台的访问已收回，其他设备不受影响。` : `${phone.name}已收回，需要重新扫码才能再用。` });
          reads.readPhones(true);
        } catch { update({ confirmation: null, notice: `没能收回${phone.name}，它可能仍能访问，请重试。` }); }
        finally { update({ revokePending: '' }); }
      }
    };
    update({});
    const refresh = () => { if (!s.state.servePending) reads.readServe(); if (!s.state.revokePending) reads.readPhones(); };
    const setOrigin = origin => update({ origin, originError: '' });
    runtime.current = { generate, setOrigin, copyTarget, requestEnable, requestRevoke, cancel, confirm, refresh };
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      s.disposed = true; s.codeIntent = null;
      clearInterval(timer); stopCode(); reads.dispose(); s.controllers.forEach(controller => controller.abort());
      s.state.pair = null; runtime.current = null;
    };
  }, [client]);
  const copyLink = () => {
    const target = runtime.current?.copyTarget();
    if (target) return copy(target.value, { isValid: target.isValid, fallback: '可以选中链接框手动复制。' });
  };
  return { ...state, copyNotice, generate: () => runtime.current?.generate(), setOrigin: origin => runtime.current?.setOrigin(origin), copy: copyLink, requestEnable: () => runtime.current?.requestEnable(), requestRevoke: phone => runtime.current?.requestRevoke(phone), cancel: () => runtime.current?.cancel(), confirm: () => runtime.current?.confirm(), refresh: () => runtime.current?.refresh() };
}
