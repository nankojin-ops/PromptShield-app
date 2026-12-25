"""ファイルアップロード・デコード・サニタイズ・Content-Disposition テスト（TST-050〜058）。"""

from __future__ import annotations

import json

from fastapi.testclient import TestClient

from app.config import ALLOWED_EXTENSIONS, EXTENSION_MEDIA_TYPES
from tests.conftest import make_openai_key


def test_tst050_all_9_allowed_extensions_file_and_json_modes(client: TestClient) -> None:
    secret = make_openai_key("f")
    content = f"user=alice@example.test\nAPI_KEY={secret}\n".encode()

    for ext in ALLOWED_EXTENSIONS:
        filename = ".env" if ext == ".env" else f"sample{ext}"
        expected_media = EXTENSION_MEDIA_TYPES[ext]

        r_file = client.post(
            "/api/mask/file",
            files={"file": (filename, content, "application/octet-stream")},
            data={"response_mode": "file"},
        )
        assert r_file.status_code == 200, f"{filename} failed: {r_file.text}"
        assert r_file.headers["content-type"].startswith(expected_media.split(";")[0])
        assert "attachment;" in r_file.headers["content-disposition"]
        assert r_file.headers["x-content-type-options"] == "nosniff"
        assert r_file.headers["cache-control"] == "no-store"
        assert r_file.headers["x-promptshield-mode"] == "placeholder"
        assert r_file.headers["x-promptshield-encoding"] == "utf-8"
        assert int(r_file.headers["x-promptshield-total-detections"]) >= 2
        assert r_file.headers.get("x-promptshield-session-id")
        counts = json.loads(r_file.headers["x-promptshield-category-counts"])
        assert counts.get("EMAIL") == 1
        assert secret not in r_file.text
        if ext == ".env":
            assert 'filename="dotenv_masked.env"' in r_file.headers["content-disposition"]

        r_json = client.post(
            "/api/mask/file",
            files={"file": (filename, content, "application/octet-stream")},
            data={"response_mode": "json"},
        )
        assert r_json.status_code == 200
        body = r_json.json()
        assert body["detected_encoding"] == "utf-8"
        assert secret not in body["masked_text"]
        assert body["download_filename"].endswith(f"_masked{ext}")


def test_tst051_unsupported_extensions(client: TestClient) -> None:
    for bad_name in (".env.local", ".env.production", "malware.exe", "doc.pdf", "noext", ".hidden"):
        r = client.post(
            "/api/mask/file",
            files={"file": (bad_name, b"hello", "application/octet-stream")},
        )
        assert r.status_code == 415, f"{bad_name} -> {r.status_code}"
        assert r.json()["error"]["code"] == "UNSUPPORTED_EXTENSION"


def test_tst052_file_size_over_limits(client: TestClient) -> None:
    too_big = b"a" * (10 * 1024 * 1024 + 1)
    r = client.post(
        "/api/mask/file",
        files={"file": ("big.txt", too_big, "text/plain")},
    )
    assert r.status_code == 413
    assert r.json()["error"]["code"] in ("FILE_TOO_LARGE", "PAYLOAD_TOO_LARGE")

    way_too_big = b"b" * (12 * 1024 * 1024 + 1024)
    r2 = client.post(
        "/api/mask/file",
        files={"file": ("huge.txt", way_too_big, "text/plain")},
    )
    assert r2.status_code == 413


def test_tst053_empty_and_nul_binary_file(client: TestClient) -> None:
    r_empty = client.post(
        "/api/mask/file",
        files={"file": ("empty.txt", b"", "text/plain")},
    )
    assert r_empty.status_code == 400
    assert r_empty.json()["error"]["code"] == "EMPTY_FILE"

    r_nul = client.post(
        "/api/mask/file",
        files={"file": ("bin.txt", b"abc\x00def", "text/plain")},
    )
    assert r_nul.status_code == 400
    assert r_nul.json()["error"]["code"] == "INVALID_FILE_CONTENT"


