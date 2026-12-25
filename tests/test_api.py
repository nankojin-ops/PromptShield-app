"""API エンドポイント結合テスト（TST-035, 036, 038, 041〜049, 066, 080）。"""

from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from app.config import AppConfig
from app.main import create_app
from tests.conftest import make_openai_key, make_pem_block


def test_tst035_presets_and_invalid_preset(client: TestClient) -> None:
    cfg = client.get("/api/config")
    assert cfg.status_code == 200
    assert len(cfg.json()["presets"]) == 3

    text = "mail=a@example.test tel=090-1234-5678 ip=127.0.0.1"
    r_std = client.post("/api/mask", json={"text": text, "preset": "standard"})
    assert r_std.status_code == 200
    assert set(r_std.json()["category_counts"].keys()) == {"EMAIL", "PHONE"}

    r_strict = client.post("/api/mask", json={"text": text, "preset": "strict"})
    assert r_strict.status_code == 200
    assert set(r_strict.json()["category_counts"].keys()) == {"EMAIL", "PHONE", "IP"}

    r_dev = client.post("/api/mask", json={"text": text, "preset": "developer"})
    assert r_dev.status_code == 200
    assert set(r_dev.json()["category_counts"].keys()) == {"EMAIL"}

    r_bad = client.post("/api/mask", json={"text": text, "preset": "invalid_preset"})
    assert r_bad.status_code == 422
    assert r_bad.json()["error"]["code"] == "VALIDATION_ERROR"


def test_tst036_041_042_043_session_lifecycle_and_no_original_leak(client: TestClient) -> None:
    secret = make_openai_key("q")
    r_mask = client.post("/api/mask", json={"text": f"token={secret}"})
    assert r_mask.status_code == 200
    sid = r_mask.json()["session_id"]
    assert sid == sid.lower()
    assert uuid.UUID(sid).version == 4

    # GET /api/sessions/{id} は原文非返却
    r_info = client.get(f"/api/sessions/{sid}")
    assert r_info.status_code == 200
    assert r_info.headers.get("cache-control") == "no-store"
    assert secret not in r_info.text
    assert r_info.json()["placeholders"] == ["[SECRET_1]"]

    # 不正 ID 形式（../foo, 空文字, not-a-uuid, 大文字UUID）と非エコーバック
    for bad_id in ("not-a-uuid", sid.upper(), "../foo", ""):
        r_unm = client.post("/api/unmask", json={"session_id": bad_id, "text": "[SECRET_1]"})
        assert r_unm.status_code == 400
        assert r_unm.json()["error"]["code"] == "INVALID_SESSION_ID"
        if bad_id:
            assert bad_id not in r_unm.text
    for bad_path_id in ("not-a-uuid", sid.upper()):
        r_get = client.get(f"/api/sessions/{bad_path_id}")
        assert r_get.status_code == 400
        assert r_get.json()["error"]["code"] == "INVALID_SESSION_ID"
        assert bad_path_id not in r_get.text
        r_del_bad = client.delete(f"/api/sessions/{bad_path_id}")
        assert r_del_bad.status_code == 400
        assert r_del_bad.json()["error"]["code"] == "INVALID_SESSION_ID"
        assert bad_path_id not in r_del_bad.text

    # DELETE 後の再アクセスは全て 404
    r_del = client.delete(f"/api/sessions/{sid}")
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True
    assert client.get(f"/api/sessions/{sid}").status_code == 404
    assert client.delete(f"/api/sessions/{sid}").status_code == 404
    r_unm_del = client.post("/api/unmask", json={"session_id": sid, "text": "[SECRET_1]"})
    assert r_unm_del.status_code == 404

    # 不存在の正当 UUIDv4
    missing_id = str(uuid.uuid4())
    assert client.get(f"/api/sessions/{missing_id}").status_code == 404


