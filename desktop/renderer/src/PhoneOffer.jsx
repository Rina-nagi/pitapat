import React from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';

export default function PhoneOffer({ offer }) {
  const homeReady = offer.homeServe?.state === 'ready';
  return <section className="phone-section phone-offer">
    <h2>让手机也连这台</h2>
    {offer.loading ? <LoadingState>正在读取家配过的手机…</LoadingState> : offer.readError ? <ErrorState>{offer.readError}</ErrorState> : !homeReady ? <p>先去家那台的「手机」页开门，才能把连接卡递给手机。</p> : !offer.homePhones?.length ? <EmptyState>家还没有配过的手机，先去家那台的「手机」页扫码配一台。</EmptyState> : <label>选一台家里的手机<Field as="select" value={offer.selected} disabled={offer.pending} onChange={event => offer.select(event.target.value)}><option value="">请选择手机</option>{offer.homePhones.map(phone => <option key={phone.id} value={phone.id}>{phone.name}</option>)}</Field></label>}
    <div className="phone-actions"><Button variant="primary" disabled={!offer.canSend} busy={offer.pending} onClick={offer.send}>递连接卡</Button></div>
    {offer.sendError && <ErrorState>{offer.sendError}</ErrorState>}
    {offer.notice && <p role="status">{offer.notice}</p>}
    <p className="phone-secondary">再出码会作废这台之前未使用的码；递卡后请打开对应手机点「连上」。</p>
  </section>;
}
