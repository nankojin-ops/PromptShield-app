"""インメモリ TTL / LRU / 総バイト上限付きセッションストア。"""

from __future__ import annotations

import math
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable, Mapping
from datetime import datetime, timedelta, timezone

from app.config import AppConfig
from app.models import (
    NotFoundError,
    PayloadTooLargeError,
    SessionInfoResponse,
    SessionRecord,
)


def _format_iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _compute_mapping_bytes(mapping: Mapping[str, str]) -> int:
    total = 0
    for key, value in mapping.items():
        total += len(key.encode("utf-8")) + len(value.encode("utf-8"))
    return total


class SessionStore:
    """スレッドセーフな不変セッションストア（ディスク非永続）。"""

    def __init__(
        self,
        config: AppConfig,
        *,
        monotonic_fn: Callable[[], float] = time.monotonic,
        wall_clock_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self._config = config
        self._monotonic = monotonic_fn
        self._wall_clock = (
            wall_clock_fn if wall_clock_fn is not None else lambda: datetime.now(timezone.utc)
        )
        self._lock = threading.Lock()
        self._sessions: OrderedDict[str, SessionRecord] = OrderedDict()
        self._total_bytes = 0

    def _evict_expired_locked(self, now_mono: float) -> None:
        expired_ids = [
            sid for sid, rec in self._sessions.items() if now_mono >= rec.expires_monotonic
        ]
        for sid in expired_ids:
            rec = self._sessions.pop(sid)
            self._total_bytes = max(0, self._total_bytes - rec.size_bytes)
            rec.mapping.clear()

    def _remaining_seconds(self, rec: SessionRecord, now_mono: float) -> int:
        remaining = rec.expires_monotonic - now_mono
        if remaining <= 0:
            return 0
        return max(0, int(math.ceil(remaining)))

    def create(
        self,
        *,
        mapping: Mapping[str, str],
        category_counts: Mapping[str, int],
    ) -> tuple[str, str, int]:
        """新規不変セッションを作成し、(session_id, expires_at_iso, remaining_seconds) を返す。"""
        copied_mapping = dict(mapping)
        size_bytes = _compute_mapping_bytes(copied_mapping)
        if size_bytes > self._config.max_total_session_bytes:
            copied_mapping.clear()
            raise PayloadTooLargeError(
                "セッションデータのサイズがメモリ上限を超えたため保存できません。"
            )

        with self._lock:
            now_mono = self._monotonic()
            self._evict_expired_locked(now_mono)

            while self._sessions and (
                len(self._sessions) >= self._config.max_sessions
                or self._total_bytes + size_bytes > self._config.max_total_session_bytes
            ):
                _, oldest = self._sessions.popitem(last=False)
                self._total_bytes = max(0, self._total_bytes - oldest.size_bytes)
                oldest.mapping.clear()

            session_id = str(uuid.uuid4())
            now_utc = self._wall_clock()
            expires_utc = now_utc + timedelta(seconds=self._config.session_ttl_seconds)
            expires_iso = _format_iso_utc(expires_utc)
            expires_mono = now_mono + self._config.session_ttl_seconds

            record = SessionRecord(
                session_id=session_id,
                mapping=copied_mapping,
                category_counts=dict(category_counts),
                created_at_iso=_format_iso_utc(now_utc),
                expires_at_iso=expires_iso,
                expires_monotonic=expires_mono,
                size_bytes=size_bytes,
            )
            self._sessions[session_id] = record
            self._total_bytes += size_bytes
            remaining = self._remaining_seconds(record, now_mono)
            return session_id, expires_iso, remaining

    def get_mapping_for_unmask(self, session_id: str) -> tuple[dict[str, str], str, int]:
        """復元用にマッピングのコピー・有効期限・残存秒数を返す（TTL 延長なし、LRU 更新）。"""
        with self._lock:
            now_mono = self._monotonic()
            self._evict_expired_locked(now_mono)
            record = self._sessions.get(session_id)
            if record is None:
                raise NotFoundError()
            self._sessions.move_to_end(session_id)
            return (
                dict(record.mapping),
                record.expires_at_iso,
                self._remaining_seconds(record, now_mono),
            )

    def get_info(self, session_id: str) -> SessionInfoResponse:
        """原文を含まないセッションメタ情報を返す（TTL 延長なし、LRU 更新）。"""
        with self._lock:
            now_mono = self._monotonic()
            self._evict_expired_locked(now_mono)
            record = self._sessions.get(session_id)
            if record is None:
                raise NotFoundError()
            self._sessions.move_to_end(session_id)
            return SessionInfoResponse(
                session_id=record.session_id,
                created_at=record.created_at_iso,
                expires_at=record.expires_at_iso,
                remaining_seconds=self._remaining_seconds(record, now_mono),
                entry_count=len(record.mapping),
                category_counts=dict(record.category_counts),
                placeholders=list(record.mapping.keys()),
            )

    def delete(self, session_id: str) -> bool:
        """指定セッションを即時破棄する（未存在・期限切れ時は NotFoundError）。"""
        with self._lock:
            now_mono = self._monotonic()
            self._evict_expired_locked(now_mono)
            record = self._sessions.pop(session_id, None)
            if record is None:
                raise NotFoundError()
            self._total_bytes = max(0, self._total_bytes - record.size_bytes)
            record.mapping.clear()
            return True

    def stats(self) -> tuple[int, int]:
        """(アクティブセッション数, 合計バイト数) を返す。"""
        with self._lock:
            self._evict_expired_locked(self._monotonic())
            return len(self._sessions), self._total_bytes

    def clear(self) -> None:
        """保持中の全セッションマッピングを即時消去する。"""
        with self._lock:
            for record in self._sessions.values():
                record.mapping.clear()
            self._sessions.clear()
            self._total_bytes = 0