def test_tst002_api_redacted_mode_no_session(client: TestClient) -> None:
    secret = make_openai_key("p")
    res = client.post(
        "/api/mask",
        json={"text": f"mail=a@example.test key={secret}", "mode": "redacted"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["session_id"] is None
    assert body["expires_at"] is None
    assert body["remaining_seconds"] is None
    assert "[REDACTED]" in body["masked_text"]
    assert "a@example.test" not in body["masked_text"]
    assert secret not in body["masked_text"]


def test_tst004_session_isolation(client: TestClient) -> None:
    r1 = client.post("/api/mask", json={"text": "alice@example.test extra@example.test"})
    r2 = client.post("/api/mask", json={"text": "bob@example.test"})
    assert r1.status_code == 200 and r2.status_code == 200
    s1 = r1.json()["session_id"]
    s2 = r2.json()["session_id"]
    assert s1 != s2

    unm2 = client.post("/api/unmask", json={"session_id": s2, "text": "[EMAIL_1] [EMAIL_2]"})
    assert unm2.status_code == 200
    body2 = unm2.json()
    assert body2["restored_text"] == "bob@example.test [EMAIL_2]"
    assert "alice@example.test" not in body2["restored_text"]
    assert "extra@example.test" not in body2["restored_text"]
    assert body2["unmatched_placeholders"] == ["[EMAIL_2]"]


def test_tst038_lru_50_sessions(client: TestClient) -> None:
    sids: list[str] = []
    for i in range(50):
        r = client.post("/api/mask", json={"text": f"user{i}@example.test"})
        assert r.status_code == 200
        sids.append(r.json()["session_id"])

    # S1 を参照して LRU 末尾へ移動
    assert client.get(f"/api/sessions/{sids[0]}").status_code == 200
    # S51 作成で S2 が退去される
    r51 = client.post("/api/mask", json={"text": "user51@example.test"})
    assert r51.status_code == 200
    assert client.get(f"/api/sessions/{sids[1]}").status_code == 404
    assert client.get(f"/api/sessions/{sids[0]}").status_code == 200
    assert client.get("/api/health").json()["active_sessions"] == 50


def test_tst044_046_047_048_unmask_limits_and_remask(client: TestClient) -> None:
    # 正常復元 & 未一致 100 / 101 種（デフォルト 10 MiB 出力上限）
    r_mask = client.post("/api/mask", json={"text": "alice@example.test"})
    sid = r_mask.json()["session_id"]

    r_ok = client.post("/api/unmask", json={"session_id": sid, "text": "hello [EMAIL_1]"})
    assert r_ok.status_code == 200
    assert r_ok.json()["restored_text"] == "hello alice@example.test"
    assert r_ok.json()["restored_count"] == 1
    assert r_ok.json()["unmatched_count"] == 0
    assert r_ok.json()["unmatched_truncated"] is False

    tokens_100 = " ".join(f"[EMAIL_{i}]" for i in range(2, 102))
    r_100 = client.post("/api/unmask", json={"session_id": sid, "text": tokens_100})
    assert r_100.status_code == 200
    assert len(r_100.json()["unmatched_placeholders"]) == 100
    assert r_100.json()["unmatched_count"] == 100
    assert r_100.json()["unmatched_truncated"] is False

    tokens_101 = " ".join(f"[EMAIL_{i}]" for i in range(2, 103))
    r_101 = client.post("/api/unmask", json={"session_id": sid, "text": tokens_101})
    assert r_101.status_code == 200
    assert len(r_101.json()["unmatched_placeholders"]) == 100
    assert r_101.json()["unmatched_count"] == 101
    assert r_101.json()["unmatched_truncated"] is True

    # 2項目検出中に1項目のみ除外して再マスク（改行正規化・新規UUID・旧セッション不変）
    multiline = "mail=alice@example.test\r\nsecret: |\r\n  line1_secret\r\n  line2_secret"
    r_orig = client.post("/api/mask", json={"text": multiline})
    assert r_orig.status_code == 200
    sid_orig = r_orig.json()["session_id"]
    orig_placeholders = client.get(f"/api/sessions/{sid_orig}").json()["placeholders"]
    assert set(orig_placeholders) == {"[EMAIL_1]", "[SECRET_1]"}

    lf_val = "  line1_secret\n  line2_secret"
    r_remask = client.post(
        "/api/mask",
        json={
            "text": multiline,
            "excluded_items": [{"category": "SECRET", "value": lf_val}],
        },
    )
    assert r_remask.status_code == 200
    sid_new = r_remask.json()["session_id"]
    assert sid_new is not None and sid_new != sid_orig
    assert r_remask.json()["total_detections"] == 1
    assert "line1_secret" in r_remask.json()["masked_text"]
    assert "alice@example.test" not in r_remask.json()["masked_text"]

    # 旧セッションの内容は書き換わっていないこと（GET / unmask の双方で確認）
    assert set(client.get(f"/api/sessions/{sid_orig}").json()["placeholders"]) == {
        "[EMAIL_1]",
        "[SECRET_1]",
    }
    r_orig_unm = client.post(
        "/api/unmask",
        json={"session_id": sid_orig, "text": "[EMAIL_1] [SECRET_1]"},
    )
    assert r_orig_unm.status_code == 200
    assert "alice@example.test" in r_orig_unm.json()["restored_text"]
    assert "line1_secret" in r_orig_unm.json()["restored_text"]

    # 復元出力膨張上限 (1024B)
    small_app = create_app(config=AppConfig(max_restored_text_bytes=1024))
    with TestClient(small_app, base_url="http://127.0.0.1:8000") as tc:
        long_secret = make_openai_key("m") + ("x" * 200)
        r_big = tc.post("/api/mask", json={"text": f"API_KEY={long_secret}"})
        sid_big = r_big.json()["session_id"]
        r_bomb = tc.post("/api/unmask", json={"session_id": sid_big, "text": "[SECRET_1] " * 10})
        assert r_bomb.status_code == 413
        assert r_bomb.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


def test_tst049_large_pem_and_tst080_excluded_total_limit(client: TestClient) -> None:
    # 65,537 B 超の PEM
    body_lines = ["A" * 64 for _ in range(1050)]
    big_pem = make_pem_block("RSA PRIVATE KEY", body_lines)
    assert len(big_pem.encode("utf-8")) > 65_536

    r_mask = client.post("/api/mask", json={"text": big_pem})
    assert r_mask.status_code == 200
    det = r_mask.json()["detections"][0]
    assert det["excludable"] is False
    assert det["original_value"] == ""
    assert det["original_truncated"] is True
    assert len(det["preview"]) <= 512

    # 64 KiB 超の除外指定は 422 拒否
    r_excl_over = client.post(
        "/api/mask",
        json={
            "text": "ok",
            "excluded_items": [{"category": "SECRET", "value": "x" * 65_537}],
        },
    )
    assert r_excl_over.status_code == 422

    # 合計 256 KiB 超の除外指定は 413 拒否
    items = [{"category": "CUSTOM", "value": "y" * 60_000} for _ in range(5)]
    r_total_over = client.post("/api/mask", json={"text": "ok", "excluded_items": items})
    assert r_total_over.status_code == 413
    assert r_total_over.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


def test_tst066_xss_payload_roundtrip_plain(client: TestClient) -> None:
    xss = '<img src=x onerror="alert(1)">'
    r = client.post("/api/mask", json={"text": f"note: {xss}", "custom_terms": [xss]})
    assert r.status_code == 200
    sid = r.json()["session_id"]
    assert r.json()["masked_text"] == "note: [CUSTOM_1]"
    ru = client.post("/api/unmask", json={"session_id": sid, "text": r.json()["masked_text"]})
    assert ru.status_code == 200
    assert ru.json()["restored_text"] == f"note: {xss}"
