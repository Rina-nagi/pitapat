import React, { useState } from 'react';
import Button, { buttonSizes, buttonVariants } from './Button.jsx';
import IconButton from './IconButton.jsx';
import CloseButton from './CloseButton.jsx';
import TabList from './TabList.jsx';
import Switch from './Switch.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import GroupCard from './GroupCard.jsx';
import Field from './Field.jsx';
import { LoadingState, EmptyState, ErrorState } from './StatusMessage.jsx';
import { Stack, Row, Grid } from './Layouts.jsx';
import Icon from './Icon.jsx';
import CopyStatus from './CopyStatus.jsx';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import ContextMenu from './ContextMenu.jsx';
import useCopyText from './useCopyText.js';
import './component-library.css';

function LibraryCell({ name, description, example, children }) {
  return <Stack as="section" gap="3" className="component-library-cell" data-component={name} aria-labelledby={`component-${name}`}>
    <Stack gap="1">
      <h2 id={`component-${name}`}>{name}</h2>
      <p>{description}</p>
    </Stack>
    {children}
    <code>{example}</code>
  </Stack>;
}

const buttonExamples = {
  primary: ['主要操作', '保存', '每组只突出一个主要动作。'],
  secondary: ['次要操作', '取消', '普通操作用默认样式。'],
  ghost: ['无框操作', '收起日志', '对页面层次影响较小的操作。'],
  danger: ['危险操作', '删除草稿', '删除或断开等高风险操作。'],
  card: ['整行卡片', '打开记录', '整张卡片或整行触发同一个动作，里面不再放按钮。'],
  link: ['链接样式', '重新读取', '看起来像链接但执行动作，跳转则用真正的链接。'],
  menu: ['菜单与选项', '选择成员', '菜单或选项列表管键盘和选择状态，按钮只管这一项。'],
  disclosure: ['折叠开关', '展开详情', '用 aria-expanded 传入展开状态，点击示例可以展开。'],
  tab: ['标签页', '看记录', '放在标签组里；方向键移动焦点，回车或空格切换。'],
  row: ['分组卡里的行', '打开窗口', '放进 GroupCard，一行一个去处；行不带边框，选中用 aria-pressed。'],
  icon: ['图标按钮', '添加', '工具栏只展示图标时，用可访问名称说明动作。'],
};
const buttonStates = Object.freeze({ normal: '正常', hover: '悬停', active: '按下', disabled: '禁用', focus: '键盘焦点' });
const previewMenu = [{ label: '重命名' }, { label: '归档', disabled: true }];

function ButtonSample({ variant, size, render }) {
  const [expanded, setExpanded] = useState(false);
  const [name, action, description] = buttonExamples[variant];
  const id = `gallery-${variant}-${size}`;
  return <Stack as="section" gap="2" className="component-library-cell" data-button-sample={`${variant}/${size}`} aria-labelledby={id}>
    <h3 id={id}>{name} · {size === 'compact' ? '紧凑' : '标准'}</h3>
    <p>{description}</p>
    <Grid gap="2" className="component-library-state-grid">
      {Object.entries(buttonStates).map(([state, caption]) => <Stack key={state} gap="1" data-sample-state={state}>
        <span>{caption}</span>
        {render({ state, action, id: `${id}-${state}`, expanded, toggle: () => setExpanded(value => !value), props: {
          size, disabled: state === 'disabled', inert: ['hover', 'active', 'focus'].includes(state), 'data-button-preview': state,
        } })}
      </Stack>)}
    </Grid>
    {variant === 'disclosure' && <p id={`${id}-normal-panel`} hidden={!expanded}>详情放在开关旁。</p>}
    {variant === 'tab' && <p id={`${id}-normal-panel`} role="tabpanel" aria-labelledby={`${id}-normal`} tabIndex={0}>这里是记录内容。</p>}
    <code>{buttonSnippet(variant, size, action)}</code>
  </Stack>;
}

