import React, { useEffect, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import { claudeUnused, docParts, docSource, docState, docsError, mainAgentSummary, partState } from './workspaceDocs.js';
import { providerNames } from './LoginFlow.js';
import { createOnboardingReceiptReader } from './onboardingReaders.js';

export const onboardingDraft = '我想用三张示例图做一个本地旅行相册。请先聊清功能和做法，等我确认再开始。不读私人照片，也先不发布。';

export default function OnboardingGuide({ record, client, device, save, onTour, onFinish, onDraft, onFullGuide }) {
  const [receipt, setReceipt] = useState(null), [retry, setRetry] = useState(0);
  const { docs, wakeItems } = receipt?.data || {};
  const error = receipt?.error ? docsError(receipt.error) : '';
  const first = record.state === 'done';
  useEffect(() => {
    if (first || record.guide !== 'receipt') return;
    const reader = createOnboardingReceiptReader(client, record.workspaceId, record.mainWindowId);
    setReceipt(reader.snapshot()); reader.subscribe(setReceipt); void reader.read();
    return reader.dispose;
  }, [first, record.guide, client, record.workspaceId, record.mainWindowId, retry]);
  return <section className="onboarding-guide">
    {first ? <><p>想做什么，和它说吧。</p><Button onClick={() => onDraft(onboardingDraft)}>没想法？放入旅行相册草稿</Button><p className="onboarding-note">只填草稿，不发送。你可以改成自己的话。</p></> : record.guide === 'tour' ? <>
      <h1>接着走，不重来</h1><h2>引导还没看完</h2><p>停在认识界面第 {record.tourStep} 步。继续只框下一个按钮，不再建窗、不发消息。</p>
      <div className="onboarding-actions"><Button variant="primary" onClick={onTour}>继续上次引导</Button><Button onClick={onFinish}>不用带路了</Button></div>
    </> : record.guide === 'intro' ? <>
      <h1>先记住这几件事</h1>
      <h2>你和主 agent 说，它来调配岗位</h2><p>工作区是不同岗位。所有工作区都可以由主 agent 统一调配；没有窗口不等于坏了，需要干活才开副窗。</p>
      <h2>模型可插拔，不用每个岗位登录一遍</h2><p>可用订阅按设备读取；你可以告诉主 agent 哪个模型做什么。只有一家也能开始，API 默认不用。</p>
      <h2>两次点头，再开工</h2><p>功能地图看「做什么」，人话版图看「怎么做」。权限请求看清目标后再允许；审计退回由原单接着修。</p>
      <h2>设置和记录随时找得到</h2><p>工作区齿轮改说明书；窗口设置改这扇窗。设备页看日志、用量；首页「用户指南」能重看。</p>
      <div className="onboarding-actions"><Button variant="primary" onClick={onTour}>带我认一下按钮</Button><Button onClick={onFinish}>知道了，直接聊</Button><Button variant="ghost" onClick={onFullGuide}>看完整版 md</Button></div>
    </> : <>
      <h2>✓ 主窗已就绪</h2><p>{device.name} / {record.workspaceId} · {providerNames[record.model.provider] || record.model.provider}</p>
      {docs ? <div className="onboarding-doc-summary">{docParts.map(part => { const doc = docs.docs[part.key]; return <p key={part.key}><b>{part.title}</b>：{part.key === 'mainAgent' ? mainAgentSummary(docs, record.workspaceId) : claudeUnused(docs, part) ? partState(docs, part).label : !part.source && ['empty', 'missing'].includes(doc.state) ? '未配置，跳过' : `第一次开口时会读 · ${docState(doc, part, docSource(docs, part)).label}`}</p>; })}</div> : error ? <><ErrorState>{error}</ErrorState><Button onClick={() => setRetry(value => value + 1)}>重新读取说明书状态</Button></> : <LoadingState>正在读取说明书状态…</LoadingState>}
      {wakeItems && <p>开窗文件：{wakeItems.length ? `${wakeItems.length} 项 · ${wakeItems.map(item => item.name).join('、')}` : '不带额外文件'}</p>}
      <p>开始聊聊吧。</p><div className="onboarding-actions"><Button variant="primary" onClick={() => save({ ...record, guide: 'intro' })}>先看一页使用指南</Button><Button onClick={onFinish}>直接聊</Button></div>
    </>}
  </section>;
}
