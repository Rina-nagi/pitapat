import React, { useEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import WorkspaceDocs from './WorkspaceDocs.jsx';
import { providerNames } from './LoginFlow.js';
import { createOnboardingDocsReader } from './onboardingReaders.js';
import { useSubmit } from './useSubmit.js';

export default function OnboardingDocs({ record, client, device, devices, deviceClient, save }) {
  const [pending, setPending] = useState(0), [docsBusy, setDocsBusy] = useState(false), [confirm, setConfirm] = useState(false), [globalDoc, setGlobalDoc] = useState(false);
  const { pending: continuing, run } = useSubmit();
  const busy = continuing || docsBusy, saveRef = useRef(null);
  const name = providerNames[record.model.provider] || record.model.provider;
  useEffect(() => {
    setGlobalDoc(false);
    if (record.model.provider !== 'claude' || record.model.claudeAccountId) return;
    const reader = createOnboardingDocsReader(client, record.model.provider, record.model.claudeAccountId);
    reader.subscribe(({ data }) => setGlobalDoc(data === true)); void reader.read();
    return reader.dispose;
  }, [client, record.model.provider, record.model.claudeAccountId]);
  const next = () => save({ ...record, step: 'build' });
  const saveAndContinue = () => {
    if (docsBusy) return;
    return run(() => {
      setConfirm(false);
      return saveRef.current.save();
    }, { onSuccess: result => { if (result?.ok && result.value) next(); } });
  };
  return <section className="onboarding-docs">
    <h1>{record.model.provider === 'claude' ? '给 Claude 配说明书' : `${name} 的说明书`}</h1>
    <p>{device.name} · {record.workspaceId} ｜ 已登录 {name}</p>
    {globalDoc && <p>Claude 窗口已经自动读你自己的 <code>~/.claude/CLAUDE.md</code>，不用再选一遍。</p>}
    <WorkspaceDocs key={record.workspaceId} client={client} workspaceId={record.workspaceId} devices={devices} deviceClient={deviceClient} saveRef={saveRef} onPendingChange={setPending} onSavingChange={setDocsBusy} onSaved={() => {}} onCancel={() => {}} />
    <div className="onboarding-actions"><Button variant="primary" disabled={busy} onClick={() => pending ? setConfirm(true) : next()}>说明书就这样，继续</Button><Button disabled={busy} onClick={() => save({ ...record, step: 'model' })}>换模型</Button></div>
    {confirm && <Dialog title={`有 ${pending} 块还没保存`} titleId="onboarding-docs-pending" onCloseRequest={() => setConfirm(false)} actions={<><Button variant="primary" onClick={saveAndContinue}>保存并继续</Button><Button onClick={next}>不保存，继续</Button><Button onClick={() => setConfirm(false)}>回去</Button></>}><p>这些选择还只留在当前页面里。</p></Dialog>}
  </section>;
}
