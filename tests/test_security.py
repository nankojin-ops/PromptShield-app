"""セキュリティ・境界・設定整合・非エコーバックテスト（TST-067〜077, 079）。"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import AppConfig, load_config
from app.main import create_app
from app.validator import validate_request_path
from tests.conftest import make_openai_key


async def _call_raw_asgi(
    app: Any,
    *,
    method: str,
    path: str,
    raw_path: bytes | None = None,
    headers: list[tuple[bytes, bytes]] | None = None,
    body: bytes = b"",
) -> tuple[int, dict[str, str], bytes]:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("latin-1") if raw_path is None else raw_path,
        "query_string": b"",
        "headers": headers if headers is not None else [(b"host", b"127.0.0.1:8000")],
    }
    sent_body = False
    status_code = 0
    resp_headers: dict[str, str] = {}
    chunks: list[bytes] = []

    async def receive() -> dict[str, Any]:
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = int(message["status"])
            for k, v in message.get("headers", []):
                resp_headers[k.decode("latin-1").lower()] = v.decode("latin-1")
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    return status_code, resp_headers, b"".join(chunks)


def _assert_security_headers(headers: Any, *, expect_no_store: bool) -> None:
    assert "default-src 'self'" in headers["content-security-policy"]
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["x-frame-options"] == "DENY"
    assert headers["referrer-policy"] == "no-referrer"
    if expect_no_store:
        assert headers["cache-control"] == "no-store"


def test_tst067_non_loopback_rejected() -> None:
    for host in ("0.0.0.0", "::", "192.0.2.1", "example.com"):
        with pytest.raises(ValueError):
            load_config({"PROMPTSHIELD_HOST": host})
        with pytest.raises(ValueError):
            AppConfig(host=host)


@pytest.mark.anyio
async def test_tst068_redirect_slashes_websocket_and_non_canonical_paths(
    client: TestClient,
) -> None:
    # redirect_slashes=False（307 にならない）
    r_slash = client.get("/api/health/", follow_redirects=False)
    assert r_slash.status_code == 404

    # WebSocket 拒否
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/api/health"):
            pass
    assert exc_info.value.code == 1008

    # 生 ASGI スコープ直接呼び出しで //api/health と /api/../api/health を 400 INVALID_PATH
    app = create_app(config=AppConfig())
    for raw_p in ("//api/health", "/api/../api/health"):
        status, hdrs, body = await _call_raw_asgi(app, method="GET", path=raw_p)
        assert status == 400, raw_p
        assert json.loads(body)["error"]["code"] == "INVALID_PATH"
        _assert_security_headers(hdrs, expect_no_store=True)

    # TestClient 経由（httpx）でのエンコード済みトラバーサル / バックスラッシュ
    for encoded_path in ("/api/%2e%2e/api/health", "/api/sessions/%2fabc", "/api\\health"):
        r = client.get(encoded_path, follow_redirects=False)
        assert r.status_code == 400, encoded_path
        assert r.json()["error"]["code"] == "INVALID_PATH"
        _assert_security_headers(r.headers, expect_no_store=True)

    # validator 直接検証
    for bad_path, raw in (
        ("//api/health", b"//api/health"),
        ("/api/../api/health", b"/api/../api/health"),
        ("/api/%2e%2e/api/health", b"/api/%2e%2e/api/health"),
        ("/api/sessions/%2fabc", b"/api/sessions/%2fabc"),
        ("/api\\health", b"/api\\health"),
    ):
        with pytest.raises(Exception) as err:
            validate_request_path(bad_path, raw)
        assert getattr(err.value, "code", None) == "INVALID_PATH"


@pytest.mark.anyio
async def test_tst069_073_duplicate_host_and_content_type_headers() -> None:
    app = create_app(config=AppConfig())
    # 重複 Host -> 403 INVALID_HOST
    status_h, hdrs_h, body_h = await _call_raw_asgi(
        app,
        method="GET",
        path="/api/health",
        headers=[(b"host", b"127.0.0.1:8000"), (b"host", b"127.0.0.1:8000")],
    )
    assert status_h == 403
    assert json.loads(body_h)["error"]["code"] == "INVALID_HOST"
    _assert_security_headers(hdrs_h, expect_no_store=True)

    # 重複 Content-Type -> 415 UNSUPPORTED_MEDIA_TYPE
    status_ct, hdrs_ct, body_ct = await _call_raw_asgi(
        app,
        method="POST",
        path="/api/mask",
        headers=[
            (b"host", b"127.0.0.1:8000"),
            (b"content-type", b"application/json"),
            (b"content-type", b"application/json"),
        ],
        body=b'{"text":"ok"}',
    )
    assert status_ct == 415
    assert json.loads(body_ct)["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"
    _assert_security_headers(hdrs_ct, expect_no_store=True)


def test_tst069_070_071_072_host_origin_referer_sfs_ignored(client: TestClient) -> None:
    # 正当 Host
    for good_host in ("127.0.0.1:8000", "localhost:8000", "[::1]:8000"):
        r = client.get("/api/health", headers={"Host": good_host})
        assert r.status_code == 200, good_host

    # 不正 Host
    bad_hosts = (
        "localhost.:8000",
        "127.1:8000",
        "0x7f000001",
        "0177.0.0.1",
        "[::ffff:127.0.0.1]",
        "evil.example",
    )
    for bad_host in bad_hosts:
        r = client.get("/api/health", headers={"Host": bad_host})
        assert r.status_code == 403, bad_host
        assert r.json()["error"]["code"] == "INVALID_HOST"
        _assert_security_headers(r.headers, expect_no_store=True)

    # X-Forwarded-Host / Forwarded 完全無視
    r_fwd = client.get(
        "/api/health",
        headers={
            "Host": "evil.example",
            "X-Forwarded-Host": "127.0.0.1:8000",
            "Forwarded": "host=127.0.0.1:8000",
        },
    )
    assert r_fwd.status_code == 403

    # Origin / Referer 両方検証
    for hdrs in (
        {"Origin": "http://evil.example"},
        {"Origin": "null"},
        {"Origin": "http://127.0.0.1:9999"},
        {"Origin": "http://127.0.0.1:8000", "Referer": "http://evil.example/page"},
        {"Referer": "http://evil.example/page"},
    ):
        r = client.post("/api/mask", json={"text": "ok"}, headers=hdrs)
        assert r.status_code == 403, hdrs
        assert r.json()["error"]["code"] == "INVALID_ORIGIN"

    # Sec-Fetch-Site 強化
    assert (
        client.post(
            "/api/mask",
            json={"text": "ok"},
            headers={"Sec-Fetch-Site": "same-origin"},
        ).status_code
        == 200
    )
    for bad_sfs in ("same-site", "cross-site", "none"):
        r = client.post("/api/mask", json={"text": "ok"}, headers={"Sec-Fetch-Site": bad_sfs})
        assert r.status_code == 403, bad_sfs
        assert r.json()["error"]["code"] == "CROSS_SITE_REQUEST_BLOCKED"

    assert client.get("/api/health", headers={"Sec-Fetch-Site": "none"}).status_code == 200
    assert client.get("/api/health", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_tst073_075_076_content_type_headers_and_strict_json(client: TestClient) -> None:
    # Content-Type 厳密化（415 でも全セキュリティヘッダ）
    for bad_ct in ("text/plain", "application/json-patch+json", "application/json; charset=utf-16"):
        r = client.post("/api/mask", content=b'{"text":"ok"}', headers={"Content-Type": bad_ct})
        assert r.status_code == 415, bad_ct
        _assert_security_headers(r.headers, expect_no_store=True)
    r_utf8 = client.post(
        "/api/mask",
        content=b'{"text":"ok"}',
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    assert r_utf8.status_code == 200

    # 全レスポンスのセキュリティヘッダ（200, 404, 413, 422, 400）
    _assert_security_headers(client.get("/").headers, expect_no_store=False)
    _assert_security_headers(client.get("/static/app.js").headers, expect_no_store=False)
    _assert_security_headers(client.get("/api/health").headers, expect_no_store=True)
    _assert_security_headers(client.get("/does-not-exist").headers, expect_no_store=True)

    r_413 = client.post("/api/mask", json={"text": "a" * (1_048_576 + 10)})
    assert r_413.status_code == 413
    _assert_security_headers(r_413.headers, expect_no_store=True)

    # 厳密 JSON 解析（NaN / Infinity / -Infinity / 孤立サロゲート / 深ネスト / NUL）
    for bad_body in (
        b'{"text": NaN}',
        b'{"text": Infinity}',
        b'{"text": -Infinity}',
        b'{"text": "\\ud800"}',
        (b"[" * 20000) + (b"]" * 20000),
    ):
        r = client.post("/api/mask", content=bad_body, headers={"Content-Type": "application/json"})
        assert r.status_code == 400, bad_body[:30]
        assert r.json()["error"]["code"] == "INVALID_JSON"
        _assert_security_headers(r.headers, expect_no_store=True)

    r_nul = client.post(
        "/api/mask",
        content=b'{"text": "abc\\u0000def"}',
        headers={"Content-Type": "application/json"},
    )
    assert r_nul.status_code == 422
    _assert_security_headers(r_nul.headers, expect_no_store=True)


@pytest.mark.anyio
async def test_tst074_chunked_json_and_multipart_body_limits_rejected() -> None:
    config = AppConfig(
        max_text_bytes=1024,
        max_excluded_value_bytes=512,
        max_excluded_total_bytes=1024,
        max_json_body_bytes=8192,
        max_custom_terms=10,
        max_term_length=32,
    )
    app = create_app(config=config)

    async def large_stream():
        for _ in range(15):
            yield b"a" * 700

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as ac:
        resp = await ac.post(
            "/api/mask",
            content=large_stream(),
            headers={"Content-Type": "application/json"},
        )
    assert resp.status_code == 413
    assert resp.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"
    _assert_security_headers(resp.headers, expect_no_store=True)

    # 12 MiB 超 chunked multipart 早期拒否
    app_default = create_app(config=AppConfig())
    boundary = "----psboundary"

    async def large_multipart():
        head = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="big.txt"\r\n'
            "Content-Type: text/plain\r\n\r\n"
        ).encode("latin-1")
        yield head
        chunk = b"x" * (1024 * 1024)
        for _ in range(13):
            yield chunk
        yield f"\r\n--{boundary}--\r\n".encode("latin-1")

    transport_mp = httpx.ASGITransport(app=app_default)
    async with httpx.AsyncClient(transport=transport_mp, base_url="http://127.0.0.1:8000") as ac:
        resp_mp = await ac.post(
            "/api/mask/file",
            content=large_multipart(),
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
    assert resp_mp.status_code == 413
    assert resp_mp.json()["error"]["code"] in ("FILE_TOO_LARGE", "PAYLOAD_TOO_LARGE")
    _assert_security_headers(resp_mp.headers, expect_no_store=True)


def test_tst077_no_secret_echo_in_errors_or_logs(
    caplog: pytest.LogCaptureFixture,
    tmp_path: Path,
) -> None:
    secret = make_openai_key("n")
    secret_exc_msg = "UNIQUE_INTERNAL_SECRET_" + ("Z" * 16)
    before_files = sorted(p.name for p in tmp_path.iterdir())
    app = create_app(config=AppConfig())
    with caplog.at_level(logging.DEBUG):
        with TestClient(
            app,
            base_url="http://127.0.0.1:8000",
            raise_server_exceptions=False,
        ) as tc:
            # 正常処理
            r1 = tc.post("/api/mask", json={"text": f"key={secret}"})
            assert r1.status_code == 200
            # バリデーションエラー（不正フィールド混入：値・キー名ともに非エコーバック）
            secret_key = "UNEXPECTED_SECRET_KEY_" + ("Q" * 16)
            r2 = tc.post("/api/mask", json={"text": secret, secret_key: secret})
            assert r2.status_code == 422
            assert secret not in r2.text
            assert secret_key not in r2.text
            assert r2.json()["error"]["detail"] == {"field": "unknown"}
            # 予期しない例外（500 INTERNAL_ERROR）時に str(exc) / Traceback 非露出
            with patch("app.main.mask_text", side_effect=RuntimeError(secret_exc_msg)):
                r500 = tc.post("/api/mask", json={"text": f"key={secret}"})
            assert r500.status_code == 500
            assert r500.json()["error"]["code"] == "INTERNAL_ERROR"
            _assert_security_headers(r500.headers, expect_no_store=True)
            assert secret_exc_msg not in r500.text
            assert secret not in r500.text
            assert "Traceback" not in r500.text
    assert secret not in caplog.text
    assert secret_exc_msg not in caplog.text
    assert "Traceback" not in caplog.text
    assert sorted(p.name for p in tmp_path.iterdir()) == before_files


def test_tst079_app_config_invariants() -> None:
    # 不変条件1: max_excluded_value_bytes > max_excluded_total_bytes
    with pytest.raises(ValueError):
        AppConfig(max_excluded_value_bytes=300_000, max_excluded_total_bytes=200_000)
    # 不変条件2: max_part_size_bytes < max_excluded_total_bytes
    with pytest.raises(ValueError):
        AppConfig(max_part_size_bytes=100_000, max_excluded_total_bytes=200_000)
    # 不変条件3: max_total_form_fields_bytes < max_part_size_bytes
    with pytest.raises(ValueError):
        AppConfig(max_total_form_fields_bytes=500_000, max_part_size_bytes=1_000_000)
    # 不変条件4: multipart_overhead_bytes 不足
    with pytest.raises(ValueError):
        AppConfig(multipart_overhead_bytes=1024)
    # 不変条件5: max_json_body_bytes 不足
    with pytest.raises(ValueError):
        AppConfig(max_json_body_bytes=1024)
    # 不変条件6: max_total_session_bytes < max_excluded_value_bytes
    with pytest.raises(ValueError):
        AppConfig(max_total_session_bytes=10_000, max_excluded_value_bytes=65_536)
