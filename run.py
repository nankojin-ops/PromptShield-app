"""PromptShield ローカル Web アプリの起動エントリポイント。"""

from __future__ import annotations

import argparse
import errno
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections.abc import Callable, Sequence
from dataclasses import replace

import uvicorn

from app.config import (
    PORT_FALLBACK_END,
    PORT_FALLBACK_START,
    is_loopback_host,
    load_config,
    normalize_host_for_loopback,
)
from app.main import create_app


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """起動時 CLI 引数を解析する。"""
    parser = argparse.ArgumentParser(
        description="完全ローカル個人情報・機密マスキング＆復元アプリ PromptShield を起動します。"
    )
    parser.add_argument(
        "--host",
        default=None,
        help="待ち受けホスト（ループバックアドレスのみ許可: 127.0.0.1 / localhost / ::1）",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help=(
            "待ち受けポート（1〜65535）。未指定時に使用中なら 8001〜8010 を自動探索します。"
        ),
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="起動後のブラウザ自動オープンを無効化します。",
    )
    return parser.parse_args(argv)


def _create_bound_socket(host: str, port: int) -> socket.socket:
    """指定ホスト・ポートに bind() 済みソケットを作成する（Windows では SO_REUSEADDR 非使用）。"""
    normalized = normalize_host_for_loopback(host)
    if normalized == "localhost":
        family = socket.AF_INET
        bind_host = "127.0.0.1"
    elif ":" in normalized:
        family = socket.AF_INET6
        bind_host = normalized
    else:
        family = socket.AF_INET
        bind_host = normalized

    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if sys.platform != "win32":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((bind_host, port))
        sock.listen(128)
        sock.setblocking(False)
        return sock
    except BaseException:
        sock.close()
        raise


def bind_available_socket(
    host: str,
    preferred_port: int,
    *,
    allow_fallback: bool,
) -> socket.socket:
    """空きポートに bind() 済みソケットを確保する（TOCTOU 防止）。"""
    if not (1 <= preferred_port <= 65535):
        raise ValueError("ポート番号は 1〜65535 の範囲で指定してください。")

    candidates = [preferred_port]
    if allow_fallback:
        for port in range(PORT_FALLBACK_START, PORT_FALLBACK_END + 1):
            if port != preferred_port:
                candidates.append(port)

    last_error: OSError | None = None
    for port in candidates:
        try:
            return _create_bound_socket(host, port)
        except OSError as exc:
            last_error = exc
            if exc.errno in (errno.EADDRINUSE, 10048) and allow_fallback:
                continue
            raise

    if last_error is not None:
        raise last_error
    raise OSError(errno.EADDRINUSE, "利用可能なポートが見つかりませんでした。")


def format_url_from_sockname(sock: socket.socket) -> str:
    """bind 済みソケットの getsockname() に基づいて安全にアクセス URL を生成する。"""
    sockname = sock.getsockname()
    ip = str(sockname[0])
    port = int(sockname[1])
    if sock.family == socket.AF_INET6 or ":" in ip:
        return f"http://[{ip}]:{port}"
    return f"http://{ip}:{port}"


def _format_url(host: str, port: int) -> str:
    normalized = normalize_host_for_loopback(host)
    if ":" in normalized:
        return f"http://[{normalized}]:{port}"
    return f"http://{normalized}:{port}"


def wait_for_health_and_open_browser(
    base_url: str,
    *,
    timeout_seconds: float = 10.0,
    poll_interval: float = 0.2,
    stop_event: threading.Event | None = None,
    opener_factory: Callable[[], urllib.request.OpenerDirector] | None = None,
    browser_opener: Callable[[str], object] | None = None,
) -> bool:
    """プロキシを迂回して /api/health が 200 を返すまで待機し、成功時にブラウザを開く。"""
    health_url = f"{base_url}/api/health"
    opener = (
        opener_factory()
        if opener_factory is not None
        else urllib.request.build_opener(urllib.request.ProxyHandler({}))
    )
    open_browser = browser_opener if browser_opener is not None else webbrowser.open
    deadline = time.monotonic() + max(0.0, timeout_seconds)

    while time.monotonic() < deadline:
        if stop_event is not None and stop_event.is_set():
            return False
        try:
            with opener.open(health_url, timeout=1.0) as resp:
                if getattr(resp, "status", 0) == 200:
                    open_browser(base_url)
                    return True
        except (urllib.error.URLError, OSError, TimeoutError):
            pass
        time.sleep(poll_interval)
    return False


def main(argv: Sequence[str] | None = None) -> int:
    """アプリケーションを起動する。"""
    args = parse_args(argv)

    try:
        config = load_config()
    except ValueError as exc:
        print(f"設定エラー: {exc}", file=sys.stderr)
        return 1

    host = config.host if args.host is None else args.host.strip()
    if not is_loopback_host(host):
        print(
            "セキュリティ上の理由により、待ち受けホストはループバックアドレス"
            "（127.0.0.1 / localhost / ::1）のみ指定できます。",
            file=sys.stderr,
        )
        return 1
    host = normalize_host_for_loopback(host)

    allow_fallback = args.port is None
    preferred_port = config.port if args.port is None else args.port
    if not (1 <= preferred_port <= 65535):
        print("ポート番号は 1〜65535 の範囲で指定してください。", file=sys.stderr)
        return 1

    try:
        sock = bind_available_socket(host, preferred_port, allow_fallback=allow_fallback)
    except OSError as exc:
        print(
            f"ポート {preferred_port} の待受準備に失敗しました（使用中または権限不足）: {exc}",
            file=sys.stderr,
        )
        return 1

    url = format_url_from_sockname(sock)
    actual_port = int(sock.getsockname()[1])
    no_browser = config.no_browser or bool(args.no_browser)
    effective_config = replace(config, host=host, port=actual_port, no_browser=no_browser)

    app = create_app(config=effective_config)
    print(f"PromptShield を起動しました: {url}")
    print("完全ローカル動作中（外部通信ゼロ）。終了するには Ctrl+C を押してください。")

    stop_event = threading.Event()
    if not no_browser:
        browser_thread = threading.Thread(
            target=wait_for_health_and_open_browser,
            args=(url,),
            kwargs={"stop_event": stop_event},
            name="open-browser",
            daemon=True,
        )
        browser_thread.start()

    uvicorn_config = uvicorn.Config(
        app=app,
        host=host,
        port=actual_port,
        log_level="warning",
        access_log=False,
    )
    server = uvicorn.Server(uvicorn_config)
    try:
        server.run(sockets=[sock])
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        try:
            sock.close()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
