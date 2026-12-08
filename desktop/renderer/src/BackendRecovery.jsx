import React, { useEffect, useState } from 'react';
import { DeviceLogRow } from './DeviceLogs.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';

function failureMessages(local) {
  return {
    port_in_use: '端口被别的程序占了。关掉占用的程序，或者改配置里的端口。',
    config_invalid: '配置文件写坏了。下面那段写了是哪个文件。',
    db_locked: '数据库被另一个程序占着。看看是不是还有一个后台在跑。',
    db_corrupt: '数据库文件坏了。先别删它，找备份。',
    server_active: '这台电脑上已经有一个后台在跑（后台版或另一份后台）。先停掉它，再重新启动后台。',
    native_module_mismatch: `依赖和现在的 Node 版本对不上。在${local ? '这台' : '那台'}上跑 npm rebuild。`,
    missing_dependency: `少了依赖。在${local ? '这台' : '那台'}上跑 npm install。`,
    permission_denied: '没有权限读写数据目录。',
    disk_full: '磁盘满了。',
    health_timeout: '起了 15 秒没回话，被停掉了。',
    unknown: '没认出是哪一种，原话在下面。',
  };
}

function runtimeEntry(line) {
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry.text === 'string' && typeof entry.ts === 'string' && Number.isFinite(Date.parse(entry.ts)) && typeof entry.level === 'string' && (entry.agent == null || typeof entry.agent === 'string') ? entry : null;
  } catch { return null; }
}

export default function BackendRecovery({ client, agents, refresh }) {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let cancelled = false;
    setState({ loading: true });
    Promise.resolve().then(() => client.bridge.backendTail(client.deviceId)).then(tail => {
      if (!cancelled) setState({ tail });
    }).catch(error => {
      if (!cancelled) setState({ error: error.code === 'device_offline' ? '那台设备没连上。' : error.code === 'unknown_device' ? '那台设备已不在清单里。' : '日志读不出来。' });
    });
    return () => { cancelled = true; };
  }, [client, refresh]);
  const { log, service, startFailure } = state.tail || {};
  const local = client.device().kind === 'local', messages = failureMessages(local);
  return <section className="device-section device-recovery-tail" aria-label="它最后留下的几十行">
    {startFailure && !startFailure.unavailable && <div className="device-start-failure">
      <div className="device-start-failure-heading"><p>{Object.hasOwn(messages, startFailure.kind) ? messages[startFailure.kind] : messages.unknown}</p><span className="device-start-failure-meta"><time dateTime={startFailure.at}>{new Date(startFailure.at).toLocaleString('zh-CN', { hour12: false })}</time>{startFailure.version && <span>版本 {startFailure.version}</span>}</span></div>
      <details><summary>看报错原话</summary><pre>{startFailure.message}</pre></details>
    </div>}
    <h2>它最后留下的几十行</h2>
    {state.loading ? <LoadingState>正在读日志…</LoadingState> : state.error ? <ErrorState>{state.error}</ErrorState> : <div className="device-log-rows" role="log" aria-label="后台最后的日志" aria-live="off">
      {log?.lines?.map((line, index) => { const entry = runtimeEntry(line); return entry ? <DeviceLogRow key={`log-${index}`} entry={entry} agents={agents} /> : <div className="device-log-row" key={`log-${index}`}><span /><span className="device-log-who">后台</span><span className="device-log-text">{line}</span></div>; })}
      {log?.unavailable && <p className="device-note">{log.unavailable === 'no_runtime_record' ? '没找到它留下的日志。' : '日志读不出来。'}</p>}
      {!local && <>{service?.state === 'installed' && <>{service.journal?.lines?.map((line, index) => <div className="device-log-row" key={`system-${index}`}><span /><span className="device-log-who">系统</span><span className="device-log-text">{line}</span></div>)}{service.journal?.unavailable && <p className="device-note">系统日志读不出来（那台上这个用户可能没有读日志的权限）。</p>}</>}
      {service?.state === 'not_installed' && <p className="device-note">那台没有装成系统服务。</p>}
      {service?.state === 'unknown' && <p className="device-note">不知道那台有没有装成系统服务。</p>}</>}
    </div>}
  </section>;
}
