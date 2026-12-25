"""セッションストア（app/session_store.py）の単体・並行テスト（TST-037, 039, 040）。"""

from __future__ import annotations

import threading
from datetime import datetime, timezone

import pytest

from app.config import AppConfig
from app.models import NotFoundError, PayloadTooLargeError
from app.session_store import SessionStore


def test_tst037_monotonic_ttl_ignores_wall_clock() -> None:
    now_mono = [100.0]
    now_wall = [datetime(2026, 12, 25, 0, 0, 0, tzinfo=timezone.utc)]
    config = AppConfig(session_ttl_seconds=10.0)
    store = SessionStore(
        config,
        monotonic_fn=lambda: now_mono[0],
        wall_clock_fn=lambda: now_wall[0],
    )
    sid, _, remaining = store.create(
        mapping={"[EMAIL_1]": "a@example.test"},
        category_counts={"EMAIL": 1},
    )
    assert remaining == 10

    # 壁時計を大きく進めても monotonic が期限内なら有効
    now_wall[0] = datetime(2030, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
    now_mono[0] = 109.0
    mapping, _, rem_after = store.get_mapping_for_unmask(sid)
    assert mapping == {"[EMAIL_1]": "a@example.test"}
    assert rem_after == 1

    # monotonic が TTL 超過したら期限切れ（アクセス延長なし）
    now_mono[0] = 110.5
    with pytest.raises(NotFoundError):
        store.get_info(sid)
    assert store.stats() == (0, 0)


def test_tst039_total_session_bytes_lru_eviction_and_single_limit() -> None:
    config = AppConfig(
        max_sessions=50,
        max_total_session_bytes=65_536,
        max_excluded_value_bytes=65_536,
        max_excluded_total_bytes=65_536,
        max_part_size_bytes=65_536,
        max_total_form_fields_bytes=65_536,
        multipart_overhead_bytes=200_000,
    )
    store = SessionStore(config)

    # 1 件あたり約 30KB
    s1, _, _ = store.create(mapping={"[SECRET_1]": "a" * 30_000}, category_counts={"SECRET": 1})
    s2, _, _ = store.create(mapping={"[SECRET_1]": "b" * 30_000}, category_counts={"SECRET": 1})
    # s3 作成で 60KB + 30KB > 65KB -> s1 が退去
    s3, _, _ = store.create(mapping={"[SECRET_1]": "c" * 30_000}, category_counts={"SECRET": 1})

    with pytest.raises(NotFoundError):
        store.get_info(s1)
    assert store.get_info(s2).session_id == s2
    assert store.get_info(s3).session_id == s3

    count, total_bytes = store.stats()
    assert count == 2
    assert total_bytes <= 65_536

    # 単一レコード自体が上限超なら 413
    with pytest.raises(PayloadTooLargeError):
        store.create(mapping={"[SECRET_1]": "z" * 70_000}, category_counts={"SECRET": 1})


def test_tst040_thread_safety_20_threads() -> None:
    store = SessionStore(AppConfig(max_sessions=50))
    errors: list[Exception] = []

    def worker(idx: int) -> None:
        try:
            for round_no in range(10):
                val = f"user_{idx}_{round_no}@example.test"
                sid, _, _ = store.create(
                    mapping={"[EMAIL_1]": val},
                    category_counts={"EMAIL": 1},
                )
                try:
                    info = store.get_info(sid)
                    assert info.entry_count == 1
                    mapping, _, _ = store.get_mapping_for_unmask(sid)
                    assert mapping["[EMAIL_1]"] == val
                    store.delete(sid)
                except NotFoundError:
                    # 同時実行による LRU 退去は許容
                    pass
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10.0)
        assert not t.is_alive()

    assert errors == []
    count, total_bytes = store.stats()
    assert count <= 50
    assert total_bytes >= 0