function buttonSnippet(variant, size, action) {
  if (variant === 'icon') return `<IconButton size="${size}" aria-label="${action}"><Icon name="plus" /></IconButton>`;
  const start = `<Button variant="${variant}" size="${size}"`;
  if (variant === 'tab') return `<TabList aria-label="记录">${start} id="history-tab" aria-selected={selected} aria-controls="history-panel" onClick={selectHistory}>${action}</Button></TabList>`;
  if (variant === 'menu') return `${start} role="menuitem" onClick={chooseMember}>${action}</Button>`;
  if (variant === 'disclosure') return `${start} aria-expanded={open} aria-controls="details" onClick={toggle}>${action}</Button>`;
  return `${start}>${action}</Button>`;
}

function TabListExample({ children }) {
  const [value, setValue] = useState('recent');
  const tabs = [['recent', '最近记录'], ['archived', '已归档']];
  return <Stack gap="2">
    {children(tabs, value, setValue)}
    {tabs.map(([id, label]) => <p key={id} id={`example-panel-${id}`} role="tabpanel" aria-labelledby={`example-tab-${id}`} hidden={value !== id} tabIndex={0}>{label}显示在这里。</p>)}
  </Stack>;
}

const fontLevels = [
  ['aux', '时间、单位、辅助说明'],
  ['control', '按钮、菜单、表单标签'],
  ['body', '聊天正文、普通说明'],
  ['document', '长文档'],
  ['input', '输入内容'],
  ['code', '代码、命令、原始输出'],
  ['section', '分组或弹窗标题'],
  ['page', '页面标题'],
];

function FontLevels() {
  return <Stack as="section" gap="3" aria-labelledby="font-levels-heading">
    <h2 id="font-levels-heading">文字几级</h2>
    {fontLevels.map(([level, purpose]) => <div key={level} className="component-library-font-row" data-font-level={level}>
      <code>{`--font-${level}`}</code>
      <p>{purpose}</p>
      <p style={{ font: `var(--font-${level})/var(--line-${level}) var(--${level === 'code' ? 'mono' : 'ui'})` }}>示例文字 Aa 0123 · 清楚地读一行</p>
    </div>)}
  </Stack>;
}

