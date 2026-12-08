import React from 'react';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { modelSuppliers } from './modelSuppliers.js';

export default function MagpieModelChoice({ draft, models, disabled, onSet, onContinue }) {
  const groups = modelSuppliers(models);
  const selected = groups.find(group => group.id === draft.supplier);
  return <div className="login-api-settings">
    <p>使用这台设备上的 magpie，先选供应商，再选模型。</p>
    <Field as="select" id="login-magpie-supplier" label="供应商" value={draft.supplier} disabled={disabled} onChange={event => onSet('supplier', event.target.value)}>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</Field>
    <Field as="select" id="login-magpie-model" label="模型" value={draft.model} disabled={disabled || !selected?.models.length} onChange={event => onSet('model', event.target.value)}>{selected?.models.map(model => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}</Field>
    <Button variant="primary" disabled={disabled || !selected?.models.some(model => model.id === draft.model)} onClick={onContinue}>使用这个模型</Button>
  </div>;
}
