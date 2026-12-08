import React, { useEffect, useRef, useState } from 'react';
import { canRestartService, checkedTime, healthStatus, logFileName, restartConfirmation, restartErrorText, restartResultText, serviceStatus } from './resident-services.js';
import Dialog from './Dialog.jsx';
import { createServiceReaders, emptyServiceList, emptyServiceLogs } from './residentServiceReads.js';
import Button from './Button.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import './resident-services.css';

const restartStates = new WeakMap();
function restartState(client) {
  if (!restartStates.has(client)) restartStates.set(client, { pending: new Set(), listeners: new Set() });
  return restartStates.get(client);
}

function ServiceStatus({ title, value }) {
  return <div className="resident-service-status"><span className="resident-service-label">{title}</span><div><span className="resident-service-dot" aria-hidden="true" /><span>{value.label}</span>{value.detail && <small>{value.detail}</small>}</div></div>;
}

function RestartServiceDialog({ service, platform, onConfirm, onClose }) {
  const cancel = useRef(null), copy = restartConfirmation(service.name, platform);
  return <Dialog className="resident-service-dialog" title={copy.title} titleId="resident-service-restart-title" initialFocusRef={cancel} onCloseRequest={onClose} actions={<><Button ref={cancel} autoFocus onClick={onClose}>取消</Button><Button onClick={onConfirm}>确认重启</Button></>}>
    <p>{copy.launchd || copy.scheduledTask}</p>
    <p>{copy.warning}</p>
  </Dialog>;
}

