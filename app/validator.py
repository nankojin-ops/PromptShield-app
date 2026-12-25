"""入力検証・非正規パス拒否・Strict JSON/RAM Multipart 受信・デコード・CD生成。"""

from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, unquote, urlsplit

from fastapi import Request
from python_multipart.exceptions import MultipartParseError, ParseError
from python_multipart.multipart import MultipartParser, parse_options_header
from starlette.requests import ClientDisconnect

from app.config import (
    ALLOWED_EXTENSIONS,
    EXTENSION_MEDIA_TYPES,
    AppConfig,
    normalize_host_for_loopback,
)
from app.models import (
    DetectedEncoding,
    PayloadTooLargeError,
    RequestTimeoutError,
    SecurityError,
    UnsupportedMediaTypeError,
    ValidationError,
)

_SESSION_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_CONTENT_LENGTH_RE = re.compile(r"[0-9]+")
_HOST_IPV6_RE = re.compile(r"\[([0-9a-fA-F:]+)\](?::([0-9]+))?")
_HOST_PLAIN_RE = re.compile(r"([A-Za-z0-9.-]+)(?::([0-9]+))?")
_ASCII_STEM_SAFE_RE = re.compile(r"[^A-Za-z0-9_-]+")
_MULTI_UNDERSCORE_RE = re.compile(r"_+")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_PATH_SPLIT_RE = re.compile(r"[/\\]")
_WINDOWS_RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
_STATE_CHANGING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_KNOWN_FILE_FORM_FIELDS = frozenset(
    {
        "mode",
        "preset",
        "enabled_categories",
        "exclude_loopback",
        "custom_terms",
        "custom_case_sensitive",
        "allowlist",
        "excluded_items",
        "response_mode",
    }
)
_MAX_BOUNDARY_LENGTH = 200
_MAX_ASCII_STEM_LENGTH = 80
_MAX_UTF8_STEM_LENGTH = 100
_MAX_RAW_UPLOAD_DISPLAY_LENGTH = 120
_UTF8_BOM = b"\xef\xbb\xbf"
_FORBIDDEN_ENCODED_PATH_TOKENS = ("%2f", "%5c", "%2e%2e", "%00")


@dataclass(frozen=True, slots=True)
class SanitizedFilename:
    """検証・サニタイズ済みファイル名。"""

    original_display_name: str
    download_filename: str
    ascii_download_filename: str
    extension: str
    media_type: str


@dataclass(frozen=True, slots=True)
class ParsedFileUpload:
    """RAM 上で完結したストリーミング multipart 受信結果。"""

    sanitized_filename: SanitizedFilename
    content: bytes
    size_bytes: int
    fields: dict[str, str]


def validate_session_id(session_id: str) -> str:
    """セッション ID が厳密な小文字 UUID v4 形式であることを検証する。"""
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
        raise ValidationError(
            "セッション ID の形式が不正です。",
            code="INVALID_SESSION_ID",
        )
    return session_id


def contains_lone_surrogate(value: str) -> bool:
    """孤立サロゲート文字（U+D800〜U+DFFF）を含むか判定する。"""
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)


