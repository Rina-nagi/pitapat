import React from 'react';
import Dialog from '../src/Dialog.jsx';
import Button from '../src/Button.jsx';
import { ErrorState } from '../src/StatusMessage.jsx';
import { useSubmit } from '../src/useSubmit.js';

export default function MobilePhoneOffer({ source, offer }) {
  const { pending: busy, error, run } = useSubmit({ errorText: () => '暂时联系不上家，回到前台后再试。' });
  const act = connect => run(() => connect ? source.connectOffer(offer.id) : source.dismissOffer(offer.id));
  return <Dialog title={`电脑让你连上 ${offer.deviceName}`} titleId="phone-offer-title" onCloseRequest={() => { if (!busy) void act(false); }} actions={<><Button variant="ghost" disabled={busy} onClick={() => act(false)}>先不</Button><Button variant="primary" busy={busy} onClick={() => act(true)}>连上</Button></>}>
    <p>连上以后，点那台的窗口就能看记录和干活过程。</p>{error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
