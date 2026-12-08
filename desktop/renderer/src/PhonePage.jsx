import React from 'react';
import usePhonePage, { canIssuePhoneCode, phoneBaseUrl } from './usePhonePage.js';
import PhoneQRCode from './PhoneQRCode.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import PhoneConfirmDialog from './PhoneConfirmDialog.jsx';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import { Row } from './Layouts.jsx';
import Field from './Field.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import PhoneOffer from './PhoneOffer.jsx';
import usePhoneOffer from './usePhoneOffer.js';
import './phone-page.css';

const serveText = {
  'not-installed': ['这台电脑还没装 Tailscale', '先在电脑和手机上装好 Tailscale，连进你自己的同一个网络，再回来检查。'],
  'not-running': ['Tailscale还没准备好', '请在电脑上打开并登录 Tailscale，手机也连进同一个网络，再回来检查。'],
  off: ['还差一个手机入口', 'Tailscale已经连好。点“帮我开”，确认后由 Pitapat 准备 HTTPS 手机入口。'],
  stale: ['入口还指着上次的 Pitapat', '这次后台端口变了。确认后更新 Pitapat 自己的转发，就能继续配对。'],
  ready: ['手机入口已准备好', '用自己的手机扫码打开手机版。手机需要先连进同一个 Tailscale 网络。'],
  conflict: ['入口被别的服务占用了', '原配置会保留，Pitapat 不会覆盖。请先处理原来的配置，再回来检查。'],
  error: ['没能准备好手机入口', '暂时不能出码，请重新检查。'],
};
const dateLabel = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString() : '日期未知';

