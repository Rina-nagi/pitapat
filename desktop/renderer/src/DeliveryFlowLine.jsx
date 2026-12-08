import React from 'react';
import { flowCells, flowName } from './deliveryFlow.js';
import './delivery-flow.css';

export default function DeliveryFlowLine({ flow, workspaces, brief }) {
  if (brief) {
    const review = flowCells(flow).review;
    return review ? <span className="delivery-flow-brief">交付：{flowName(review, workspaces)}审</span> : null;
  }
  if (!flow) return <p className="delivery-flow-line">交付流程：还没定</p>;
  const cells = flowCells(flow);
  return <div className="delivery-flow-summary"><div className="delivery-flow-line">
    <span>验收：{flowName(cells.review, workspaces)}</span><span>合并：{flowName(cells.merge, workspaces)}</span><span>收尾：{flowName(cells.after_merge, workspaces)}</span>
  </div>{flow.source && !['default', 'project'].includes(flow.source) && <p className="delivery-flow-temporary">这张临时</p>}</div>;
}
