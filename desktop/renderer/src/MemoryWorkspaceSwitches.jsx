import React, { useId } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Switch from './Switch.jsx';

const switches = [
  ['library', '记忆库', '关掉后，换窗不写条目，小机也不再记新条目。', '换窗写条目马上恢复；小机自己记新条目，要等那个窗口下次起来。'],
  ['recall', '召回', '关掉后，每轮不再自动翻旧事；条目还在，可以看、可以改。', '每轮自动召回马上恢复；小机自己翻记忆库，要等那个窗口下次起来。'],
];

export default function MemoryWorkspaceSwitches({ workOnly, values, connectedAt, saving, error, notice, toggle }) {
  const id = useId();
  if (workOnly) return <p className="memory-workspace-switches memory-help">这里只开工作窗口，不自动记新条目或翻旧事。过去留下的条目仍然可以看。</p>;
  const progress = saving ? '正在保存开关…' : !values && !error ? '正在读取开关…' : '';
  const feedback = error || notice || progress;
  return <section className="memory-workspace-switches" aria-label="这个工作区的开关">
    {switches.map(([key, name, help, restored]) => <div className="memory-workspace-switch-row" key={key}>
      <div><strong id={`${id}-${key}`}>{name}</strong><p className="memory-help" id={`${id}-${key}-help`}>{help}</p></div>
      <Switch aria-labelledby={`${id}-${key}`} aria-describedby={`${id}-${key}-help${!values && feedback ? ` ${id}-status` : ''}`} aria-checked={values?.[key]} disabled={!values || saving} onClick={() => toggle(key, restored)} />
    </div>)}
    {error ? <ErrorState id={`${id}-status`}>{error}</ErrorState> : notice ? <p id={`${id}-status`} role="status" className="memory-help">{notice}</p> : progress && <LoadingState id={`${id}-status`}>{progress}</LoadingState>}
    {connectedAt && values?.recall === false && <p className="memory-help">接入外部记忆库时默认关掉内置召回，免得两边一起翻。你可以自己再打开。</p>}
  </section>;
}
