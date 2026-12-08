import React, { useState } from 'react';
import Button from './Button.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { quotaDate } from './quotaDate.js';
import { resetCreditOutcomes, resetCreditFailure } from './resetCreditResult.js';

export default function ResetCreditRow({ credits, onConsume, getTarget, pending }) {
  const [target, setTarget] = useState(null), [result, setResult] = useState(null);
  const available = credits?.availableCount > 0, cards = available ? credits.cards : [];
  const listed = cards.slice(0, 3);
  const expiry = card => card.expiresAt === null ? '不过期' : `${quotaDate(card.expiresAt, null)} 到期`;
  async function consume(card) {
    if (pending) return;
    setTarget(null); setResult(null);
    try {
      const response = await onConsume(card);
      setResult({ text: resetCreditOutcomes[response.outcome], retry: false });
    } catch (error) { setResult(resetCreditFailure(error)); }
  }
  if (!available && !result && (!pending || !credits)) return null;
  return <div className="usage-row usage-credit-row">
    <span className="usage-label">重置卡：</span>
    <div className="usage-credit-content">
      <span>{available ? `${credits.availableCount} 张` : '0 张'}{listed.length > 0 && ` · ${listed.map(expiry).join('、')}`}{listed.length > 0 && credits.availableCount > listed.length && ` · 还有 ${credits.availableCount - listed.length} 张`}</span>
      {result && <span className="usage-credit-result" role="status">{result.text}</span>}
    </div>
    {result?.retry ? <Button variant="ghost" size="compact" busy={pending} onClick={() => consume(getTarget(cards[0]))}>重试</Button>
      : cards.length > 0 && <Button variant="ghost" size="compact" busy={pending} disabled={!onConsume} onClick={() => setTarget(getTarget(cards[0]))}>用一张</Button>}
    {target && <ConfirmDialog title="用一张重置卡？" titleId="reset-credit-title" confirmLabel="用一张" onCloseRequest={() => setTarget(null)}
      onConfirm={() => consume(target)}>
      <p>将使用{expiry(target)}的这张卡，马上重置 Codex 额度。用掉就回不来。</p>
    </ConfirmDialog>}
  </div>;
}
