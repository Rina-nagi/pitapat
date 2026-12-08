import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import DeliveryFlowLine from './DeliveryFlowLine.jsx';
import DeliveryFlowFields from './DeliveryFlowFields.jsx';
import { deliveryFlowError, flowCells, flowComplete, canEditOrderFlow } from './deliveryFlow.js';

export default function OrderDeliveryFlow({ api, order, workspaces, disabled, onRefresh }) {
  const [draft, setDraft] = useState(null), submit = useSubmit({ errorText: deliveryFlowError });
  const editable = canEditOrderFlow(order);
  useEffect(() => { if (submit.error) onRefresh(); }, [submit.error]);
  const cancel = () => { if (!submit.pending) { setDraft(null); submit.setError(null); } };
  const save = () => {
    if (disabled || !editable || !draft || !flowComplete(draft)) return;
    submit.run(() => api(`/api/main-agent/orders/${encodeURIComponent(order.id)}/flow`, { method: 'PUT', body: draft }), { onSuccess: () => { setDraft(null); onRefresh(); } });
  };
  return <div className="order-delivery-flow"><dt>交付流程</dt>
    <dd>{order.delivery_flow ? <DeliveryFlowLine flow={order.delivery_flow} workspaces={workspaces} /> : '还没定'}
      {editable && !draft && <Button variant="link" size="compact" disabled={disabled} onClick={() => setDraft(flowCells(order.delivery_flow))}>改这张</Button>}</dd>
    {draft && editable && <dd className="order-delivery-flow-edit"><h4>改这一张的交付流程</h4><p className="delivery-flow-note">只改这张，不存到默认或项目。主 agent 和你都能改。</p>
      <DeliveryFlowFields value={draft} onChange={setDraft} workspaces={workspaces} disabled={disabled || submit.pending} reviewFrozen={order.status === 'auditing'} />
      <p className="delivery-flow-note">改了会记进流转，接手的那只会收到提醒，原来那只会知道不用再管。</p>
      <div className="delivery-flow-actions"><Button variant="ghost" disabled={submit.pending} onClick={cancel}>取消</Button><Button variant="primary" busy={submit.pending} disabled={disabled || !flowComplete(draft)} onClick={save}>保存这张</Button></div>
      {submit.error && <ErrorState>{submit.error}</ErrorState>}
    </dd>}
  </div>;
}
