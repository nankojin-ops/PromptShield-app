"""Pydantic v2 スキーマ・内部 dataclass・例外階層。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

CategoryId = Literal[
    "EMAIL",
    "PHONE",
    "CARD",
    "MYNUMBER",
    "SECRET",
    "IP",
    "POSTAL",
    "URL_CRED",
    "CUSTOM",
]
BuiltinCategoryId = Literal[
    "EMAIL",
    "PHONE",
    "CARD",
    "MYNUMBER",
    "SECRET",
    "IP",
    "POSTAL",
    "URL_CRED",
]
PresetId = Literal["standard", "strict", "developer"]
MaskMode = Literal["placeholder", "redacted"]
ResponseMode = Literal["file", "json"]
DetectedEncoding = Literal["utf-8", "utf-8-bom", "cp932"]


class AppError(Exception):
    """アプリケーション統一エラー基底クラス（機密原文・入力値をメッセージに含めない）。"""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 400,
        code: str = "BAD_REQUEST",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code
        self.detail = detail


class ValidationError(AppError):
    """入力・形式・ファイル名・エンコード検証エラー。"""

    def __init__(
        self,
        message: str,
        *,
        code: str = "VALIDATION_ERROR",
        status_code: int = 400,
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, detail=detail)


class SecurityError(AppError):
    """Host / Origin / Referer / Sec-Fetch-Site 等のセキュリティ拒否エラー。"""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INVALID_HOST",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=403, code=code, detail=detail)


class NotFoundError(AppError):
    """セッション未存在・期限切れ・破棄済み等の 404 エラー。"""

    def __init__(
        self,
        message: str = "指定されたセッションが見つからないか、有効期限が切れています。",
        *,
        code: str = "SESSION_NOT_FOUND",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=404, code=code, detail=detail)


class RequestTimeoutError(AppError):
    """JSON / Multipart ストリーム受信タイムアウト。"""

    def __init__(
        self,
        message: str = "リクエストの受信がタイムアウトしました。",
        *,
        code: str = "REQUEST_TIMEOUT",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=408, code=code, detail=detail)


class PayloadTooLargeError(AppError):
    """サイズ上限超過（413）エラー。"""

    def __init__(
        self,
        message: str = "リクエストサイズが上限を超えています。",
        *,
        code: str = "PAYLOAD_TOO_LARGE",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=413, code=code, detail=detail)


class UnsupportedMediaTypeError(AppError):
    """Content-Type / 拡張子非対応（415）エラー。"""

    def __init__(
        self,
        message: str = "サポートされていないメディアタイプです。",
        *,
        code: str = "UNSUPPORTED_MEDIA_TYPE",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=415, code=code, detail=detail)


class UnprocessableEntityError(AppError):
    """意味的制約違反・検出上限超過（422）エラー。"""

    def __init__(
        self,
        message: str = "入力内容を処理できませんでした。",
        *,
        code: str = "VALIDATION_ERROR",
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status_code=422, code=code, detail=detail)


@dataclass(frozen=True, slots=True)
class DetectionSpan:
    """検出エンジンが返す単一の機密候補スパン。"""

    category: str
    start: int
    end: int
    text: str
    priority: int


@dataclass(slots=True)
class SessionRecord:
    """インメモリ保持するセッションレコード（mapping は作成後に不変として扱う）。"""

    session_id: str
    mapping: dict[str, str]
    category_counts: dict[str, int]
    created_at_iso: str
    expires_at_iso: str
    expires_monotonic: float
    size_bytes: int


class ExcludedItem(BaseModel):
    """個別除外指定項目。"""

    model_config = ConfigDict(extra="forbid")

    category: CategoryId
    value: str = Field(min_length=1, max_length=262_144)


class MaskRequest(BaseModel):
    """POST /api/mask リクエストボディ。"""

    model_config = ConfigDict(extra="forbid")

    text: str
    mode: MaskMode = "placeholder"
    preset: PresetId = "standard"
    enabled_categories: list[BuiltinCategoryId] | None = None
    exclude_loopback: bool | None = None
    custom_terms: list[str] = Field(default_factory=list)
    custom_case_sensitive: bool = False
    allowlist: list[str] = Field(default_factory=list)
    excluded_items: list[ExcludedItem] = Field(default_factory=list)


class DetectionSummary(BaseModel):
    """検出項目サマリー（(category, original_raw_value) 単位で集約）。"""

    category: CategoryId
    placeholder: str
    original_value: str
    preview: str
    original_truncated: bool = False
    excludable: bool = True
    count: int


class MaskResponse(BaseModel):
    """POST /api/mask レスポンス。"""

    session_id: str | None
    mode: MaskMode
    masked_text: str
    detections: list[DetectionSummary]
    total_detections: int
    unique_detections: int
    category_counts: dict[str, int]
    expires_at: str | None
    remaining_seconds: int | None


class FileMaskResponse(MaskResponse):
    """POST /api/mask/file（response_mode=json）レスポンス。"""

    filename: str
    download_filename: str
    detected_encoding: DetectedEncoding
    size_bytes: int
    media_type: str


class UnmaskRequest(BaseModel):
    """POST /api/unmask リクエストボディ。"""

    model_config = ConfigDict(extra="forbid")

    session_id: str
    text: str


class UnmaskResponse(BaseModel):
    """POST /api/unmask レスポンス。"""

    session_id: str
    restored_text: str
    restored_count: int
    restored_by_placeholder: dict[str, int]
    unmatched_placeholders: list[str]
    unmatched_count: int
    unmatched_truncated: bool
    expires_at: str
    remaining_seconds: int


class SessionInfoResponse(BaseModel):
    """GET /api/sessions/{session_id} レスポンス（原文は含めない）。"""

    session_id: str
    created_at: str
    expires_at: str
    remaining_seconds: int
    entry_count: int
    category_counts: dict[str, int]
    placeholders: list[str]


class DeleteSessionResponse(BaseModel):
    """DELETE /api/sessions/{session_id} レスポンス。"""

    session_id: str
    deleted: bool


class HealthResponse(BaseModel):
    """GET /api/health レスポンス。"""

    status: Literal["ok"]
    version: str
    active_sessions: int
    max_sessions: int
    session_bytes: int
    max_total_session_bytes: int


class ErrorBody(BaseModel):
    """統一エラーボディ。"""

    code: str
    message: str
    detail: dict[str, Any] | None = None


class ErrorResponse(BaseModel):
    """統一エラーレスポンス。"""

    error: ErrorBody
