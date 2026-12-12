const MINUTE = 60 * 1000;

const me = (id, text, extra = {}) => ({ id, side: 'me', text, messageId: `m-${id}`, ...extra });
const mouse = (id, text, extra = {}) => ({ id, side: 'mouse', text, ...extra });
const turns = list => list.map(turn => ({ type: 'turn', turn }));
const since = seconds => ({ type: 'connected', at: Date.now() - seconds * 1000 });
const phase = name => ({ type: 'phase', phase: name });

const A3 = '跳过的两个是真模型那格，要先下好模型才跑。它在你那台 Windows 上补跑过一次，也过了。';
const T = {
  q1: me('q1', '小鼠，语音那张单交了吗'),
  a1: mouse('a1', '交了，昨晚一点多交的审，还在等审。'),
  q2: me('q2', '那你帮我看一眼它测试是不是全绿的'),
  a2: mouse('a2', '看了。Mac 那边全过；你那台 Windows 挑了四份，三十六个过、两个跳过，没有红的。', { tools: ['读了交付说明'] }),
  q3: me('q3', '跳过的两个是什么'),
  a3: mouse('a3', A3),
};
const RQ = me('rq', '把预览的端口改成 8080 吧');

function longCall() {
  const start = Date.now() - 41 * MINUTE;
  const early = [
    me('l1', '先看一下昨天那个语音单'),
    mouse('l2', '好。那张单改了三处：断点续传、跟着改验收、服务器包只做静态检查。'),
    me('l3', '断点续传是我那台 Windows 太慢那个吧'),
    mouse('l4', '对，你那台 Windows 801 秒只下到 56MB，所以改成断了从断点接着下。', { tools: ['读了工单'] }),
    me('l5', '嗯嗯，那现在下一份要多久'),
    mouse('l6', '照 70KB/s 算，整份要五十多分钟；Mac 这边十几秒。'),
  ].map((turn, index) => ({ ...turn, at: start + index * 20000 }));
  const later = [
    me('l7', '好慢啊……那换个国内的源呢'),
    mouse('l8', '有一个国内镜像，同一份文件，我试过能到 2MB/s 左右，要我把它加进下载源吗？'),
    me('l9', '加吧，放在最前面'),
    mouse('l10', '加好了，下次下载先走它，连不上再退回原来那几个。'),
  ].map((turn, index) => ({ ...turn, at: start + 7 * MINUTE + index * 20000 }));
  return [since(41 * 60 + 8), phase('speak'), ...turns([...early, ...later])];
}

const LONG_WORD = 'supercalifragilisticexpialidocious-pneumonoultramicroscopicsilicovolcanoconiosis';
const LONG_NAME = '很长很长的工作区名字用来看会不会撑破通话弹窗的标题和顶栏的排版这一行一共要凑够六十个字才算数的那种名字好了吧';

const CODE_REPLY = '端口在 vite.config.js 里，改成这样：\n```js\nexport default {\n  server: {\n    port: 8080,\n  },\n};\n```\n改好了，**重启一下预览**就生效。';
const TABLE_REPLY = '三台机器的结果：\n| 机器 | 过 | 跳过 |\n|---|--:|--:|\n| Mac | 36 | 0 |\n| Windows | 34 | 2 |\n| 服务器 | 12 | 0 |\n\n跳过的两个要先下好模型才跑。';
const URL_REPLY = '文档在这：\nhttps://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-multi-stream-input\n里面说一条连接最多开 5 段，别的可以看 https://elevenlabs.io/docs 首页。';
const LONG_REPLY = '看完了，三件事。\n\n第一，`npm test` 在 Mac 上全过；你那台 Windows 跳过了两个：\n| 测试 | 结果 |\n|---|---|\n| 转字模型 | 跳过 |\n| 判停 | 跳过 |\n\n第二，下载源我加了国内镜像，**放在最前面**：\n```json\n{\n  "sources": [\n    "https://mirror.example.cn/sensevoice",\n    "https://huggingface.co/sensevoice"\n  ]\n}\n```\n第三，限流的说明在这：\nhttps://docs.anthropic.com/en/api/rate-limits\n大概就是这样，你要我先改哪个？';
const BARE_TABLE_REPLY = '我看了一下。结果 | 次数\n--- | ---\n过 | 36\n跳过 | 2\n\n就这些。';
const cut = (text, mark) => text.slice(0, text.indexOf(mark) + mark.length);
const replyScene = (file, reply, extra, speaking = true) => ({ file, events: [since(250), phase(speaking ? 'speak' : 'listen'), ...turns([me('cq', '帮我看一下'), mouse('ca', reply, extra)])] });

