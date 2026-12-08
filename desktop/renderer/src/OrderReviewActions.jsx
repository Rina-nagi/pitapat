import React, { useEffect, useId, useState } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import { deliveryFlowError, needsUserReview, userReviewReceipt, flowName } from './deliveryFlow.js';

export default function OrderReviewActions({ api, order, workspaces, disabled, onRefresh }) {
  const [returning, setReturning] = useState(false), [reason, setReason] = useState('');
  const id = useId(), submit = useSubmit({ errorText: deliveryFlowError });
  useEffect(() => { if (submit.error) onRefresh(); }, [submit.error]);
  const decide = passed => {
    if (disabled || !needsUserReview(order) || (!passed && !reason.trim())) return;
    submit.run(async () => {
      const path = `/api/orders/${encodeURIComponent(order.id)}`;
      let current = order;
      if (passed && current.status === 'submitted') {
        const accepted = await api(`${path}/accept`, { method: 'POST', body: {} });
        current = await api(path);
        if (current.status !== 'auditing' || current.audit_revision !== accepted.order.audit_revision) throw new Error('工单状态已经变了，请重新看过这张单再决定。');
      }
      const body = { to_status: passed ? 'accepted' : 'rejected', ...(!passed ? { comment: reason.trim() } : {}) };
      if (current.status === 'auditing') body.audit_revision = current.audit_revision;
      await api(`${path}/transition`, { method: 'POST', body });
    }, { onSuccess: () => { setReturning(false); setReason(''); onRefresh(); } });
  };
  const receipt = userReviewReceipt(order, workspaces);
  if (receipt) return <section className="order-review"><p>{receipt}</p><p className="delivery-flow-note">通过不等于合好了。</p></section>;
  if (!needsUserReview(order)) return null;
  return <section className="order-review" aria-label="验收这张单"><p>等你验收</p><p className="delivery-flow-note">点通过后由{flowName(order.delivery_flow?.merge?.who, workspaces)}合并，你不用操作代码仓。</p>
    <div className="delivery-flow-actions"><Button disabled={disabled || submit.pending} onClick={() => setReturning(true)}>退回</Button><Button variant="primary" busy={submit.pending} disabled={disabled || returning} onClick={() => decide(true)}>通过</Button></div>
    {returning && <div className="order-review-reason"><Field as="textarea" id={`${id}-reason`} label="为什么退回（必填）" hint="写一句为什么，才能退回；会原样交给开发。" value={reason} disabled={submit.pending} onChange={event => setReason(event.target.value)} />
      <div className="delivery-flow-actions"><Button variant="ghost" disabled={submit.pending} onClick={() => setReturning(false)}>取消退回</Button><Button variant="danger" busy={submit.pending} disabled={disabled || !reason.trim()} onClick={() => decide(false)}>{reason.trim() ? '退回给开发' : '写好理由再退回'}</Button></div>
    </div>}{submit.error && <ErrorState>{submit.error}</ErrorState>}
  </section>;
}
