import argparse
import os
import pathlib
import shutil
import sys

from lib.appapi import request_json


def main():
    parser = argparse.ArgumentParser(
        prog="mousecrew-tool selfcheck",
        description="检查 App 自带工作流工具的运行环境。",
    )
    parser.parse_args()

    failed = False
    version = "%d.%d.%d" % sys.version_info[:3]
    print("Python: %s（满足 3.9+）" % version)
    print("工具目录: %s" % pathlib.Path(__file__).resolve().parent)

    git = shutil.which("git")
    if git:
        print("git: 找到 %s" % git)
    else:
        print("git: 没找到（需要安装 Git）")
        failed = True

    token_present = bool(os.environ.get("MOUSECREW_TOKEN"))
    print("窗口令牌: %s" % ("有" if token_present else "没有（缺少 MOUSECREW_TOKEN）"))
    if not token_present:
        failed = True

    try:
        window = request_json("/api/windows/self")
        window_id = window.get("id") if isinstance(window, dict) else None
        if not window_id:
            raise RuntimeError("App 接口返回状态码 200，但没有窗口 id")
        print("App 接口: 窗口 %s" % window_id)
    except RuntimeError as error:
        print("App 接口: %s" % error)
        failed = True

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