def test_tst054_utf8_bom_cp932_and_invalid_encoding(client: TestClient) -> None:
    secret = make_openai_key("e")
    bom_env = f"\ufeffAPI_KEY={secret}\n".encode()
    r_bom = client.post(
        "/api/mask/file",
        files={"file": (".env", bom_env, "text/plain")},
        data={"response_mode": "json"},
    )
    assert r_bom.status_code == 200
    assert r_bom.json()["detected_encoding"] == "utf-8-bom"
    assert secret not in r_bom.json()["masked_text"]

    cp932_bytes = "機種依存 ①㈱髙 alice@example.test".encode("cp932")
    r_cp = client.post(
        "/api/mask/file",
        files={"file": ("memo.txt", cp932_bytes, "text/plain")},
        data={"response_mode": "json"},
    )
    assert r_cp.status_code == 200
    assert r_cp.json()["detected_encoding"] == "cp932"
    assert "①㈱髙" in r_cp.json()["masked_text"]
    assert "alice@example.test" not in r_cp.json()["masked_text"]

    # UTF-8 でも cp932 でも厳密デコード不能なバイト列
    r_bad = client.post(
        "/api/mask/file",
        files={"file": ("broken.txt", b"\x81\x20\xff\xfd", "text/plain")},
    )
    assert r_bad.status_code == 400
    assert r_bad.json()["error"]["code"] == "UNSUPPORTED_ENCODING"


def test_tst055_056_057_058_filename_traversal_reserved_and_rfc5987(client: TestClient) -> None:
    # パストラバーサル風
    for raw_name, expected_leaf in (
        ("../../etc/passwd.txt", "passwd_masked.txt"),
        ("..\\windows\\secret.env", "secret_masked.env"),
        ("/tmp/abs.txt", "abs_masked.txt"),
    ):
        r = client.post(
            "/api/mask/file",
            files={"file": (raw_name, b"alice@example.test", "text/plain")},
        )
        assert r.status_code == 200
        cd = r.headers["content-disposition"]
        assert ".." not in cd
        assert f'filename="{expected_leaf}"' in cd

    # Windows 予約名
    for reserved in ("CON.txt", "PRN.env", "NUL.md", "COM1.txt", "lpt1.json"):
        r = client.post(
            "/api/mask/file",
            files={"file": (reserved, b"alice@example.test", "text/plain")},
        )
        assert r.status_code == 200
        cd = r.headers["content-disposition"]
        stem = reserved.split(".")[0]
        assert f'filename="_{stem}_masked.' in cd

    # 日本語・空白・引用符・セミコロン含む名前（CRLF はヘッダインジェクション不可）
    r_jp = client.post(
        "/api/mask/file",
        files={"file": ('議事録 "テスト";v1.txt', b"alice@example.test", "text/plain")},
    )
    assert r_jp.status_code == 200
    cd_jp = r_jp.headers["content-disposition"]
    assert "filename*=UTF-8''" in cd_jp
    assert "\r" not in cd_jp and "\n" not in cd_jp

    # 大文字拡張子 & 複数ドット
    r_upper = client.post(
        "/api/mask/file",
        files={"file": ("data.v1.2.TXT", b"alice@example.test", "text/plain")},
    )
    assert r_upper.status_code == 200
    assert r_upper.headers["content-type"].startswith("text/plain")
    assert 'filename="data_v1_2_masked.txt"' in r_upper.headers["content-disposition"]


def test_tst057_crlf_and_long_filename_sanitization() -> None:
    import re

    from app.validator import build_content_disposition, validate_and_sanitize_filename

    # CRLF 混入ファイル名
    sanitized_crlf = validate_and_sanitize_filename("report\r\nX-Injected: yes.txt")
    cd_crlf = build_content_disposition(sanitized_crlf)
    assert "\r" not in cd_crlf and "\n" not in cd_crlf
    assert "filename=" in cd_crlf and "filename*=UTF-8''" in cd_crlf

    # 120 文字超ファイル名（ASCII filename ステムは 80 文字以内かつ [A-Za-z0-9_-] のみ）
    long_name = ("aB1!_" * 30) + ".txt"
    assert len(long_name) > 120
    sanitized_long = validate_and_sanitize_filename(long_name)
    cd_long = build_content_disposition(sanitized_long)
    match = re.search(r'filename="([^"]+)"', cd_long)
    assert match is not None
    ascii_filename = match.group(1)
    assert ascii_filename.endswith("_masked.txt")
    stem = ascii_filename[: -len("_masked.txt")]
    assert 1 <= len(stem) <= 80
    assert re.fullmatch(r"[A-Za-z0-9_-]+", stem) is not None


def test_cr007_compound_windows_reserved_names() -> None:
    from app.validator import build_content_disposition, validate_and_sanitize_filename

    for raw_name, expected in (
        ("CON.foo.txt", 'filename="_CON_foo_masked.txt"'),
        ("prn.v1.env", 'filename="_prn_v1_masked.env"'),
    ):
        sanitized = validate_and_sanitize_filename(raw_name)
        cd = build_content_disposition(sanitized)
        assert expected in cd, f"{raw_name} -> {cd}"