const scenes = [
  { file: '01-接通中.png', events: [] },
  { file: '02-在听.png', events: [since(161), phase('listen'), ...turns([T.q1, T.a1, { ...T.q2, hearing: true }])] },
  { file: '03-在想.png', events: [since(164), phase('think'), ...turns([T.q1, T.a1, T.q2, mouse('a2', '', { thinking: true })])] },
  { file: '04-在说.png', events: [since(192), phase('speak'), ...turns([T.q1, T.a1, T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('它') }])] },
  { file: '05-被打断.png', events: [since(195), phase('listen'), ...turns([T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('上补跑'), interrupted: true }, me('q4', '等一下，下模型要多久来着', { hearing: true })])] },
  { file: '06-静音中.png', events: [since(242), phase('listen'), { type: 'muted', muted: true }, ...turns([T.q3, T.a3, me('q5', '好，你等我一下，我去倒杯水'), mouse('a5', '好，我在。')])] },
  { file: '07-打了很久往上翻.png', events: longCall(), act: 'scroll-up' },
  { file: '08-撤回先确认.png', events: [since(320), phase('listen'), ...turns([T.q1, T.a1, RQ, mouse('ra', '好，改成 8080 了，在 vite.config.js 第 12 行。要我重启一下预览吗？')])], act: 'retract' },
  { file: '10-撤回以后.png', keep: true, act: 'confirm-retract' },
  { file: '09-撤回鼠正在说.png', events: [since(318), phase('speak'), { type: 'running', running: true }, ...turns([T.q1, T.a1, RQ, mouse('ra', '好，我去改，端口在 vite.config.js 里……', { spokenTo: '好，我去改，端口在'.length })])], act: 'retract-while-speaking' },
  { file: '11-这扇窗口撤不了.png', retract: false, events: [since(65), phase('listen'), ...turns([T.q1, T.a1])] },
  { file: '12-没有麦克风权限.png', events: [{ type: 'problem', problem: { kind: 'microphone', message: '在「系统设置 → 隐私与安全性 → 麦克风」里打开 Pitapat，再重新拨打。' } }] },
  { file: '13-转字模型正在下.png', events: [{ type: 'problem', problem: { kind: 'model-downloading', progress: { done: 56.2 * 1024 * 1024, total: 239.5 * 1024 * 1024, speed: 70 * 1024, eta: 45 * 60 }, onlineAvailable: true } }] },
  { file: '14-模型下载失败.png', events: [{ type: 'problem', problem: { kind: 'model-failed', message: '几个下载源都连不上。', onlineAvailable: true } }] },
  { file: '15-key不对额度用完.png', events: [since(400), phase('listen'), ...turns([T.q1, T.a1, me('q6', '', { error: { kind: 'transcribe', message: '11lab key 不对。' } }), me('q7', '我刚说的你听到了吗'), mouse('a7', '听到了这句，上一句没转出来，你再说一遍？', { error: { kind: 'speak', message: '11lab 额度用完了。' } })])] },
  { file: '16-模型那边出错.png', events: [since(422), phase('listen'), ...turns([T.q2, T.a2, me('q8', '那帮我把它的交付说明念一下'), mouse('a8', '', { error: { kind: 'model', message: '请求太多，被限流了（429）。' } })])] },
  { file: '17-连接断了正在重连.png', events: [since(495), phase('listen'), ...turns([T.q2, T.a2, T.q3]), { type: 'connection', connection: { state: 'reconnecting', attempt: 2 } }] },
  { file: '18-重连不上.png', events: [since(521), phase('listen'), ...turns([T.q2, T.a2, T.q3]), { type: 'connection', connection: { state: 'dropped', message: '连不上后台。' } }] },
  replyScene('40-代码块-念到一半.png', CODE_REPLY, { spokenTo: CODE_REPLY.indexOf('```') }),
  replyScene('41-代码块-念完.png', CODE_REPLY, {}, false),
  replyScene('42-代码块-正在长.png', cut(CODE_REPLY, '    po'), { spokenTo: CODE_REPLY.indexOf('```') }),
  replyScene('43-表格-念到一半.png', TABLE_REPLY, { spokenTo: TABLE_REPLY.indexOf('|') }),
  replyScene('44-表格-念完.png', TABLE_REPLY, {}, false),
  replyScene('45-表格-正在长.png', cut(TABLE_REPLY, '| Win'), { spokenTo: TABLE_REPLY.indexOf('|') }),
  replyScene('46-网址-念到一半.png', URL_REPLY, { spokenTo: URL_REPLY.indexOf('别的') }),
  replyScene('47-网址-念完.png', URL_REPLY, {}, false),
  replyScene('48-网址-正在长.png', cut(URL_REPLY, 'api-ref'), { spokenTo: URL_REPLY.indexOf('https') }),
  replyScene('49-长回复-念到一半.png', LONG_REPLY, { spokenTo: LONG_REPLY.indexOf('第二') }),
  replyScene('50-长回复-念完.png', LONG_REPLY, {}, false),
  replyScene('51-长回复-正在长.png', cut(LONG_REPLY, '"https://mirror'), { spokenTo: LONG_REPLY.indexOf('第二') }),
  replyScene('53-行首没竖线的表格-念到一半.png', BARE_TABLE_REPLY, { spokenTo: BARE_TABLE_REPLY.indexOf('结果') }),
  replyScene('54-有竖线的行等下一行.png', cut(BARE_TABLE_REPLY, '次数'), { spokenTo: BARE_TABLE_REPLY.indexOf('结果') }),
  { file: '22-换背景.png', events: [since(161), phase('listen'), ...turns([T.q1, T.a1, T.q2])], act: 'background-menu' },
  { file: '30-按钮几种样子.png', events: [since(161), phase('listen'), ...turns([T.q1, T.a1])], act: 'controls' },
  { file: '23-换了背景以后.png', events: [since(192), phase('speak'), ...turns([T.q1, T.a1, T.q2, T.a2, T.q3, T.a3])], act: 'pick-background' },
  { file: '23b-照片上在说.png', events: [since(192), phase('speak'), ...turns([T.q1, T.a1, T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('它') }])] },
  replyScene('52-照片上长回复念到一半.png', LONG_REPLY, { spokenTo: LONG_REPLY.indexOf('第二') }),
  { file: '长名字长英文词.png', name: LONG_NAME, events: [since(90), phase('listen'), ...turns([me('w1', `这个路径打不开：projects/demo/desktop/renderer/src/call/${LONG_WORD}.jsx`), mouse('w2', `${LONG_WORD} 这个词太长了，我把它折行显示。`)])] },
];

module.exports = { scenes, LONG_NAME };