export default function ResidentServices({ client, connected, revision = 0 }) {
  const [{ result, checking, readError }, setList] = useState(emptyServiceList);
  const [{ openServiceId, logResult, logLoading, logError, selectedLog }, setLogs] = useState(emptyServiceLogs);
  const [notice, setNotice] = useState(null), [confirmTarget, setConfirmTarget] = useState(null);
  const [actions] = useState(() => restartState(client));
  const [restarting, setRestarting] = useState(() => new Set(actions.pending));
  const mounted = useRef(true), current = useRef({ connected, revision }), confirmRef = useRef(null);
  const readers = useRef(null), lastList = useRef(emptyServiceList), lastLogs = useRef(emptyServiceLogs);
  current.current = { connected, revision };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const update = () => { if (mounted.current) setRestarting(new Set(actions.pending)); };
    actions.listeners.add(update); update();
    return () => actions.listeners.delete(update);
  }, [actions]);
  useEffect(() => {
    const store = createServiceReaders(client, connected, lastList.current, lastLogs.current);
    readers.current = store;
    setList(store.list.snapshot()); setLogs(store.logs.snapshot());
    store.list.subscribe(value => { lastList.current = value; setList(value); });
    store.logs.subscribe(value => { lastLogs.current = value; setLogs(value); });
    store.readServices();
    return () => { readers.current = null; store.dispose(); };
  }, [client, connected, revision]);
  const readServices = () => readers.current?.readServices();
  const refresh = async () => {
    const data = await readServices();
    if (data) setNotice({ tone: 'status', text: `已重新检查 · ${checkedTime(data.checkedAt)}` });
  };

  const requestRestart = service => {
    if (!canRestartService(service) || actions.pending.has(service.id) || confirmRef.current) return;
    confirmRef.current = service; setConfirmTarget(service);
  };
  const closeRestart = () => { confirmRef.current = null; setConfirmTarget(null); };
  const restart = async () => {
    const service = confirmRef.current;
    if (!service || actions.pending.has(service.id)) return;
    closeRestart(); actions.pending.add(service.id); actions.listeners.forEach(update => update());
    const requestRevision = client.revision?.();
    try {
      const response = await client.api(`/api/services/${encodeURIComponent(service.id)}/restart`, { method: 'POST' });
      if (!mounted.current || !current.current.connected || requestRevision !== client.revision?.()) return;
      setNotice({ tone: response.confirmed ? 'status' : 'alert', text: restartResultText(service, response, result?.platform), recheck: !response.confirmed });
      if (response.confirmed) await readServices();
    } catch (error) {
      if (mounted.current && current.current.connected && requestRevision === client.revision?.()) setNotice({ tone: 'alert', text: restartErrorText(service, error, result?.platform) });
    } finally {
      actions.pending.delete(service.id);
      actions.listeners.forEach(update => update());
    }
  };

  const services = result?.services || [], platform = result?.platform;
  const activeLog = logResult?.files?.find(file => file.path === selectedLog) || logResult?.files?.[0];
  return <section className="device-section resident-services" aria-labelledby={`${client.deviceId}-resident-services-heading`}>
    <div className="resident-services-heading"><div><h2 id={`${client.deviceId}-resident-services-heading`}>常驻服务</h2><p>这台设备上交给系统常驻、Pitapat 负责查看和重启的程序</p></div><Button disabled={!connected || checking} onClick={refresh}>{checking ? '正在检查…' : '重新检查'}</Button></div>
    {notice && (notice.tone === 'alert'
      ? <ErrorState as="div">{notice.text}{notice.recheck && <> <Button variant="link" size="compact" className="device-link" disabled={checking} onClick={refresh}>重新检查</Button></>}</ErrorState>
      : <div className="resident-services-notice" role="status">{notice.text}</div>)}
    {!connected ? <p className="device-note">连上以后这里接着显示</p>
      : result === null && checking ? <LoadingState>正在检查常驻服务…</LoadingState>
      : readError ? <ErrorState>{readError} <Button variant="link" size="compact" className="device-link" onClick={refresh}>再试一次</Button></ErrorState>
      : result?.registry?.ok === false ? <ErrorState as="div"><strong>常驻服务登记表没读进来</strong><p>{result.registry.error}</p></ErrorState>
      : result && services.length === 0 ? <EmptyState as="div">这台设备还没有登记常驻服务 · 登记表由本机文件维护；这一版没有增删界面</EmptyState>
      : result && <div className="resident-services-list">{services.map(service => {
        const pending = restarting.has(service.id), open = openServiceId === service.id, status = serviceStatus(service, platform);
        return <div className="resident-service-item" key={service.id}><div className="resident-service-row">
          <div className="resident-service-name"><strong>{service.name}</strong><small>{service.id}</small></div>
          <ServiceStatus title={status.title} value={status.value} />
          <ServiceStatus title="健康检查" value={healthStatus(service.health)} />
          <div className="resident-service-actions"><Button variant="ghost" size="compact" disabled={!service.logs || logLoading && open} aria-expanded={open} onClick={() => readers.current?.toggleLogs(service.id)}>{service.logs ? open ? '收起日志' : '看日志' : '没有日志'}</Button><Button size="compact" disabled={pending || !canRestartService(service, platform)} onClick={() => requestRestart(service)}>{pending && <span className="resident-service-spinner" aria-hidden="true" />}{pending ? '正在重启…' : '重启'}</Button></div>
        </div>{open && <div className="resident-service-logs">
          {logLoading ? <LoadingState>正在读日志…</LoadingState> : logError ? <ErrorState>{logError}</ErrorState> : logResult && <>
            <SegmentedControl className="resident-service-log-tabs">{logResult.files.map(file => <Button size="compact" key={file.path} aria-pressed={file.path === activeLog?.path} onClick={() => readers.current?.selectLog(file.path)}>{logFileName(file.path)}</Button>)}</SegmentedControl>
            {activeLog && <div className="resident-service-log-box">{!activeLog.exists ? '这个日志文件还没有生成' : activeLog.lines.length ? activeLog.lines.join('\n') : '这个日志文件还是空的'}</div>}
            {activeLog?.truncated && <p className="device-note">只显示最后 200 行</p>}
            <p className="device-note">这里只显示这个常驻服务登记的文件日志；页面下面的「日志」仍是 Pitapat 后台和小机日志。</p>
          </>}
        </div>}</div>;
      })}</div>}
    {result && <div className="resident-services-foot"><span>状态按这次检查显示，不自动巡检</span><span>最近检查 {checkedTime(result.checkedAt)}</span></div>}
    {confirmTarget && <RestartServiceDialog service={confirmTarget} platform={platform} onClose={closeRestart} onConfirm={restart} />}
  </section>;
}
