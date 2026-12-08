import argparse
import sys

from lib.appapi import request_json


def main():
    parser = argparse.ArgumentParser(
        prog="mousecrew-tool wt-sweep",
        description="看 App 会清掉哪些用完的工作树；只有主 agent 能用 --yes 现在扫一次。",
    )
    parser.add_argument("--yes", action="store_true", help="现在扫一次（只有主 agent 能用）")
    parser.add_argument("--kept", action="store_true", help="看留着的树为什么留着（一页页翻完）")
    args = parser.parse_args()
    try:
        if args.yes:
            window = request_json("/api/windows/self")
            if not isinstance(window, dict) or not isinstance(window.get("id"), str) or not window["id"]:
                raise RuntimeError("App 没有回窗口 id，没发清理请求")
            result = request_json("/api/main-agent/worktree-sweep", timeout=600, method="POST", agent=window["id"])
        elif args.kept:
            rows, errors = [], []
            cursor = None
            while True:
                path = "/api/worktree-sweep?kept=1" + ("&cursor=%s" % cursor if cursor else "")
                page = request_json(path, timeout=600)
                if not isinstance(page, dict) or not isinstance(page.get("rows"), list):
                    raise RuntimeError("App 的工作树清理回话读不懂")
                rows.extend(page["rows"])
                errors = page.get("errors", [])
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            result = {"rows": rows, "errors": errors}
        else:
            result = request_json("/api/worktree-sweep", timeout=600)
        if not isinstance(result, dict) or not isinstance(result.get("rows"), list):
            raise RuntimeError("App 的工作树清理回话读不懂")
        for row in result["rows"]:
            action = row.get("action")
            label = "删了" if action == "removed" else "空登记已清" if action == "pruned" else "会删" if action == "remove" else "会清空登记" if action == "prune" else "留着"
            print("%s：%s（%s）" % (label, row.get("path", ""), row.get("why", row.get("reason", ""))))
        for error in result.get("errors", []):
            print("仓读不了，跳过：%s" % error.get("repo", ""))
        if args.yes:
            print("删了 %s 棵；恢复清单：%s" % (result.get("removed", 0), result.get("recoveryFile", "")))
            if result.get("stopped"):
                print("这一趟停了：%s" % result["stopped"])
                return 1
        elif args.kept:
            if not result["rows"]:
                print("没有留着的工作树")
        else:
            print("留着 %s 棵（--kept 看为什么）" % result.get("keptCount", 0))
            if not result["rows"]:
                print("没有要删的工作树")
        return 0
    except RuntimeError as error:
        status = getattr(error, "status", None)
        if status == 403:
            error = "App 不让这个窗口现在扫（--yes 只有主 agent 能用）"
        elif status == 409:
            error = "正在清理的那一趟还没结束，等它结束再来"
        print("工作树清理：%s" % error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
