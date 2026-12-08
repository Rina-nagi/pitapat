import http.client
import json
import os
import socket
import urllib.error
import urllib.parse
import urllib.request


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


def request_json(path, timeout=15, *, method="GET", agent=None):
    missing = [name for name in ("MOUSECREW_URL", "MOUSECREW_TOKEN") if not os.environ.get(name)]
    if missing:
        raise RuntimeError("不在 App 窗口里：缺少 " + "、".join(missing))

    try:
        parsed = urllib.parse.urlsplit(os.environ["MOUSECREW_URL"])
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError
        port = parsed.port
        host = parsed.hostname
    except (UnicodeError, ValueError):
        raise RuntimeError("App 地址无效") from None
    host_port = "%s:%s" % (host, port) if port else host
    url = os.environ["MOUSECREW_URL"].rstrip("/") + "/" + path.lstrip("/")
    headers = {"Authorization": "Bearer " + os.environ["MOUSECREW_TOKEN"]}
    if agent is not None:
        headers["X-Mousecrew-Agent"] = agent
    request = urllib.request.Request(url, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            status = response.getcode()
            body = response.read()
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            failure = RuntimeError("App 不认这个令牌（窗口可能已经收掉）")
        elif error.code == 404:
            failure = RuntimeError("App 里没有这个东西：%s" % path)
        else:
            failure = RuntimeError("App 接口返回状态码 %s" % error.code)
        failure.status = error.code
        raise failure from None
    except (socket.timeout, TimeoutError):
        raise RuntimeError("App 后台 %s 秒没有回" % timeout) from None
    except urllib.error.URLError as error:
        if isinstance(error.reason, (socket.timeout, TimeoutError)):
            raise RuntimeError("App 后台 %s 秒没有回" % timeout) from None
        raise RuntimeError("连不上 App 后台 %s" % host_port) from None
    except http.client.HTTPException:
        raise RuntimeError("App 接口通信失败，连不上 App 后台 %s" % host_port) from None
    except (UnicodeError, ValueError):
        raise RuntimeError("App 请求参数无效") from None
    except OSError:
        raise RuntimeError("连不上 App 后台 %s" % host_port) from None

    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise RuntimeError("App 接口返回状态码 %s，但不是 JSON" % status) from None