def validate_text_input(
    value: str,
    *,
    field: str,
    max_bytes: int | None = None,
    max_chars: int | None = None,
    forbid_empty: bool = False,
) -> str:
    """テキスト入力の NUL バイト・孤立サロゲート・文字数/バイト長を検証する。"""
    if not isinstance(value, str):
        raise ValidationError(
            "入力値の形式が不正です。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    if forbid_empty and not value:
        raise ValidationError(
            "必須項目が空です。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    if "\x00" in value:
        raise ValidationError(
            "入力値に使用できない制御文字（NUL）が含まれています。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    if contains_lone_surrogate(value):
        raise ValidationError(
            "入力値に不正な Unicode 文字が含まれています。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    if max_chars is not None and len(value) > max_chars:
        raise ValidationError(
            f"入力文字数が上限（{max_chars:,} 文字）を超えています。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    if max_bytes is not None:
        encoded_len = len(value.encode("utf-8"))
        if encoded_len > max_bytes:
            raise PayloadTooLargeError(
                f"入力サイズが上限（{max_bytes:,} バイト）を超えています。",
                detail={"field": field},
            )
    return value


def validate_request_path(path: str, raw_path: bytes = b"") -> None:
    """非正規パス・エンコード済みトラバーサルを拒否する。"""
    raw_text = raw_path.decode("latin-1") if raw_path else path
    raw_lower = raw_text.lower()
    for target in (path, raw_text):
        if "\x00" in target or "\\" in target or "//" in target:
            raise ValidationError("不正なリクエストパスです。", code="INVALID_PATH")
        if "/../" in target or "/./" in target or target.endswith("/..") or target.endswith("/."):
            raise ValidationError("不正なリクエストパスです。", code="INVALID_PATH")
    for token in _FORBIDDEN_ENCODED_PATH_TOKENS:
        if token in raw_lower:
            raise ValidationError("不正なリクエストパスです。", code="INVALID_PATH")


def get_header_values(headers: list[tuple[bytes, bytes]], name: str) -> list[str]:
    """生 ASGI scope["headers"] から指定ヘッダの全値を Latin-1 デコードして返す。"""
    target = name.lower().encode("latin-1")
    values: list[str] = []
    for raw_key, raw_value in headers:
        if raw_key.lower() == target:
            values.append(raw_value.decode("latin-1"))
    return values


def _default_port_for_scheme(scheme: str) -> int:
    return 443 if scheme.lower() == "https" else 80


def _parse_host_value(raw_host: str, *, scheme: str) -> tuple[str, int] | None:
    """Host ヘッダまたは netloc 文字列を厳密検証し (正規化ホスト, 実効ポート) を返す。"""
    if not raw_host or any(ch.isspace() for ch in raw_host) or "@" in raw_host or "/" in raw_host:
        return None
    if raw_host.startswith("["):
        match = _HOST_IPV6_RE.fullmatch(raw_host)
        if not match:
            return None
        host = match.group(1).lower()
        port_str = match.group(2)
        if host != "::1":
            return None
    else:
        if ":" in raw_host and raw_host.count(":") > 1:
            return None
        match = _HOST_PLAIN_RE.fullmatch(raw_host)
        if not match:
            return None
        host = match.group(1).lower()
        port_str = match.group(2)
        if host.endswith("."):
            return None
        if host not in ("127.0.0.1", "localhost"):
            return None

    if port_str is None:
        return host, _default_port_for_scheme(scheme)
    if len(port_str) > 5 or not port_str.isdigit():
        return None
    port = int(port_str)
    if not (1 <= port <= 65535):
        return None
    return host, port


def validate_host_header(
    headers: list[tuple[bytes, bytes]],
    *,
    scheme: str,
    allowed_hosts: tuple[str, ...],
) -> tuple[str, int]:
    """Host ヘッダの重複・形式・許可ループバックホストを厳密検証する。"""
    values = get_header_values(headers, "host")
    if len(values) != 1:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_HOST")
    parsed = _parse_host_value(values[0].strip(), scheme=scheme)
    if parsed is None:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_HOST")
    host, port = parsed
    allowed_normalized = {normalize_host_for_loopback(item) for item in allowed_hosts}
    if host not in allowed_normalized:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_HOST")
    return host, port


def _validate_single_origin_like(
    raw_value: str,
    *,
    scheme: str,
    host_port: tuple[str, int],
    require_empty_path: bool,
) -> None:
    cleaned = raw_value.strip()
    if not cleaned or cleaned.lower() == "null":
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")
    try:
        split = urlsplit(cleaned)
    except ValueError as exc:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN") from exc
    if (
        split.scheme.lower() not in ("http", "https")
        or split.username is not None
        or split.password is not None
        or not split.netloc
    ):
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")
    if require_empty_path and (split.path != "" or split.query != "" or split.fragment != ""):
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")
    if split.scheme.lower() != scheme.lower():
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")
    parsed = _parse_host_value(split.netloc, scheme=split.scheme)
    if parsed is None or parsed != host_port:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")


def validate_origin_headers(
    headers: list[tuple[bytes, bytes]],
    *,
    path: str,
    method: str,
    scheme: str,
    host_port: tuple[str, int],
) -> None:
    """重複ヘッダ・Sec-Fetch-Site・Origin / Referer（両方存在時は両方）を厳密検証する。"""
    origin_values = get_header_values(headers, "origin")
    referer_values = get_header_values(headers, "referer")
    sfs_values = get_header_values(headers, "sec-fetch-site")

    if len(origin_values) > 1 or len(referer_values) > 1:
        raise SecurityError("許可されていないリクエストです。", code="INVALID_ORIGIN")
    if len(sfs_values) > 1:
        raise SecurityError("許可されていないリクエストです。", code="CROSS_SITE_REQUEST_BLOCKED")

    method_upper = method.upper()
    if sfs_values:
        sfs = sfs_values[0].strip().lower()
        if method_upper in _STATE_CHANGING_METHODS:
            if sfs != "same-origin":
                raise SecurityError(
                    "許可されていないリクエストです。", code="CROSS_SITE_REQUEST_BLOCKED"
                )
        elif method_upper in ("GET", "HEAD") and path.startswith("/api/"):
            if sfs not in ("same-origin", "none"):
                raise SecurityError(
                    "許可されていないリクエストです。", code="CROSS_SITE_REQUEST_BLOCKED"
                )

    if origin_values:
        _validate_single_origin_like(
            origin_values[0],
            scheme=scheme,
            host_port=host_port,
            require_empty_path=True,
        )
    if referer_values:
        _validate_single_origin_like(
            referer_values[0],
            scheme=scheme,
            host_port=host_port,
            require_empty_path=False,
        )


def validate_content_length_header(
    headers: list[tuple[bytes, bytes]],
    config: AppConfig,
) -> int | None:
    """Content-Length ヘッダの重複・不正・グローバル上限超過を検証する。"""
    values = get_header_values(headers, "content-length")
    if not values:
        return None
    if len(values) > 1:
        raise ValidationError("Content-Length ヘッダが重複しています。", code="VALIDATION_ERROR")
    raw = values[0].strip()
    if not _CONTENT_LENGTH_RE.fullmatch(raw):
        raise ValidationError("Content-Length ヘッダが不正です。", code="VALIDATION_ERROR")
    stripped = raw.lstrip("0") or "0"
    if len(stripped) > 20:
        raise ValidationError("Content-Length ヘッダが不正です。", code="VALIDATION_ERROR")
    length = int(stripped)
    max_total = config.max_upload_bytes + config.multipart_overhead_bytes
    if length > max_total:
        raise PayloadTooLargeError(
            "リクエストサイズが上限を超えています。"
        )
    return length


def validate_json_content_type(headers: list[tuple[bytes, bytes]]) -> None:
    """application/json（パラメータなし、または charset=utf-8 のみ）を厳密検証する。"""
    ct_values = get_header_values(headers, "content-type")
    if len(ct_values) != 1:
        raise UnsupportedMediaTypeError(
            "Content-Type は application/json を指定してください。"
        )
    raw = ct_values[0].strip()
    parts = [segment.strip() for segment in raw.split(";")]
    media_type = parts[0].lower()
    if media_type != "application/json":
        raise UnsupportedMediaTypeError(
            "Content-Type は application/json を指定してください。"
        )
    for param in parts[1:]:
        if not param:
            continue
        if "=" not in param:
            raise UnsupportedMediaTypeError(
                "サポートされていない Content-Type パラメータです。"
            )
        key, value = param.split("=", 1)
        if key.strip().lower() != "charset":
            raise UnsupportedMediaTypeError(
                "サポートされていない Content-Type パラメータです。"
            )
        cleaned_val = value.strip().strip('"').lower()
        if cleaned_val != "utf-8":
            raise UnsupportedMediaTypeError(
                "文字コードは charset=utf-8 のみ対応しています。"
            )


def _reject_json_constant(_value: str) -> Any:
    raise ValueError("Non-standard JSON constant")


def _validate_no_lone_surrogates(obj: Any) -> None:
    stack: list[Any] = [obj]
    while stack:
        current = stack.pop()
        if isinstance(current, str):
            if contains_lone_surrogate(current):
                raise ValidationError(
                    "JSON に不正な Unicode 文字（孤立サロゲート）が含まれています。",
                    code="INVALID_JSON",
                )
        elif isinstance(current, dict):
            for k, v in current.items():
                stack.append(k)
                stack.append(v)
        elif isinstance(current, list):
            stack.extend(current)


def parse_strict_json(raw_text: str) -> Any:
    """NaN / Infinity / -Infinity / 孤立サロゲート / RecursionError を拒否する厳密 JSON 解析。"""
    try:
        parsed = json.loads(raw_text, parse_constant=_reject_json_constant)
    except (json.JSONDecodeError, ValueError, RecursionError) as exc:
        raise ValidationError(
            "JSON の構文が不正です。",
            code="INVALID_JSON",
        ) from exc
    _validate_no_lone_surrogates(parsed)
    return parsed


async def read_strict_json_body(request: Request, config: AppConfig) -> Any:
    """chunked 含む JSON リクエストを上限・タイムアウト付きで RAM 受信し厳密解析する。"""
    raw_headers: list[tuple[bytes, bytes]] = list(request.scope.get("headers", []))
    validate_json_content_type(raw_headers)
    declared_len = validate_content_length_header(raw_headers, config)
    if declared_len is not None and declared_len > config.max_json_body_bytes:
        raise PayloadTooLargeError("JSON リクエストサイズが上限を超えています。")

    buf = bytearray()
    started_at = time.monotonic()
    stream_iter = request.stream().__aiter__()
    while True:
        elapsed = time.monotonic() - started_at
        remaining = config.upload_total_timeout_seconds - elapsed
        if remaining <= 0:
            raise RequestTimeoutError()
        chunk_timeout = min(config.upload_idle_timeout_seconds, remaining)
        try:
            chunk = await asyncio.wait_for(stream_iter.__anext__(), timeout=chunk_timeout)
        except StopAsyncIteration:
            break
        except (TimeoutError, asyncio.TimeoutError) as exc:
            raise RequestTimeoutError() from exc
        except ClientDisconnect as exc:
            raise ValidationError(
                "リクエストが途中で切断されました。",
                code="INVALID_JSON",
            ) from exc
        if not chunk:
            continue
        if len(buf) + len(chunk) > config.max_json_body_bytes:
            raise PayloadTooLargeError("JSON リクエストサイズが上限を超えています。")
        buf.extend(chunk)

    try:
        decoded = buf.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValidationError(
            "リクエストボディの文字コードは UTF-8 のみ対応しています。",
            code="INVALID_JSON",
        ) from exc
    return parse_strict_json(decoded)


def validate_and_sanitize_filename(
    raw_name: str,
    allowed_extensions: tuple[str, ...] = ALLOWED_EXTENSIONS,
) -> SanitizedFilename:
    """アップロードファイル名を検証し、安全な表示名と ASCII ダウンロード名を生成する。"""
    if not isinstance(raw_name, str) or not raw_name:
        raise ValidationError("ファイル名が空です。", code="INVALID_FILENAME")
    if "\x00" in raw_name or contains_lone_surrogate(raw_name):
        raise ValidationError("ファイル名に不正な文字が含まれています。", code="INVALID_FILENAME")

    leaf = _PATH_SPLIT_RE.split(raw_name)[-1]
    leaf = _CONTROL_CHARS_RE.sub("", leaf).strip()
    if not leaf:
        raise ValidationError("ファイル名が不正です。", code="INVALID_FILENAME")

    allowed_set = {ext.lower() for ext in allowed_extensions}

    if leaf.lower() == ".env" and ".env" in allowed_set:
        ext = ".env"
        raw_stem = "dotenv"
        is_exact_dotenv = True
    else:
        is_exact_dotenv = False
        if leaf.startswith(".") and "." not in leaf[1:]:
            raise UnsupportedMediaTypeError(
                "非対応のファイル形式です。許可された拡張子のファイルを選択してください。",
                code="UNSUPPORTED_EXTENSION",
            )
        dot_index = leaf.rfind(".")
        if dot_index <= 0 or dot_index == len(leaf) - 1:
            raise UnsupportedMediaTypeError(
                "非対応のファイル形式です。許可された拡張子のファイルを選択してください。",
                code="UNSUPPORTED_EXTENSION",
            )
        raw_stem = leaf[:dot_index]
        ext = leaf[dot_index:].lower()
        if ext not in allowed_set:
            raise UnsupportedMediaTypeError(
                "非対応のファイル拡張子です。対応形式のファイルを選択してください。",
                code="UNSUPPORTED_EXTENSION",
            )

    # ASCII ダウンロード用ステム（[A-Za-z0-9_-] のみ・上限 80 文字・Windows 予約名対策）
    ascii_stem = _ASCII_STEM_SAFE_RE.sub("_", raw_stem)
    ascii_stem = _MULTI_UNDERSCORE_RE.sub("_", ascii_stem).strip("_")
    if not ascii_stem:
        ascii_stem = "dotenv" if is_exact_dotenv else "file"
    head_token = raw_stem.split(".", 1)[0].strip().upper()
    if head_token in _WINDOWS_RESERVED_NAMES:
        ascii_stem = f"_{ascii_stem}"
    if len(ascii_stem) > _MAX_ASCII_STEM_LENGTH:
        ascii_stem = ascii_stem[:_MAX_ASCII_STEM_LENGTH].rstrip("_") or "file"

    # UTF-8 ダウンロード名・表示名
    utf8_stem = raw_stem.strip(" .")
    if not utf8_stem:
        utf8_stem = "dotenv" if is_exact_dotenv else "file"
    utf8_head = utf8_stem.split(".", 1)[0].strip().upper()
    if utf8_head in _WINDOWS_RESERVED_NAMES:
        utf8_stem = f"_{utf8_stem}"
    if len(utf8_stem) > _MAX_UTF8_STEM_LENGTH:
        utf8_stem = utf8_stem[:_MAX_UTF8_STEM_LENGTH].rstrip(" .") or "file"

    display_name = ".env" if is_exact_dotenv else f"{utf8_stem}{ext}"
    if len(display_name) > _MAX_RAW_UPLOAD_DISPLAY_LENGTH:
        display_name = f"{display_name[: _MAX_RAW_UPLOAD_DISPLAY_LENGTH - len(ext)]}{ext}"

    ascii_download = f"{ascii_stem}_masked{ext}"
    download_name = f"{utf8_stem}_masked{ext}"
    media_type = EXTENSION_MEDIA_TYPES.get(ext, "text/plain; charset=utf-8")
    return SanitizedFilename(
        original_display_name=display_name,
        download_filename=download_name,
        ascii_download_filename=ascii_download,
        extension=ext,
        media_type=media_type,
    )


def build_content_disposition(sanitized: SanitizedFilename) -> str:
    """RFC 5987 / 6266 準拠の安全な Content-Disposition ヘッダ値を生成する。"""
    ascii_name = sanitized.ascii_download_filename
    encoded_utf8 = quote(sanitized.download_filename, safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded_utf8}"


def decode_uploaded_bytes(raw: bytes) -> tuple[str, DetectedEncoding]:
    """アップロードバイト列を NUL 拒否した上で UTF-8 BOM / UTF-8 / cp932 厳密デコードする。"""
    if not raw:
        raise ValidationError("空のファイル（0 バイト）は処理できません。", code="EMPTY_FILE")
    if b"\x00" in raw:
        raise ValidationError(
            "バイナリファイル（NUL バイト含有）は処理できません。",
            code="INVALID_FILE_CONTENT",
        )
    if raw.startswith(_UTF8_BOM):
        try:
            return raw[len(_UTF8_BOM) :].decode("utf-8", errors="strict"), "utf-8-bom"
        except UnicodeDecodeError as exc:
            raise ValidationError(
                "ファイルの文字コードを判別できませんでした（UTF-8 / cp932 対応）。",
                code="UNSUPPORTED_ENCODING",
            ) from exc
    try:
        return raw.decode("utf-8", errors="strict"), "utf-8"
    except UnicodeDecodeError:
        pass
    try:
        return raw.decode("cp932", errors="strict"), "cp932"
    except UnicodeDecodeError as exc:
        raise ValidationError(
            "ファイルの文字コードを判別できませんでした（UTF-8 / cp932 対応）。",
            code="UNSUPPORTED_ENCODING",
        ) from exc


def _extract_multipart_boundary(headers: list[tuple[bytes, bytes]]) -> bytes:
    ct_values = get_header_values(headers, "content-type")
    if len(ct_values) != 1:
        raise UnsupportedMediaTypeError(
            "Content-Type は multipart/form-data で指定してください。"
        )
    content_type, params = parse_options_header(ct_values[0].encode("latin-1"))
    if content_type.lower() != b"multipart/form-data":
        raise UnsupportedMediaTypeError(
            "Content-Type は multipart/form-data で指定してください。"
        )
    boundary = params.get(b"boundary")
    if not boundary or not (1 <= len(boundary) <= _MAX_BOUNDARY_LENGTH):
        raise ValidationError("multipart boundary が不正です。", code="VALIDATION_ERROR")
    return boundary


def _extract_disposition_filename(params: dict[bytes, bytes]) -> str | None:
    raw_ext = params.get(b"filename*")
    if raw_ext is not None:
        try:
            text_ext = raw_ext.decode("latin-1")
            charset, _lang, value = text_ext.split("'", 2)
            if charset.lower() != "utf-8":
                raise ValidationError("ファイル名の文字コードが不正です。", code="INVALID_FILENAME")
            return unquote(value, encoding="utf-8", errors="strict")
        except (ValueError, UnicodeDecodeError) as exc:
            raise ValidationError("ファイル名の形式が不正です。", code="INVALID_FILENAME") from exc

    raw_name = params.get(b"filename")
    if raw_name is None:
        return None
    try:
        return raw_name.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValidationError(
            "ファイル名の文字コードが不正です。", code="INVALID_FILENAME"
        ) from exc


def _extract_disposition_name(params: dict[bytes, bytes]) -> str | None:
    raw_name = params.get(b"name")
    if raw_name is None:
        return None
    try:
        return raw_name.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValidationError("フォーム項目名が不正です。", code="VALIDATION_ERROR") from exc


class _InMemoryMultipartCollector:
    """ディスクに一切書き込まず RAM の bytearray で multipart を受信・検証する。"""

    def __init__(self, config: AppConfig) -> None:
        self._config = config
        self.ended = False
        self.fields: dict[str, str] = {}
        self.file_count = 0
        self.field_count = 0
        self.total_form_bytes = 0
        self.sanitized_filename: SanitizedFilename | None = None
        self.file_buf = bytearray()

        self._current_is_file = False
        self._current_field_name: str | None = None
        self._current_field_buf = bytearray()
        self._header_bytes = 0
        self._cur_header_name = bytearray()
        self._cur_header_value = bytearray()
        self._part_headers: dict[str, str] = {}

    def callbacks(self) -> dict[str, Any]:
        return {
            "on_part_begin": self._on_part_begin,
            "on_header_field": self._on_header_field,
            "on_header_value": self._on_header_value,
            "on_header_end": self._on_header_end,
            "on_headers_finished": self._on_headers_finished,
            "on_part_data": self._on_part_data,
            "on_part_end": self._on_part_end,
            "on_end": self._on_end,
        }

    def clear(self) -> None:
        self.file_buf.clear()
        self._current_field_buf.clear()
        self._cur_header_name.clear()
        self._cur_header_value.clear()

    def _on_part_begin(self) -> None:
        self._current_is_file = False
        self._current_field_name = None
        self._current_field_buf.clear()
        self._header_bytes = 0
        self._cur_header_name.clear()
        self._cur_header_value.clear()
        self._part_headers.clear()

    def _on_header_field(self, data: bytes, start: int, end: int) -> None:
        self._header_bytes += end - start
        if self._header_bytes > self._config.max_multipart_header_bytes:
            raise ValidationError(
                "パートヘッダのサイズが上限を超えています。", code="VALIDATION_ERROR"
            )
        self._cur_header_name.extend(data[start:end])

    def _on_header_value(self, data: bytes, start: int, end: int) -> None:
        self._header_bytes += end - start
        if self._header_bytes > self._config.max_multipart_header_bytes:
            raise ValidationError(
                "パートヘッダのサイズが上限を超えています。", code="VALIDATION_ERROR"
            )
        self._cur_header_value.extend(data[start:end])

    def _on_header_end(self) -> None:
        name = self._cur_header_name.decode("latin-1").strip().lower()
        value = self._cur_header_value.decode("latin-1").strip()
        if name in self._part_headers:
            raise ValidationError("パートヘッダが重複しています。", code="VALIDATION_ERROR")
        self._part_headers[name] = value
        self._cur_header_name.clear()
        self._cur_header_value.clear()

    def _on_headers_finished(self) -> None:
        raw_cd = self._part_headers.get("content-disposition")
        if not raw_cd:
            raise ValidationError(
                "Content-Disposition ヘッダが不足しています。", code="VALIDATION_ERROR"
            )
        disp_type, params = parse_options_header(raw_cd.encode("latin-1"))
        if disp_type.lower() != b"form-data":
            raise ValidationError("不正なフォームパートです。", code="VALIDATION_ERROR")

        field_name = _extract_disposition_name(params)
        if not field_name:
            raise ValidationError("フォーム項目名が不足しています。", code="VALIDATION_ERROR")
        raw_filename = _extract_disposition_filename(params)

        if field_name == "file":
            self.file_count += 1
            if self.file_count > self._config.max_multipart_files:
                raise ValidationError(
                    "アップロードできるファイルは一度に 1 件のみです。",
                    code="VALIDATION_ERROR",
                )
            if raw_filename is None:
                raise ValidationError(
                    "file 項目にはファイルを指定してください。",
                    code="VALIDATION_ERROR",
                )
            self.sanitized_filename = validate_and_sanitize_filename(
                raw_filename,
                self._config.allowed_extensions,
            )
            self._current_is_file = True
            self._current_field_name = "file"
            return

        if field_name not in _KNOWN_FILE_FORM_FIELDS:
            raise ValidationError(
                "許可されていないフォーム項目が含まれています。",
                code="VALIDATION_ERROR",
            )
        if raw_filename is not None:
            raise ValidationError(
                "設定項目にファイルは指定できません。",
                code="VALIDATION_ERROR",
            )
        if field_name in self.fields:
            raise ValidationError(
                "フォーム項目が重複しています。",
                code="VALIDATION_ERROR",
            )
        self.field_count += 1
        if self.field_count > self._config.max_multipart_fields:
            raise ValidationError("フォーム項目数が上限を超えています。", code="VALIDATION_ERROR")
        self._current_is_file = False
        self._current_field_name = field_name

    def _on_part_data(self, data: bytes, start: int, end: int) -> None:
        chunk = data[start:end]
        if not chunk:
            return
        if self._current_is_file:
            if len(self.file_buf) + len(chunk) > self._config.max_upload_bytes:
                limit_mb = self._config.max_upload_bytes // (1024 * 1024)
                raise PayloadTooLargeError(
                    f"ファイルサイズが上限（{limit_mb} MB）を超えています。",
                    code="FILE_TOO_LARGE",
                )
            self.file_buf.extend(chunk)
            return

        if len(self._current_field_buf) + len(chunk) > self._config.max_part_size_bytes:
            raise PayloadTooLargeError(
                "フォーム項目のサイズが上限を超えています。",
                code="FILE_TOO_LARGE",
            )
        self.total_form_bytes += len(chunk)
        if self.total_form_bytes > self._config.max_total_form_fields_bytes:
            raise PayloadTooLargeError(
                "フォーム項目全体のサイズが上限を超えています。",
                code="FILE_TOO_LARGE",
            )
        self._current_field_buf.extend(chunk)

    def _on_part_end(self) -> None:
        if not self._current_is_file and self._current_field_name is not None:
            try:
                value = self._current_field_buf.decode("utf-8", errors="strict")
            except UnicodeDecodeError as exc:
                raise ValidationError(
                    "フォーム項目の文字コードが不正です。", code="VALIDATION_ERROR"
                ) from exc
            self.fields[self._current_field_name] = value
        self._current_field_name = None
        self._current_field_buf.clear()

    def _on_end(self) -> None:
        self.ended = True


async def stream_multipart_memory(request: Request, config: AppConfig) -> ParsedFileUpload:
    """request.stream() を RAM 上で直接 multipart 解析する（ディスク書き込みゼロ）。"""
    raw_headers: list[tuple[bytes, bytes]] = list(request.scope.get("headers", []))
    validate_content_length_header(raw_headers, config)
    boundary = _extract_multipart_boundary(raw_headers)

    max_stream_bytes = config.max_upload_bytes + config.multipart_overhead_bytes
    collector = _InMemoryMultipartCollector(config)
    parser = MultipartParser(boundary, callbacks=collector.callbacks())

    total_received = 0
    started_at = time.monotonic()
    stream_iter = request.stream().__aiter__()
    try:
        while True:
            elapsed = time.monotonic() - started_at
            remaining = config.upload_total_timeout_seconds - elapsed
            if remaining <= 0:
                raise RequestTimeoutError()
            chunk_timeout = min(config.upload_idle_timeout_seconds, remaining)
            try:
                chunk = await asyncio.wait_for(stream_iter.__anext__(), timeout=chunk_timeout)
            except StopAsyncIteration:
                break
            except (TimeoutError, asyncio.TimeoutError) as exc:
                raise RequestTimeoutError() from exc
            except ClientDisconnect as exc:
                raise ValidationError(
                    "アップロードが途中で切断されました。",
                    code="VALIDATION_ERROR",
                ) from exc
            if not chunk:
                continue
            total_received += len(chunk)
            if total_received > max_stream_bytes:
                raise PayloadTooLargeError(
                    "アップロードサイズが上限を超えています。",
                    code="PAYLOAD_TOO_LARGE",
                )
            try:
                parser.write(chunk)
            except (MultipartParseError, ParseError) as exc:
                raise ValidationError(
                    "アップロードデータの形式が不正です。",
                    code="VALIDATION_ERROR",
                ) from exc

        try:
            parser.finalize()
        except (MultipartParseError, ParseError) as exc:
            raise ValidationError(
                "アップロードデータが不完全または不正です。",
                code="VALIDATION_ERROR",
            ) from exc

        if not collector.ended:
            raise ValidationError(
                "アップロードデータが途中で切断されました。",
                code="VALIDATION_ERROR",
            )
        if collector.file_count == 0 or collector.sanitized_filename is None:
            raise ValidationError(
                "ファイル（file）が指定されていません。",
                code="VALIDATION_ERROR",
            )
        if len(collector.file_buf) == 0:
            raise ValidationError(
                "空のファイル（0 バイト）は処理できません。",
                code="EMPTY_FILE",
            )

        content = bytes(collector.file_buf)
        return ParsedFileUpload(
            sanitized_filename=collector.sanitized_filename,
            content=content,
            size_bytes=len(content),
            fields=dict(collector.fields),
        )
    finally:
        collector.clear()
