import { useEffect, useRef, useState } from 'react';
import LoginFlow from './LoginFlow.js';
import { createLoginTransport } from './loginTransport.js';
import { onboardingProgress } from './onboardingProgress.js';
import { onboardingModels } from './onboardingModels.js';
import { wakeFilesError } from './wakeFiles.js';
import { useSubmit } from './useSubmit.js';
import { providerUsesPoints, providerWakeItems } from '../../../kit/launch-options.mjs';
import { pointsText } from './login-text.js';

export default function useOnboardingLogin() {
  const [dialog, setDialog] = useState(null), [notice, setNotice] = useState(''), [pendingResult, setPendingResult] = useState(null);
  const { run } = useSubmit();
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const finish = async result => {
    const record = onboardingProgress.read();
    const current = () => mounted.current && onboardingProgress.read() === record;
    let savingMode = false;
    try {
      if (record?.state !== 'active' || !['model', 'build'].includes(record.step) || record.deviceId !== result.client.deviceId || record.workspaceId !== result.workspaceId) {
        setPendingResult(null); result.resolve?.(null); return;
      }
      const [seat, sides] = await Promise.all([result.client.api(`/api/agents/${encodeURIComponent(result.id)}/seat`), result.client.api(`/api/side-windows?ids=${encodeURIComponent(result.id)}`)]);
      if (!current()) { result.resolve?.(null); return; }
      if (sides.sides.some(item => item.id === result.id)) {
        setNotice('刚才选的是副窗，不能当主窗口。它已保留，请回到登录步骤选择主窗。');
        setPendingResult(null); result.resolve?.(null); return;
      }
      if (seat.workspace !== record.workspaceId) throw new Error('window workspace changed');
      const provider = seat.modelProvider;
      if (!provider) throw new Error('window model unavailable');
      const claudeAccountId = provider === 'claude' && seat.claudeHomeExplicit === true ? seat.claudeHome?.split(/[\\/]/).filter(Boolean).at(-1) : '';
      if (result.expectedModel && (result.expectedModel.provider !== provider || result.expectedModel.claudeAccountId !== claudeAccountId)) {
        setPendingResult(null); return { replace: true, id: result.id };
      }
      const { providers } = await result.client.api('/api/login/providers', { cache: 'no-store' });
      const available = onboardingModels(providers);
      const matches = [...available.subscriptions, ...available.apis, ...available.points].filter(row => row.model.provider === provider && row.model.claudeAccountId === claudeAccountId);
      if (matches.length !== 1) throw new Error('window authentication unavailable');
      const model = matches[0].model;
      if (!current()) { setPendingResult(null); result.resolve?.(null); return; }
      if (result.expectedModel && ['provider', 'authType', 'claudeAccountId'].some(key => result.expectedModel[key] !== model[key])) {
        setPendingResult(null); return { replace: true, id: result.id };
      }
      const allowed = result.allowedModel || (record.step === 'build' ? record.model : null);
      if (model.metered && (!allowed?.metered || allowed.provider !== model.provider)) {
        setPendingResult({ ...result, model });
        setNotice(providerUsesPoints(provider) ? pointsText(provider).created : `窗口已经建好，实际用的是 ${provider} API，按量付费。请明确允许后再继续。`); return;
      }
      const compactKind = result.compactKind || record.compactKind;
      if (record.step === 'build' && compactKind && seat.compactKind !== compactKind) {
        savingMode = true;
        const saved = await result.client.api(`/api/agents/${encodeURIComponent(result.id)}/settings`, { method: 'PATCH', body: { compactKind } });
        if (!current()) { result.resolve?.(null); return; }
        if (saved.compactKind !== compactKind) throw new Error('handoff mode not confirmed');
      }
      onboardingProgress.save({ ...record, ...(record.step === 'build' && compactKind ? { compactKind } : {}), step: record.step === 'model' ? 'docs' : 'build', mainWindowId: result.id, model,
        sessionRefresh: record.step === 'model' ? 'pending' : record.sessionRefresh,
        ...(result.createdWakeItems ? { wakeItems: result.createdWakeItems, wakeStatus: result.createdWakeItems.length ? 'saved' : 'none' } : {}) });
      return { id: result.id, model };
    } catch {
      if (current()) { setPendingResult({ ...result, model: undefined }); setNotice(savingMode ? '主窗已经在了，但交接模式还没确认保存。请重读结果，不要再建一次。' : '窗口已经建好，但还没确认它的登录方式。请重读结果，不要再建一次。'); }
      else result.resolve?.(null);
    }
  };
  const submitFinish = async result => (await run(() => finish(result), { onSuccess: receipt => {
    if (receipt && !receipt.replace) { setPendingResult(null); setNotice(''); result.resolve?.(receipt); }
  } })).value;
  const prepare = async (client, provider, model, windowId, resolve) => {
    setNotice('正在准备登录…');
    const record = onboardingProgress.read(), revision = client.revision();
    const current = () => mounted.current && revision === client.revision() && onboardingProgress.read() === record;
    const [{ workspaces }, windows] = await Promise.all([client.api('/api/workspaces'), client.api('/api/agents/status')]);
    if (!current()) { resolve?.(null); return; }
    const close = () => { setDialog(null); setNotice('登录已关闭；还没完成的可以从这里继续。'); resolve?.(null); };
    const transport = createLoginTransport(client);
    let existing = false, wakeFailure = '', createdWakeItems, createdCompactKind;
    const flow = new LoginFlow({ client, workspaces, windows, workspaceId: record.workspaceId, windowId,
      transport: { ...transport, start: async body => {
        if (!windowId && record.step === 'build') { createdWakeItems = body.wakeItems || []; createdCompactKind = body.compactKind; }
        try { return await transport.start(body); }
        catch (error) {
          existing = error.status === 409 && error.code === 'main_window_exists';
          if (error.code === 'invalid_wake_items') wakeFailure = wakeFilesError(error);
          throw error;
        }
      } }, onClosed: close, onRemoved: close, onWarning: setNotice,
      onCompleted: id => {
        setDialog(null);
        void submitFinish({ id, client, workspaceId: record.workspaceId, allowedModel: model, resolve,
          createdWakeItems, compactKind: createdCompactKind });
      } });
    await flow.loadProviders();
    if (!current()) { flow.dispose(); resolve?.(null); return; }
    flow.chooseConnection(model?.authType === 'api_key' ? 'api' : 'account');
    if (model) { flow.chooseProvider(provider, model.authType); if (provider === 'claude') flow.chooseClaudeAccount(model.claudeAccountId); }
    else flow.chooseAccountProvider(provider);
    const canWake = typeof windows[windowId]?.capabilities?.wakeItems === 'boolean' ? windows[windowId].capabilities.wakeItems : providerWakeItems(provider);
    if (canWake && !windowId && record.step === 'build' && record.wakeItems?.length) flow.setWakeItems(record.wakeItems);
    if (!windowId && record.step === 'build' && record.compactKind) flow.setLaunch('compactKind', record.compactKind);
    const start = async () => {
      await flow.run({ workspaceId: record.workspaceId, ...(windowId ? { windowId } : {}), provider, authType: model.authType,
        ...(model.claudeAccountId ? { claudeAccountId: model.claudeAccountId } : {}),
        ...(!windowId && !workspaces.find(workspace => workspace.id === record.workspaceId)?.lockedMouse && record.step === 'build' && record.compactKind ? { compactKind: record.compactKind } : {}),
        ...(canWake && !windowId && record.step === 'build' && record.wakeItems?.length ? { wakeItems: record.wakeItems } : {}) });
      if (existing || wakeFailure) { setDialog(null); flow.dispose(); resolve(wakeFailure ? { wakeError: wakeFailure } : { exists: true }); }
    };
    return { dialog: { client, flow, workspaces, windows, onClose: close }, start };
  };
  const submitPrepare = async (client, provider, model, windowId, resolve) => {
    if (dialog || pendingResult) { resolve?.(null); return; }
    const failed = () => {
      if (mounted.current) setNotice('读不到那台的工作区或窗口，没能打开登录。请再试一次。');
      resolve?.(null);
    };
    const result = await run(() => prepare(client, provider, model, windowId, resolve), { onSuccess: prepared => {
      if (!prepared) return;
      setDialog(prepared.dialog); setNotice('');
      if (model) void prepared.start().catch(failed);
    } });
    if (result.skipped) resolve?.(null);
    else if (!result.ok) failed();
    else if (!mounted.current && result.value) { result.value.dialog.flow.dispose(); resolve?.(null); }
  };
  return { dialog, notice, pendingResult, open: (client, provider) => submitPrepare(client, provider, null, '', null),
    build: (client, model, windowId) => new Promise(resolve => { void submitPrepare(client, model.provider, model, windowId, resolve); }),
    confirm: (client, id, expectedModel) => submitFinish({ client, id, workspaceId: onboardingProgress.read().workspaceId, expectedModel }),
    retry: () => pendingResult && submitFinish(pendingResult),
    allowApi: () => pendingResult?.model?.metered && submitFinish({ ...pendingResult, expectedModel: undefined, allowedModel: pendingResult.model }) };
}
