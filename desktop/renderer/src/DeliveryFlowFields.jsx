import React, { useId } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { flowKeys, flowTitles, flowName, mainFlow, userFlow } from './deliveryFlow.js';
import Tooltip from './Tooltip.jsx';

export default function DeliveryFlowFields({ value, onChange, workspaces = [], disabled, reviewFrozen, presets = false }) {
  const id = useId();
  const choices = { review: ['main', ...workspaces.map(row => row.id), 'user'], merge: ['main', ...workspaces.map(row => row.id)], after_merge: ['main', 'merger', 'none'] };
  const audit = workspaces.find(row => row.id === 'auditor' || row.displayName === '审计');
  const update = (key, next) => onChange({ ...value, [key]: next });
  return <div className="delivery-flow-fields">
    {presets && <div className="delivery-flow-actions" role="group" aria-label="三种快捷填法">
      <Button size="compact" aria-pressed={flowKeys.every(key => value[key] === mainFlow[key])} disabled={disabled} onClick={() => onChange({ ...mainFlow })}>主 agent 全包</Button>
      <Tooltip text={audit ? undefined : '还没有审计工作区，先从下面选人。'}><Button size="compact" aria-pressed={!!audit && value.review === audit.id && value.merge === audit.id && value.after_merge === 'main'} disabled={disabled || !audit} onClick={() => onChange({ review: audit.id, merge: audit.id, after_merge: 'main' })}>独立审计</Button></Tooltip>
      <Button size="compact" aria-pressed={flowKeys.every(key => value[key] === userFlow[key])} disabled={disabled} onClick={() => onChange({ ...userFlow })}>你自己把关</Button>
    </div>}
    {flowKeys.map(key => <Field key={key} as="select" id={`${id}-${key}`} label={flowTitles[key]} value={value[key]} disabled={disabled || (key === 'review' && reviewFrozen)} onChange={event => update(key, event.target.value)}>
      <option value="">请选择</option>{value[key] && !choices[key].includes(value[key]) && <option value={value[key]}>{flowName(value[key], workspaces)}（已不在列表里）</option>}
      {choices[key].map(choice => <option key={choice} value={choice}>{flowName(choice, workspaces)}</option>)}
    </Field>)}
    {reviewFrozen && <p className="delivery-flow-note" role="status">正在审，先撤回再换审的人；合并和收尾仍可改。</p>}
    {value.review === 'user' && <p className="delivery-flow-note">交上来的单会等你点通过 / 退回。</p>}
    {value.merge && value.merge !== 'main' && <p className="delivery-flow-note">把合并交给「{flowName(value.merge, workspaces)}」，它就有合进主干的权限。</p>}
  </div>;
}
