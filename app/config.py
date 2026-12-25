"""アプリケーション設定・定数・プリセット・環境変数検証・ループバック判定。"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass

APP_VERSION = "0.1.0"

LOOPBACK_HOSTS: tuple[str, ...] = ("127.0.0.1", "localhost", "::1")
PORT_FALLBACK_START = 8001
PORT_FALLBACK_END = 8010

BUILTIN_CATEGORIES: tuple[str, ...] = (
    "EMAIL",
    "PHONE",
    "CARD",
    "MYNUMBER",
    "SECRET",
    "IP",
    "POSTAL",
    "URL_CRED",
)
ALL_CATEGORIES: tuple[str, ...] = (*BUILTIN_CATEGORIES, "CUSTOM")

CATEGORY_METADATA: tuple[dict[str, str], ...] = (
    {
        "id": "SECRET",
        "label": "認証情報・秘密鍵",
        "description": "APIキー・トークン・PEM/PGP・.env値",
    },
    {
        "id": "URL_CRED",
        "label": "URL資格情報",
        "description": "URL内ユーザー/パスワード・秘密クエリ",
    },
    {
        "id": "MYNUMBER",
        "label": "マイナンバー",
        "description": "チェックディジット検証済み12桁番号",
    },
    {"id": "CARD", "label": "カード番号", "description": "Luhn検証済み13〜19桁番号"},
    {"id": "EMAIL", "label": "メールアドレス", "description": "標準メールアドレス形式"},
    {"id": "PHONE", "label": "電話番号", "description": "国内固定・携帯・フリー・国際表記"},
    {"id": "POSTAL", "label": "郵便番号", "description": "〒付き・NNN-NNNN形式"},
    {"id": "IP", "label": "IPv4アドレス", "description": "0〜255厳密検証（ループバック除外可）"},
)

CATEGORY_PRIORITIES: dict[str, int] = {
    "SECRET": 100,
    "URL_CRED": 100,
    "CUSTOM": 90,
    "CARD": 80,
    "MYNUMBER": 70,
    "EMAIL": 60,
    "PHONE": 50,
    "IP": 40,
    "POSTAL": 30,
}

PRESETS: dict[str, dict[str, object]] = {
    "standard": {
        "id": "standard",
        "label": "標準",
        "description": "業務プロンプト向け（IPアドレス以外の7カテゴリを有効）",
        "enabled_categories": (
            "EMAIL",
            "PHONE",
            "CARD",
            "MYNUMBER",
            "SECRET",
            "POSTAL",
            "URL_CRED",
        ),
        "exclude_loopback": True,
    },
    "strict": {
        "id": "strict",
        "label": "厳格",
        "description": "全8カテゴリを有効（ループバックIPも検出対象）",
        "enabled_categories": BUILTIN_CATEGORIES,
        "exclude_loopback": False,
    },
    "developer": {
        "id": "developer",
        "label": "開発者ログ向け",
        "description": "電話・郵便番号を除外し、ログ中のIP・秘密情報・メールを優先検出",
        "enabled_categories": (
            "EMAIL",
            "CARD",
            "MYNUMBER",
            "SECRET",
            "IP",
            "URL_CRED",
        ),
        "exclude_loopback": True,
    },
}

ALLOWED_EXTENSIONS: tuple[str, ...] = (
    ".txt",
    ".csv",
    ".tsv",
    ".log",
    ".md",
    ".json",
    ".env",
    ".yaml",
    ".yml",
)

EXTENSION_MEDIA_TYPES: dict[str, str] = {
    ".txt": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".env": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".yaml": "application/yaml; charset=utf-8",
    ".yml": "application/yaml; charset=utf-8",
}

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8000
DEFAULT_NO_BROWSER = False
DEFAULT_MAX_TEXT_BYTES = 1_048_576
DEFAULT_MAX_JSON_BODY_BYTES = 4_194_304
DEFAULT_MAX_UPLOAD_BYTES = 10_485_760
DEFAULT_SESSION_TTL_SECONDS = 1800.0
DEFAULT_MAX_SESSIONS = 50
DEFAULT_MAX_TOTAL_SESSION_BYTES = 104_857_600
DEFAULT_MAX_CUSTOM_TERMS = 100
DEFAULT_MAX_ALLOWLIST_TERMS = 100
DEFAULT_MAX_TERM_LENGTH = 128
DEFAULT_MAX_EXCLUDED_ITEMS = 500
DEFAULT_MAX_EXCLUDED_VALUE_BYTES = 65_536
DEFAULT_MAX_EXCLUDED_TOTAL_BYTES = 262_144
DEFAULT_MAX_DETECTIONS = 10_000
DEFAULT_MAX_RESTORED_TEXT_BYTES = 10_485_760

MAX_PART_SIZE_BYTES = 1_048_576
MAX_TOTAL_FORM_FIELDS_BYTES = 1_572_864
MAX_MULTIPART_HEADER_BYTES = 8_192
MAX_MULTIPART_FIELDS = 12
MAX_MULTIPART_FILES = 1
MULTIPART_OVERHEAD_BYTES = 2_097_152
UPLOAD_IDLE_TIMEOUT_SECONDS = 30.0
UPLOAD_TOTAL_TIMEOUT_SECONDS = 60.0
MAX_UNMATCHED_PLACEHOLDERS = 100
MAX_PEM_BYTES = 65_536
MAX_PEM_HARD_CAP = 262_144
MAX_DETECTION_PREVIEW_CHARS = 512
MAX_UI_DETECTION_ROWS = 200

_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off", ""})


def normalize_host_for_loopback(host: str) -> str:
    """ループバック検証向けにホスト文字列を正規化する（IPv6 の角括弧を除去）。"""
    value = host.strip().lower()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return value


def is_loopback_host(host: str) -> bool:
    """指定ホストが許可済みループバックアドレスに完全一致するか判定する。"""
    if not isinstance(host, str):
        return False
    raw = host.strip()
    if not raw or any(ch.isspace() for ch in raw) or "@" in raw or "/" in raw:
        return False
    normalized = normalize_host_for_loopback(raw)
    return normalized in LOOPBACK_HOSTS


def _parse_int_env(
    env: Mapping[str, str],
    name: str,
    default: int,
    *,
    min_value: int,
    max_value: int,
) -> int:
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    text = raw.strip()
    try:
        value = int(text, 10)
    except ValueError as exc:
        raise ValueError(f"環境変数 {name} は整数で指定してください。") from exc
    if not (min_value <= value <= max_value):
        raise ValueError(
            f"環境変数 {name} は {min_value}〜{max_value} の範囲で指定してください。"
        )
    return value


def _parse_float_env(
    env: Mapping[str, str],
    name: str,
    default: float,
    *,
    min_value: float,
    max_value: float,
) -> float:
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    text = raw.strip()
    try:
        value = float(text)
    except ValueError as exc:
        raise ValueError(f"環境変数 {name} は数値で指定してください。") from exc
    if value != value or not (min_value <= value <= max_value):
        raise ValueError(
            f"環境変数 {name} は {min_value}〜{max_value} の範囲で指定してください。"
        )
    return value


def _parse_bool_env(env: Mapping[str, str], name: str, default: bool) -> bool:
    raw = env.get(name)
    if raw is None:
        return default
    normalized = raw.strip().lower()
    if normalized in _TRUE_VALUES:
        return True
    if normalized in _FALSE_VALUES:
        return False
    raise ValueError(f"環境変数 {name} は true / false（または 1 / 0）で指定してください。")


@dataclass(frozen=True, slots=True)
class AppConfig:
    """アプリケーション設定（起動時に上限整合不変条件を検証）。"""

    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    no_browser: bool = DEFAULT_NO_BROWSER
    allowed_hosts: tuple[str, ...] = LOOPBACK_HOSTS
    allowed_extensions: tuple[str, ...] = ALLOWED_EXTENSIONS

    max_text_bytes: int = DEFAULT_MAX_TEXT_BYTES
    max_json_body_bytes: int = DEFAULT_MAX_JSON_BODY_BYTES
    max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES
    session_ttl_seconds: float = DEFAULT_SESSION_TTL_SECONDS
    max_sessions: int = DEFAULT_MAX_SESSIONS
    max_total_session_bytes: int = DEFAULT_MAX_TOTAL_SESSION_BYTES
    max_custom_terms: int = DEFAULT_MAX_CUSTOM_TERMS
    max_allowlist_terms: int = DEFAULT_MAX_ALLOWLIST_TERMS
    max_term_length: int = DEFAULT_MAX_TERM_LENGTH
    max_excluded_items: int = DEFAULT_MAX_EXCLUDED_ITEMS
    max_excluded_value_bytes: int = DEFAULT_MAX_EXCLUDED_VALUE_BYTES
    max_excluded_total_bytes: int = DEFAULT_MAX_EXCLUDED_TOTAL_BYTES
    max_detections: int = DEFAULT_MAX_DETECTIONS
    max_restored_text_bytes: int = DEFAULT_MAX_RESTORED_TEXT_BYTES

    max_part_size_bytes: int = MAX_PART_SIZE_BYTES
    max_total_form_fields_bytes: int = MAX_TOTAL_FORM_FIELDS_BYTES
    max_multipart_header_bytes: int = MAX_MULTIPART_HEADER_BYTES
    max_multipart_fields: int = MAX_MULTIPART_FIELDS
    max_multipart_files: int = MAX_MULTIPART_FILES
    multipart_overhead_bytes: int = MULTIPART_OVERHEAD_BYTES
    upload_idle_timeout_seconds: float = UPLOAD_IDLE_TIMEOUT_SECONDS
    upload_total_timeout_seconds: float = UPLOAD_TOTAL_TIMEOUT_SECONDS
    max_unmatched_placeholders: int = MAX_UNMATCHED_PLACEHOLDERS
    max_pem_bytes: int = MAX_PEM_BYTES
    max_pem_hard_cap: int = MAX_PEM_HARD_CAP
    max_detection_preview_chars: int = MAX_DETECTION_PREVIEW_CHARS
    max_ui_detection_rows: int = MAX_UI_DETECTION_ROWS

    def __post_init__(self) -> None:
        if not is_loopback_host(self.host):
            raise ValueError(
                "待ち受けホストはループバックアドレス"
                "（127.0.0.1 / localhost / ::1）のみ許可されます。"
            )
        if not (1 <= self.port <= 65535):
            raise ValueError("ポート番号は 1〜65535 の範囲で指定してください。")
        for allowed in self.allowed_hosts:
            if not is_loopback_host(allowed):
                raise ValueError("allowed_hosts にはループバックアドレスのみ指定できます。")

        # 整合不変条件1: 単一除外値上限 <= 除外合計上限
        if self.max_excluded_value_bytes > self.max_excluded_total_bytes:
            raise ValueError(
                "設定不整合: max_excluded_value_bytes は "
                "max_excluded_total_bytes 以下である必要があります。"
            )
        # 整合不変条件2: 非ファイルフォームパート上限 >= 除外合計上限
        if self.max_part_size_bytes < self.max_excluded_total_bytes:
            raise ValueError(
                "設定不整合: max_part_size_bytes は "
                "max_excluded_total_bytes 以上である必要があります。"
            )
        # 整合不変条件3: 全非ファイルパート合計上限 >= 単一パート上限
        if self.max_total_form_fields_bytes < self.max_part_size_bytes:
            raise ValueError(
                "設定不整合: max_total_form_fields_bytes は "
                "max_part_size_bytes 以上である必要があります。"
            )
        # 整合不変条件4: multipart オーバーヘッド >= 全フォーム合計 + ヘッダ余裕
        required_overhead = self.max_total_form_fields_bytes + self.max_multipart_fields * (
            self.max_multipart_header_bytes + 512
        )
        if self.multipart_overhead_bytes < required_overhead:
            raise ValueError(
                "設定不整合: multipart_overhead_bytes が不足しています。"
            )
        # 整合不変条件5: JSON ボディ上限 >= テキスト + 除外合計 + 2*(カスタム*長さ*4)
        required_json_body = (
            self.max_text_bytes
            + self.max_excluded_total_bytes
            + 2 * (self.max_custom_terms * self.max_term_length * 4)
        )
        if self.max_json_body_bytes < required_json_body:
            raise ValueError(
                "設定不整合: max_json_body_bytes が不足しています。"
            )
        # 整合不変条件6: 全セッション合計上限 >= 単一除外値上限
        if self.max_total_session_bytes < self.max_excluded_value_bytes:
            raise ValueError(
                "設定不整合: max_total_session_bytes は "
                "max_excluded_value_bytes 以上である必要があります。"
            )

        if self.max_pem_bytes > self.max_pem_hard_cap:
            raise ValueError(
                "設定不整合: max_pem_bytes は max_pem_hard_cap 以下である必要があります。"
            )
        if self.session_ttl_seconds <= 0:
            raise ValueError("設定不整合: session_ttl_seconds は正の値である必要があります。")
        if self.max_sessions < 1:
            raise ValueError("設定不整合: max_sessions は 1 以上である必要があります。")


def load_config(environ: Mapping[str, str] | None = None) -> AppConfig:
    """環境変数 PROMPTSHIELD_* を検証して AppConfig を構築する。"""
    env = os.environ if environ is None else environ
    raw_host = env.get("PROMPTSHIELD_HOST", DEFAULT_HOST).strip()
    if not is_loopback_host(raw_host):
        raise ValueError(
            "環境変数 PROMPTSHIELD_HOST にはループバックアドレス"
            "（127.0.0.1 / localhost / ::1）のみ指定できます。"
        )
    host = normalize_host_for_loopback(raw_host)

    return AppConfig(
        host=host,
        port=_parse_int_env(env, "PROMPTSHIELD_PORT", DEFAULT_PORT, min_value=1, max_value=65535),
        no_browser=_parse_bool_env(env, "PROMPTSHIELD_NO_BROWSER", DEFAULT_NO_BROWSER),
        max_text_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_TEXT_BYTES",
            DEFAULT_MAX_TEXT_BYTES,
            min_value=1024,
            max_value=10_485_760,
        ),
        max_json_body_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_JSON_BODY_BYTES",
            DEFAULT_MAX_JSON_BODY_BYTES,
            min_value=4096,
            max_value=20_971_520,
        ),
        max_upload_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_UPLOAD_BYTES",
            DEFAULT_MAX_UPLOAD_BYTES,
            min_value=1024,
            max_value=52_428_800,
        ),
        session_ttl_seconds=_parse_float_env(
            env,
            "PROMPTSHIELD_SESSION_TTL_SECONDS",
            DEFAULT_SESSION_TTL_SECONDS,
            min_value=1.0,
            max_value=86_400.0,
        ),
        max_sessions=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_SESSIONS",
            DEFAULT_MAX_SESSIONS,
            min_value=1,
            max_value=500,
        ),
        max_total_session_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_TOTAL_SESSION_BYTES",
            DEFAULT_MAX_TOTAL_SESSION_BYTES,
            min_value=65_536,
            max_value=536_870_912,
        ),
        max_custom_terms=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_CUSTOM_TERMS",
            DEFAULT_MAX_CUSTOM_TERMS,
            min_value=1,
            max_value=500,
        ),
        max_allowlist_terms=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_ALLOWLIST_TERMS",
            DEFAULT_MAX_ALLOWLIST_TERMS,
            min_value=1,
            max_value=500,
        ),
        max_term_length=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_TERM_LENGTH",
            DEFAULT_MAX_TERM_LENGTH,
            min_value=1,
            max_value=256,
        ),
        max_excluded_items=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_EXCLUDED_ITEMS",
            DEFAULT_MAX_EXCLUDED_ITEMS,
            min_value=1,
            max_value=5000,
        ),
        max_excluded_value_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_EXCLUDED_VALUE_BYTES",
            DEFAULT_MAX_EXCLUDED_VALUE_BYTES,
            min_value=128,
            max_value=262_144,
        ),
        max_excluded_total_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_EXCLUDED_TOTAL_BYTES",
            DEFAULT_MAX_EXCLUDED_TOTAL_BYTES,
            min_value=1024,
            max_value=1_048_576,
        ),
        max_detections=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_DETECTIONS",
            DEFAULT_MAX_DETECTIONS,
            min_value=100,
            max_value=100_000,
        ),
        max_restored_text_bytes=_parse_int_env(
            env,
            "PROMPTSHIELD_MAX_RESTORED_TEXT_BYTES",
            DEFAULT_MAX_RESTORED_TEXT_BYTES,
            min_value=1024,
            max_value=52_428_800,
        ),
    )


def resolve_preset_options(
    *,
    preset: str,
    enabled_categories: list[str] | None,
    exclude_loopback: bool | None,
) -> tuple[frozenset[str], bool]:
    """プリセット既定値に対して明示指定を上書きし、有効カテゴリ集合とループバック除外を返す。"""
    preset_def = PRESETS.get(preset)
    if preset_def is None:
        raise ValueError("未知のプリセットが指定されました。")
    default_categories = preset_def["enabled_categories"]
    default_exclude_loopback = bool(preset_def["exclude_loopback"])
    resolved_categories = (
        frozenset(enabled_categories)
        if enabled_categories is not None
        else frozenset(default_categories)  # type: ignore[arg-type]
    )
    resolved_exclude_loopback = (
        exclude_loopback if exclude_loopback is not None else default_exclude_loopback
    )
    return resolved_categories, resolved_exclude_loopback
