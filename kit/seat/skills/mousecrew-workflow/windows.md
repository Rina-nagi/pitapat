# Windows 上

在 Windows 上用 `mousecrew-tool` 这些命令之前读这一份；别处的规矩两个系统一样。

这些命令都在 Git Bash 里敲（`mousecrew-tool` 自己也是 POSIX shell 脚本，PowerShell / cmd 里敲不了）；pi 窗口跑命令用的就是 Git Bash，Claude 窗口装了 Git for Windows（Git Bash）也一样，没装时它退成 PowerShell、这些命令就敲不了。Python 还是 3.9 以上，报缺照它自己那句把人带去装：Windows 从 python.org 装；装了却没进 PATH、或只剩商店占位时，启用 Python 启动器 `py`（python.org 安装包默认勾上，`mousecrew-tool` 会自己认 `py -3`）；⛔ 绕开它另想办法。有几处跟 Mac 不一样（`test-run` 的假家里 `py` 可能认不出 Python、`orphan-tests` 有两列写「?」），见下面「不一样的几处」。

## 不一样的几处

- **`test-run` 的假家里 `py` 可能认不出 Python**：Python 装在 `%LOCALAPPDATA%` 底下（比如 `%LOCALAPPDATA%\Python\pythoncore-3.14-64`）时，`py` 就在那儿找运行时，而 `test-run` 默认的假家把 `LOCALAPPDATA` 指到假家里 ⇒ `py -3` 报 `No runtimes are installed. Try running "py install default" first.`（自动安装被 test-run 关着，不会真去装）。命令里要起 Python（别的装法碰到同样的报错也算），走这两条路：写 `python.exe` 的完整路径（`py -3 -c "import sys;print(sys.executable)"` 打出来的那个），或者给 `test-run` 加 `--real-home`——加了就不再隔离，命令会碰调用窗口自己的家，只在非要 Python 时用。
- **`orphan-tests` 在 Windows 上「CPU」「cwd」两列写「?」**：Windows 上拿不到这两样，`--brief` 里的「在吃 CPU」也是「?」。不是 0，也不是「没找到」；判有没有人管，看那几行有没有对应的进程。
- **Git Bash 里按 Ctrl-C 不一定收得住**：⛔ 当成按一下就收住。收不住时 `mutate` 会留下条子，下一发动同一个文件之前先被拦住、告诉你备份在哪，照它说的放回去。
- **`/tmp` 不一定跟假家走**：`test-run` 起的命令里 Git Bash 的 `/tmp` 可能指到真的 `%TEMP%`，不是这一轮的假家临时目录；这一轮自己的临时目录在 `$TMPDIR`（`$TEMP`、`$TMP` 的值也是它）。⛔ 假定 `/tmp` 是这一轮自己的，要临时目录用 `$TMPDIR`。