export default function PhonePage({ client, devices, deviceClient }) {
  const page = usePhonePage(client), serve = page.serve, remote = client.device().kind !== 'local';
  const offer = usePhoneOffer(client, devices, deviceClient, serve);
  const [title, help] = remote ? [serve?.state === 'ready' ? '手机入口已准备好' : '这台的手机入口', '只在自己的 Tailscale 网络内开放，不向公网开放。'] : serveText[serve?.state] || ['正在检查手机入口…', '稍等一下，正在读取这台电脑的状态。'];
  const command = remote && serve?.detail.match(/sudo tailscale set --operator=\$USER/)?.[0];
  const phoneName = phone => offer.homePhones?.find(item => item.id === phone.homePhoneId)?.name || phone.name;
  const seconds = page.pair?.state === 'live' ? Math.max(0, Math.ceil((Date.parse(page.pair.expiresAt) - page.now) / 1000)) : 0;
  const expired = page.pair?.state === 'expired' || (page.pair?.state === 'live' && seconds === 0);
  const live = page.pair?.state === 'live' && !expired && serve?.state === 'ready';
  const phoneListTitle = remote ? '连着这台的手机' : '配过的手机';
  const enable = ['off', 'stale'].includes(serve?.state) && phoneBaseUrl(serve.url);
  return <section className="phone-page" aria-label="手机管理">
    <section className="phone-section">
      <div className="phone-section-heading"><h2>{title}</h2><Button disabled={page.servePending} onClick={() => { page.refresh(); if (remote) offer.refresh(); }}>重新检查</Button></div>
      <p>{help}</p>
      {serve?.detail && (remote || serve.state === 'error') && (serve.state === 'ready' ? <p>{serve.detail}</p> : <ErrorState>{serve.detail}</ErrorState>)}
      {command && <label>在那台运行（选中后复制）<Field readOnly value={command} onFocus={event => event.target.select()} /></label>}
      {remote && serve && serve.state !== 'ready' && <div className="phone-actions"><Button variant="primary" busy={page.servePending} onClick={page.requestEnable}>开</Button></div>}
      {serve?.url && <p className="phone-address">{serve.url}</p>}
      {enable && <><div className="phone-actions"><Button variant="primary" disabled={page.servePending} onClick={page.requestEnable}>{serve.state === 'stale' ? '帮我更新入口' : '帮我开'}</Button></div><p className="phone-secondary">仅供自己的 Tailscale 网络访问，不向公网开放；确认后每次开App跟随本轮端口更新，冲突时不覆盖。</p></>}
    </section>
    {remote && !offer.isHome && <PhoneOffer offer={offer} />}
    {(!remote || offer.isHome) && <section className="phone-section">
      <h2>配对一台手机</h2>
      {page.pair?.state === 'used' && <p className="phone-notice" role="status">{page.pair.phone.name} 配上了。这张码已经使用，不能再配另一台。</p>}
      {expired && <p className="phone-notice" role="status">这张码过期了，请再出一个。</p>}
      {live && <div className="phone-pairing"><PhoneQRCode value={page.pair.link} /><div className="phone-pairing-details"><p>用手机扫描二维码，或把链接发给自己的手机。</p><label>配对链接<Field readOnly autoComplete="off" spellCheck={false} value={page.pair.link} onFocus={event => event.target.select()} /></label><label>配对码（自己做的 App、后台用这个）<Field readOnly autoComplete="off" spellCheck={false} value={page.pair.code} onFocus={event => event.target.select()} /></label><p className="phone-countdown">还剩 {String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}</p><Row gap="2" className="copy-action"><Button onClick={page.copy}>复制链接</Button><CopyStatus>{page.copyNotice}</CopyStatus></Row></div></div>}
      {!page.pair && !page.codePending && <p>生成一张二维码，把这台{remote ? '设备' : '电脑'}配给自己的手机。自己做的手机 App、自己的后台，也拿这张码来连。</p>}
      {!live && <Field id={`phone-web-origin-${client.deviceId}`} label="自己做的网页版的地址（可不填）" className="phone-web-origin" inputMode="url" placeholder="https://example.com" autoComplete="off" spellCheck={false} value={page.origin} disabled={page.codePending} onChange={event => page.setOrigin(event.target.value)} hint={page.originError ? undefined : '只有自己做了网页版、要从那个地址连这台时才填。手机版、自己做的手机 App 和后台都不用填。'} error={page.originError} />}
      {page.codeError && <ErrorState>{page.codeError}</ErrorState>}
      <div className="phone-actions"><Button variant="primary" disabled={!canIssuePhoneCode(page)} onClick={page.generate}>{page.codePending ? '正在生成…' : page.pair ? '再出一个码' : '生成配对二维码'}</Button></div>
      <p className="phone-secondary">每张码10分钟内有效，只能用一次；再出一个会立即作废之前未使用的码。拿码换到的钥匙能做手机版能做的全部，包括让会跑命令的窗口干活，不要把二维码、链接或码给不认识的人。用不着了，随时在下面「{phoneListTitle}」里收回。</p>
    </section>}
    <section className="phone-section">
      <h2>{phoneListTitle}</h2>
      {page.notice && <p className="phone-notice" role="status">{page.notice}</p>}
      {page.listError && <ErrorState>{page.listError}</ErrorState>}
      {page.phones === null ? (page.listError ? <p>列表暂时不可用，请重新检查。</p> : <LoadingState>正在读取配过的手机…</LoadingState>) : !page.phones.length ? (page.listError ? <p>上次读取时没有配对的手机，当前暂时无法确认。</p> : <EmptyState>{remote && !offer.isHome ? '还没有手机连着这台，从上面选手机递一张连接卡就好。' : '目前没有配对的手机，生成二维码后用手机扫码就好。'}</EmptyState>) : <div className="phone-table-wrap"><table className="phone-table"><thead><tr><th>名称</th><th>配对日期</th><th>连接</th><th>推送</th><th><span className="phone-visually-hidden">操作</span></th></tr></thead><tbody>{page.phones.map(phone => <tr key={phone.id}><td>{phoneName(phone)}</td><td>{dateLabel(phone.createdAt)}</td><td>{page.listError || typeof phone.connected !== 'boolean' ? '暂时未知' : phone.connected ? '连着' : '没连着'}</td><td>{page.listError || typeof phone.pushEnabled !== 'boolean' ? '暂时未知' : phone.pushEnabled ? '开着' : '没开'}</td><td><Button size="compact" disabled={!!page.revokePending} onClick={() => page.requestRevoke({ ...phone, name: phoneName(phone) })} aria-label={`收回${phoneName(phone)}`}>收回</Button></td></tr>)}</tbody></table></div>}
    </section>
    {page.confirmation && (remote ? <ConfirmDialog title={`收回“${page.confirmation.phone.name}”在这台的访问吗？`} titleId="remote-phone-revoke-title" confirmLabel="只从这台收回" confirmDisabled={!!page.revokePending} cancelDisabled={!!page.revokePending} onCloseRequest={page.cancel} onConfirm={page.confirm}><p>只断开这台设备上的访问，家和其他设备上的连接、家发的推送都保留。</p></ConfirmDialog> : <PhoneConfirmDialog confirmation={page.confirmation} pending={page.servePending || !!page.revokePending} onCancel={page.cancel} onConfirm={page.confirm} />)}
  </section>;
}