export default function ComponentLibrary() {
  const [offExample, setOffExample] = useState(false);
  const [onExample, setOnExample] = useState(true);
  const [mode, setMode] = useState('列表');
  const copyExample = useCopyText([]);
  return <Stack as="main" className="component-library" gap="6">
    <Stack as="header" gap="1">
      <h1>组件库</h1>
      <p>这里用的是 App 正在用的组件。可以试状态、按 Tab 看焦点，或选中一行代码抄进页面。</p>
    </Stack>
    <FontLevels />
    <Grid gap="4" className="component-library-cells">
      <LibraryCell name="Button" description="有文字的操作用它。提交时用忙碌态，不能操作时用禁用态。" example={'<Button variant="primary">保存</Button>'}>
        <Row gap="2" className="component-library-row"><Button busy>处理中</Button><Button id="gallery-focus">试键盘焦点</Button></Row>
        <Grid gap="3" className="component-library-button-grid">
          {buttonVariants.flatMap(variant => buttonSizes.map(size => <ButtonSample key={`${variant}/${size}`} variant={variant} size={size} render={({ state, props, action, id, expanded, toggle }) => {
            if (variant === 'tab') return <TabList aria-label={action}><Button {...props} id={id} variant={variant} aria-selected={state === 'normal'} aria-controls={state === 'normal' ? `${id}-panel` : undefined}>{action}</Button></TabList>;
            if (variant === 'menu') return <div role="menu" aria-label={action}><Button {...props} variant={variant} role="menuitem">{action}</Button></div>;
            if (variant === 'disclosure') return <Button {...props} variant={variant} aria-expanded={state === 'normal' && expanded} aria-controls={state === 'normal' ? `${id}-panel` : undefined} onClick={toggle}>{state === 'normal' && expanded ? '收起详情' : action}</Button>;
            return <Button {...props} variant={variant}>{action}</Button>;
          }} />))}
        </Grid>
      </LibraryCell>
      <LibraryCell name="IconButton" description="工具栏里只放图标的操作用它。用 aria-label 说明动作，不只写图标名。" example={'<IconButton aria-label="添加"><Icon name="plus" /></IconButton>'}>
        <Grid gap="3" className="component-library-button-grid">
          {buttonSizes.map(size => <ButtonSample key={size} variant="icon" size={size} render={({ props, action }) => <IconButton {...props} aria-label={action}><Icon name="plus" /></IconButton>} />)}
        </Grid>
      </LibraryCell>
      <LibraryCell name="CloseButton" description="关闭或移除用它，不叠 IconButton。图标大小和可访问名称由入口提供。" example={'<CloseButton iconSize={12} aria-label="关闭标签" onClick={close} />'}>
        <Row gap="3" className="component-library-row">
          {['normal', 'hover', 'focus', 'disabled'].map(state => <Stack key={state} gap="1" data-sample-state={state}>
            <span>{buttonStates[state]}</span>
            <CloseButton iconSize={12} aria-label={`关闭示例 · ${buttonStates[state]}`} disabled={state === 'disabled'} inert={['hover', 'focus'].includes(state)} data-button-preview={state} />
          </Stack>)}
        </Row>
      </LibraryCell>
      <LibraryCell name="TabList" description="用方向键在标签间移动，再用回车或空格打开内容。" example={'<TabList aria-label="记录"><Button variant="tab" id="recent-tab" aria-selected={selected} aria-controls="recent-panel" onClick={selectRecent}>最近记录</Button></TabList>'}>
        <TabListExample>{(tabs, value, select) => <TabList aria-label="记录" className="component-library-tabs">
          {tabs.map(([id, label]) => <Button key={id} variant="tab" id={`example-tab-${id}`} aria-controls={`example-panel-${id}`} aria-selected={value === id} onClick={() => select(id)}>{label}</Button>)}
        </TabList>}</TabListExample>
      </LibraryCell>
      <LibraryCell name="Switch" description="用于立即生效的开关；状态由页面提供。点这里的例子只改变样张。" example={'<Switch aria-label="提醒" aria-checked={enabled} onClick={() => setEnabled(!enabled)} />'}>
        <Row gap="3" className="component-library-row">
          <Row gap="1" className="component-library-row"><Switch aria-label="示例一" aria-checked={offExample} onClick={() => setOffExample(!offExample)} />{offExample ? '开' : '关'}</Row>
          <Row gap="1" className="component-library-row"><Switch aria-label="示例二" aria-checked={onExample} onClick={() => setOnExample(!onExample)} />{onExample ? '开' : '关'}</Row>
          <Row gap="1" className="component-library-row"><Switch aria-label="禁用示例" aria-checked disabled />禁用</Row>
        </Row>
      </LibraryCell>
      <LibraryCell name="SegmentedControl" description="在同一区域内切换少量互斥选项；用按钮的 aria-pressed 标出选中的一项。" example={'<SegmentedControl aria-label="视图"><Button aria-pressed={mode === "列表"} onClick={() => setMode("列表")}>列表</Button><Button aria-pressed={mode === "网格"} onClick={() => setMode("网格")}>网格</Button></SegmentedControl>'}>
        <div><SegmentedControl aria-label="示例视图">
          {['列表', '网格'].map(value => <Button key={value} aria-pressed={mode === value} onClick={() => setMode(value)}>{value}</Button>)}
          <Button disabled>禁用</Button>
        </SegmentedControl></div>
      </LibraryCell>
      <LibraryCell name="GroupCard" description="左栏一组同类的行共用一张卡，行间一条细线，每行不再套边框。行带 28px 头像时加 avatars，细线从头像右边起。" example={'<GroupCard avatars><Button variant="row" aria-pressed={selected === "a"}>…</Button><Button variant="row">…</Button></GroupCard>'}>
        <GroupCard>{['进行中的会议', '另一个会议'].map((value, index) => <Button key={value} variant="row" aria-pressed={index === 0}>{value}</Button>)}</GroupCard>
      </LibraryCell>
      <LibraryCell name="Field" description="单行、下拉和多行表单都走它。给控件稳定的 id，标签、提示和错误就能关联到它。" example={'<Field id="name" label="名称" hint="用容易辨认的名字" />'}>
        <Stack gap="3">
          <Field id="gallery-text" label="单行输入" hint="用容易辨认的名字" defaultValue="草稿" />
          <Field as="select" id="gallery-select" label="下拉选择" defaultValue="all"><option value="all">所有记录</option><option value="recent">最近更新</option></Field>
          <Field as="textarea" id="gallery-multiline" label="多行输入" rows={3} defaultValue={'长一点的文字也可以换行。\n可以继续输入。'} />
          <Field id="gallery-error" label="出错时保留内容" error="示例：名称已被使用，请换一个。" defaultValue="保存失败的草稿" />
          <Field id="gallery-disabled" label="暂不可编辑" disabled defaultValue="已禁用" />
        </Stack>
      </LibraryCell>
      <LibraryCell name="Stack" description="从上到下排一组内容，例如表单项。用 gap 取主题间距。" example={'<Stack gap="3"><p>第一项</p><p>第二项</p></Stack>'}>
        <Stack gap="3"><span className="component-library-item">第一项</span><span className="component-library-item">第二项</span></Stack>
      </LibraryCell>
      <LibraryCell name="Row" description="把相关内容放在同一行，例如标题旁的操作。需要换行时由页面设置。" example={'<Row gap="2"><Button>取消</Button><Button variant="primary">保存</Button></Row>'}>
        <Row gap="2"><Button>取消</Button><Button variant="primary">保存</Button></Row>
      </LibraryCell>
      <LibraryCell name="Grid" description="用网格对齐多项内容。默认一列；要多列，在页面样式用 --grid-columns 设列。" example={'<Grid gap="2"><span>甲</span><span>乙</span></Grid>'}>
        <Grid gap="2" className="component-library-grid-demo">
          {['甲', '乙', '丙', '丁'].map(item => <span key={item} className="component-library-item">{item}</span>)}
        </Grid>
      </LibraryCell>
      <LibraryCell name="CopyStatus" description="复制后的反馈放在按钮旁；成功两秒后收起，失败留到再试。" example={'<CopyStatus>{notice}</CopyStatus>'}>
        <Row gap="2" className="copy-action"><Button onClick={() => copyExample.copy('示例文字')}>复制示例文字</Button><CopyStatus>{copyExample.notice}</CopyStatus></Row>
      </LibraryCell>
      <LibraryCell name="Dialog" description="用于阅读或编辑。标题与弹窗关联，关闭沿页面原有判断。" example={'<Dialog title="记录详情" titleId="detail-title" onCloseRequest={close} />'}>
        <Dialog preview title="记录详情" titleId="gallery-detail-title" closeLabel="关闭示例"><p>这里显示记录的正文。</p></Dialog>
      </LibraryCell>
      <LibraryCell name="ConfirmDialog" description="用于删除或归档等操作。说明后果，默认焦点落在取消。" example={'<ConfirmDialog title="删除草稿？" titleId="delete-title" confirmLabel="删除" onCloseRequest={close} onConfirm={remove} />'}>
        <ConfirmDialog preview title="删除草稿？" titleId="gallery-delete-title" confirmLabel="删除"><p>删除后不能找回这份草稿。</p></ConfirmDialog>
      </LibraryCell>
      <LibraryCell name="ContextMenu" description="鼠标右键靠近指针；菜单键或 Shift+F10 从当前行下方打开。" example={'<ContextMenu request={request} label="记录菜单" items={items} onClose={close} />'}>
        <ContextMenu preview label="记录菜单示例" items={previewMenu} />
      </LibraryCell>
      <LibraryCell name="LoadingState" description="等待读取完成时，说明在读什么。" example={'<LoadingState>正在读取记忆条目…</LoadingState>'}>
        <LoadingState>正在读取记忆条目…</LoadingState>
      </LibraryCell>
      <LibraryCell name="EmptyState" description="确认没有内容时，说明为什么空、怎样补上。" example={'<EmptyState>还没有工作区，先新建一个工作区。</EmptyState>'}>
        <EmptyState>还没有工作区，先新建一个工作区。</EmptyState>
      </LibraryCell>
      <LibraryCell name="ErrorState" description="读取或操作失败时，说明什么没完成、可以怎么继续。" example={'<ErrorState>暂时连不上记忆库，请检查连接后重试。</ErrorState>'}>
        <ErrorState>暂时连不上记忆库，请检查连接后重试。</ErrorState>
      </LibraryCell>
    </Grid>
  </Stack>;
}
