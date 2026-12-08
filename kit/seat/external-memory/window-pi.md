## 三、召回怎么接

**Pi 窗口**（你跑在 pi 里）：写一个扩展 `.mousecrew/external-memory/pi-extension.mjs`，App 开着外部记忆库时会加载它。这个工作区点过「接入」以后，App 每次起 Pi 窗口都加载它；写完等这个窗口下次起来才生效，验收照第六节直接调；App 只交给它 `before_agent_start`、只收回 `message`；载入出错、或某一轮等异步回包超过 5 秒，App 跳过它、照常聊、记一行日志。这 5 秒只管等回包：扩展里自己要是在同步算东西（死循环这类）卡住，这扇窗照样卡住。这份扩展在小机的窗口里直接跑，能做的事和你自己运行的程序一样，别把它当成受限的地方来写。

写法：

```js
export default function (pi) {
  pi.on('before_agent_start', async (event) => {
    if (event.messageType !== 'user') return;
    // 用 event.prompt 去搜；搜到了：
    // return { message: { customType: 'external-memory', content: '要塞的字', display: false } };
  });
}
```

扩展里调这套库用 `node:child_process` 的 `execFile`，命令写绝对路径、带 `timeout`。工作区路径用开头给的绝对路径。别在扩展载入时起进程或定时器。
