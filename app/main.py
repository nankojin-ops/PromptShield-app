"""FastAPI アプリケーションファクトリ・純 ASGI SecurityMiddleware・API ルーティング。"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError as PydanticValidationError
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.config import (
    ALLOWED_EXTENSIONS,
    APP_VERSION,
    BUILTIN_CATEGORIES,
    CATEGORY_METADATA,
    EXTENSION_MEDIA_TYPES,
    PRESETS,
    AppConfig,
    load_config,
    resolve_preset_options,
)
from app.masker import mask_text, unmask_text
from app.models import (
    AppError,
    DeleteSessionResponse,
    ErrorBody,
    ErrorResponse,
    ExcludedItem,
    FileMaskResponse,
    HealthResponse,
    MaskRequest,
    MaskResponse,
    SessionInfoResponse,
    UnmaskRequest,
    UnmaskResponse,
    ValidationError,
)
from app.session_store import SessionStore
from app.validator import (
    build_content_disposition,
    decode_uploaded_bytes,
    parse_strict_json,
    read_strict_json_body,
    stream_multipart_memory,
    validate_content_length_header,
    validate_host_header,
    validate_origin_headers,
    validate_request_path,
    validate_session_id,
    validate_text_input,
)

logger = logging.getLogger(__name__)

STATIC_DIR = Path(__file__).resolve().parent / "static"

CSP_HEADER_VALUE = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "frame-ancestors 'none'; "
    "form-action 'self'"
)


def _security_headers(*, force_no_store: bool) -> dict[str, str]:
    headers = {
        "Content-Security-Policy": CSP_HEADER_VALUE,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
    }
    if force_no_store:
        headers["Cache-Control"] = "no-store"
    return headers


def _error_json_response(
    *,
    status_code: int,
    code: str,
    message: str,
    detail: dict[str, Any] | None = None,
) -> JSONResponse:
    body = ErrorResponse(error=ErrorBody(code=code, message=message, detail=detail))
    return JSONResponse(
        status_code=status_code,
        content=body.model_dump(),
        headers=_security_headers(force_no_store=True),
    )


class SecurityMiddleware:
    """純 ASGI セキュリティミドルウェア（Host/Origin/Referer/SFS/パス/WebSocket拒否）。"""

    def __init__(self, app: ASGIApp, *, config: AppConfig) -> None:
        self.app = app
        self._config = config

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope["type"]
        if scope_type == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope_type == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        if scope_type != "http":
            return

        path: str = scope.get("path", "")
        raw_path: bytes = scope.get("raw_path", b"")
        is_api = path.startswith("/api/")
        headers: list[tuple[bytes, bytes]] = list(scope.get("headers", []))
        scheme: str = scope.get("scheme", "http")
        method: str = scope.get("method", "GET")

        try:
            validate_request_path(path, raw_path)
            host_port = validate_host_header(
                headers,
                scheme=scheme,
                allowed_hosts=self._config.allowed_hosts,
            )
            validate_origin_headers(
                headers,
                path=path,
                method=method,
                scheme=scheme,
                host_port=host_port,
            )
            validate_content_length_header(headers, self._config)
        except AppError as exc:
            response = _error_json_response(
                status_code=exc.status_code,
                code=exc.code,
                message=exc.message,
                detail=exc.detail,
            )
            await response(scope, receive, send)
            return

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 200))
                force_no_store = is_api or status_code >= 400
                raw_out: list[tuple[bytes, bytes]] = list(message.get("headers", []))
                existing_keys = {k.lower() for k, _ in raw_out}
                for key, value in _security_headers(force_no_store=force_no_store).items():
                    key_b = key.lower().encode("latin-1")
                    if key_b not in existing_keys:
                        raw_out.append((key_b, value.encode("latin-1")))
                message["headers"] = raw_out
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


_ALLOWED_VALIDATION_FIELDS: frozenset[str] = frozenset(
    {
        "text",
        "mode",
        "preset",
        "enabled_categories",
        "exclude_loopback",
        "custom_terms",
        "custom_case_sensitive",
        "allowlist",
        "excluded_items",
        "session_id",
        "category",
        "value",
        "response_mode",
        "file",
    }
)


def _extract_validation_field(exc: RequestValidationError | PydanticValidationError) -> str | None:
    errors = exc.errors()
    if not errors:
        return None
    loc = errors[0].get("loc", ())
    if not loc:
        return None
    candidate = str(loc[-1])
    if candidate in _ALLOWED_VALIDATION_FIELDS:
        return candidate
    return "unknown"


def _validate_term_list(
    terms: list[str],
    *,
    field: str,
    max_items: int,
    max_length: int,
) -> list[str]:
    if len(terms) > max_items:
        raise ValidationError(
            f"{field} は最大 {max_items} 件まで指定できます。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    validated: list[str] = []
    for item in terms:
        validate_text_input(item, field=field, max_chars=max_length)
        validated.append(item)
    return validated


def _validate_excluded_items(
    items: list[ExcludedItem],
    config: AppConfig,
) -> list[ExcludedItem]:
    if len(items) > config.max_excluded_items:
        raise ValidationError(
            f"excluded_items は最大 {config.max_excluded_items} 件まで指定できます。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": "excluded_items"},
        )
    total_bytes = 0
    for item in items:
        validate_text_input(
            item.value,
            field="excluded_items",
            forbid_empty=True,
        )
        encoded_len = len(item.value.encode("utf-8"))
        if encoded_len > config.max_excluded_value_bytes:
            raise ValidationError(
                "excluded_items の単一項目サイズが上限を超えています。",
                code="VALIDATION_ERROR",
                status_code=422,
                detail={"field": "excluded_items"},
            )
        total_bytes += encoded_len
        if total_bytes > config.max_excluded_total_bytes:
            raise AppError(
                "excluded_items の合計サイズが上限を超えています。",
                status_code=413,
                code="PAYLOAD_TOO_LARGE",
                detail={"field": "excluded_items"},
            )
    return items


def _validate_mask_options(
    req: MaskRequest,
    config: AppConfig,
    *,
    check_text_limit: bool,
) -> tuple[frozenset[str], bool, list[str], list[str], list[ExcludedItem]]:
    validate_text_input(
        req.text,
        field="text",
        max_bytes=config.max_text_bytes if check_text_limit else None,
    )
    if req.enabled_categories is not None:
        if any(cat not in BUILTIN_CATEGORIES for cat in req.enabled_categories):
            raise ValidationError(
                "不正なカテゴリが指定されています。",
                code="VALIDATION_ERROR",
                status_code=422,
                detail={"field": "enabled_categories"},
            )
    try:
        enabled_categories, exclude_loopback = resolve_preset_options(
            preset=req.preset,
            enabled_categories=(
                list(req.enabled_categories) if req.enabled_categories is not None else None
            ),
            exclude_loopback=req.exclude_loopback,
        )
    except ValueError as exc:
        raise ValidationError(
            "不正なプリセットが指定されています。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": "preset"},
        ) from exc

    custom_terms = _validate_term_list(
        req.custom_terms,
        field="custom_terms",
        max_items=config.max_custom_terms,
        max_length=config.max_term_length,
    )
    allowlist = _validate_term_list(
        req.allowlist,
        field="allowlist",
        max_items=config.max_allowlist_terms,
        max_length=config.max_term_length,
    )
    excluded_items = _validate_excluded_items(req.excluded_items, config)
    return enabled_categories, exclude_loopback, custom_terms, allowlist, excluded_items


def _parse_bool_form_field(raw: str | None, *, default: bool, field: str) -> bool:
    if raw is None or raw == "":
        return default
    lowered = raw.strip().lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    raise ValidationError(
        f"{field} は true または false で指定してください。",
        code="VALIDATION_ERROR",
        status_code=422,
        detail={"field": field},
    )


def _parse_json_list_field(raw: str | None, *, field: str) -> list[Any] | None:
    if raw is None or raw.strip() == "":
        return None
    parsed = parse_strict_json(raw)
    if not isinstance(parsed, list):
        raise ValidationError(
            f"{field} は JSON 配列で指定してください。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field},
        )
    return parsed


def _build_mask_request_from_form(text: str, fields: dict[str, str]) -> tuple[MaskRequest, str]:
    response_mode = (fields.get("response_mode") or "file").strip().lower()
    if response_mode not in ("file", "json"):
        raise ValidationError(
            "response_mode は file または json で指定してください。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": "response_mode"},
        )

    payload: dict[str, Any] = {"text": text}
    if "mode" in fields and fields["mode"] != "":
        payload["mode"] = fields["mode"].strip()
    if "preset" in fields and fields["preset"] != "":
        payload["preset"] = fields["preset"].strip()

    enabled_categories = _parse_json_list_field(
        fields.get("enabled_categories"),
        field="enabled_categories",
    )
    if enabled_categories is not None:
        payload["enabled_categories"] = enabled_categories

    if "exclude_loopback" in fields and fields["exclude_loopback"] != "":
        payload["exclude_loopback"] = _parse_bool_form_field(
            fields.get("exclude_loopback"),
            default=True,
            field="exclude_loopback",
        )

    custom_terms = _parse_json_list_field(fields.get("custom_terms"), field="custom_terms")
    if custom_terms is not None:
        payload["custom_terms"] = custom_terms

    if "custom_case_sensitive" in fields and fields["custom_case_sensitive"] != "":
        payload["custom_case_sensitive"] = _parse_bool_form_field(
            fields.get("custom_case_sensitive"),
            default=False,
            field="custom_case_sensitive",
        )

    allowlist = _parse_json_list_field(fields.get("allowlist"), field="allowlist")
    if allowlist is not None:
        payload["allowlist"] = allowlist

    excluded_items = _parse_json_list_field(fields.get("excluded_items"), field="excluded_items")
    if excluded_items is not None:
        payload["excluded_items"] = excluded_items

    try:
        mask_req = MaskRequest.model_validate(payload)
    except PydanticValidationError as exc:
        field_name = _extract_validation_field(exc)
        raise ValidationError(
            "リクエストパラメータの形式が正しくありません。",
            code="VALIDATION_ERROR",
            status_code=422,
            detail={"field": field_name} if field_name else None,
        ) from exc
    return mask_req, response_mode


def create_app(*, config: AppConfig | None = None) -> FastAPI:
    """DI 可能な FastAPI アプリケーションを生成する。"""
    resolved_config = config if config is not None else load_config()
    session_store = SessionStore(resolved_config)

    @asynccontextmanager
    async def lifespan(fastapi_app: FastAPI) -> AsyncIterator[None]:
        fastapi_app.state.config = resolved_config
        fastapi_app.state.session_store = session_store
        try:
            yield
        finally:
            session_store.clear()

    fastapi_app = FastAPI(
        title="PromptShield",
        version=APP_VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    fastapi_app.state.config = resolved_config
    fastapi_app.state.session_store = session_store
    fastapi_app.add_middleware(SecurityMiddleware, config=resolved_config)

    @fastapi_app.exception_handler(AppError)
    async def handle_app_error(_request: Request, exc: AppError) -> JSONResponse:
        return _error_json_response(
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            detail=exc.detail,
        )

    @fastapi_app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        field_name = _extract_validation_field(exc)
        return _error_json_response(
            status_code=422,
            code="VALIDATION_ERROR",
            message="リクエストパラメータの形式が正しくありません。入力内容を確認してください。",
            detail={"field": field_name} if field_name else None,
        )

    @fastapi_app.exception_handler(StarletteHTTPException)
    @fastapi_app.exception_handler(HTTPException)
    async def handle_http_exception(
        _request: Request,
        exc: StarletteHTTPException | HTTPException,
    ) -> JSONResponse:
        status = exc.status_code
        if status == 404:
            code, message = "NOT_FOUND", "指定されたリソースが見つかりません。"
        elif status == 405:
            code, message = "METHOD_NOT_ALLOWED", "許可されていない HTTP メソッドです。"
        else:
            code, message = "HTTP_ERROR", "リクエストを処理できませんでした。"
        return _error_json_response(status_code=status, code=code, message=message)

    @fastapi_app.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, exc: Exception) -> JSONResponse:
        logger.warning("未処理エラーが発生しました (%s)", type(exc).__name__)
        return _error_json_response(
            status_code=500,
            code="INTERNAL_ERROR",
            message="内部エラーが発生しました。",
        )

    @fastapi_app.get("/api/health", response_model=HealthResponse)
    async def health(request: Request) -> HealthResponse:
        store: SessionStore = request.app.state.session_store
        active_sessions, session_bytes = store.stats()
        return HealthResponse(
            status="ok",
            version=APP_VERSION,
            active_sessions=active_sessions,
            max_sessions=resolved_config.max_sessions,
            session_bytes=session_bytes,
            max_total_session_bytes=resolved_config.max_total_session_bytes,
        )

    @fastapi_app.get("/api/config")
    async def get_config() -> dict[str, Any]:
        return {
            "version": APP_VERSION,
            "categories": list(CATEGORY_METADATA),
            "presets": [
                {
                    "id": p["id"],
                    "label": p["label"],
                    "description": p["description"],
                    "enabled_categories": list(p["enabled_categories"]),  # type: ignore[arg-type]
                    "exclude_loopback": p["exclude_loopback"],
                }
                for p in PRESETS.values()
            ],
            "allowed_extensions": list(ALLOWED_EXTENSIONS),
            "extension_media_types": dict(EXTENSION_MEDIA_TYPES),
            "limits": {
                "max_text_bytes": resolved_config.max_text_bytes,
                "max_json_body_bytes": resolved_config.max_json_body_bytes,
                "max_upload_bytes": resolved_config.max_upload_bytes,
                "session_ttl_seconds": resolved_config.session_ttl_seconds,
                "max_sessions": resolved_config.max_sessions,
                "max_total_session_bytes": resolved_config.max_total_session_bytes,
                "max_custom_terms": resolved_config.max_custom_terms,
                "max_allowlist_terms": resolved_config.max_allowlist_terms,
                "max_term_length": resolved_config.max_term_length,
                "max_excluded_items": resolved_config.max_excluded_items,
                "max_excluded_value_bytes": resolved_config.max_excluded_value_bytes,
                "max_excluded_total_bytes": resolved_config.max_excluded_total_bytes,
                "max_detections": resolved_config.max_detections,
                "max_restored_text_bytes": resolved_config.max_restored_text_bytes,
                "max_unmatched_placeholders": resolved_config.max_unmatched_placeholders,
                "max_detection_preview_chars": resolved_config.max_detection_preview_chars,
                "max_ui_detection_rows": resolved_config.max_ui_detection_rows,
            },
            "defaults": {
                "mode": "placeholder",
                "preset": "standard",
                "enabled_categories": list(PRESETS["standard"]["enabled_categories"]),  # type: ignore[arg-type]
                "exclude_loopback": bool(PRESETS["standard"]["exclude_loopback"]),
            },
        }

    @fastapi_app.post("/api/mask", response_model=MaskResponse)
    async def api_mask(request: Request) -> MaskResponse:
        raw_json = await read_strict_json_body(request, resolved_config)
        try:
            mask_req = MaskRequest.model_validate(raw_json)
        except PydanticValidationError as exc:
            field_name = _extract_validation_field(exc)
            raise ValidationError(
                "リクエストパラメータの形式が正しくありません。",
                code="VALIDATION_ERROR",
                status_code=422,
                detail={"field": field_name} if field_name else None,
            ) from exc

        enabled_categories, exclude_loopback, custom_terms, allowlist, excluded_items = (
            _validate_mask_options(mask_req, resolved_config, check_text_limit=True)
        )
        result = await run_in_threadpool(
            mask_text,
            mask_req.text,
            mode=mask_req.mode,
            enabled_categories=enabled_categories,
            exclude_loopback=exclude_loopback,
            custom_terms=custom_terms,
            custom_case_sensitive=mask_req.custom_case_sensitive,
            allowlist=allowlist,
            excluded_items=excluded_items,
            max_detections=resolved_config.max_detections,
            max_excluded_value_bytes=resolved_config.max_excluded_value_bytes,
            max_detection_preview_chars=resolved_config.max_detection_preview_chars,
            max_pem_bytes=resolved_config.max_pem_bytes,
            max_pem_hard_cap=resolved_config.max_pem_hard_cap,
        )

        store: SessionStore = request.app.state.session_store
        session_id: str | None = None
        expires_at: str | None = None
        remaining_seconds: int | None = None
        if mask_req.mode == "placeholder" and result.total_detections >= 1:
            session_id, expires_at, remaining_seconds = store.create(
                mapping=result.mapping,
                category_counts=result.category_counts,
            )

        return MaskResponse(
            session_id=session_id,
            mode=mask_req.mode,
            masked_text=result.masked_text,
            detections=result.detections,
            total_detections=result.total_detections,
            unique_detections=result.unique_detections,
            category_counts=result.category_counts,
            expires_at=expires_at,
            remaining_seconds=remaining_seconds,
        )

    @fastapi_app.post("/api/mask/file", response_model=None)
    async def api_mask_file(request: Request) -> Response | FileMaskResponse:
        parsed = await stream_multipart_memory(request, resolved_config)
        decoded_text, detected_encoding = await run_in_threadpool(
            decode_uploaded_bytes,
            parsed.content,
        )
        mask_req, response_mode = _build_mask_request_from_form(decoded_text, parsed.fields)
        enabled_categories, exclude_loopback, custom_terms, allowlist, excluded_items = (
            _validate_mask_options(mask_req, resolved_config, check_text_limit=False)
        )
        result = await run_in_threadpool(
            mask_text,
            mask_req.text,
            mode=mask_req.mode,
            enabled_categories=enabled_categories,
            exclude_loopback=exclude_loopback,
            custom_terms=custom_terms,
            custom_case_sensitive=mask_req.custom_case_sensitive,
            allowlist=allowlist,
            excluded_items=excluded_items,
            max_detections=resolved_config.max_detections,
            max_excluded_value_bytes=resolved_config.max_excluded_value_bytes,
            max_detection_preview_chars=resolved_config.max_detection_preview_chars,
            max_pem_bytes=resolved_config.max_pem_bytes,
            max_pem_hard_cap=resolved_config.max_pem_hard_cap,
        )

        store: SessionStore = request.app.state.session_store
        session_id: str | None = None
        expires_at: str | None = None
        remaining_seconds: int | None = None
        if mask_req.mode == "placeholder" and result.total_detections >= 1:
            session_id, expires_at, remaining_seconds = store.create(
                mapping=result.mapping,
                category_counts=result.category_counts,
            )

        sanitized = parsed.sanitized_filename
        if response_mode == "json":
            return FileMaskResponse(
                session_id=session_id,
                mode=mask_req.mode,
                masked_text=result.masked_text,
                detections=result.detections,
                total_detections=result.total_detections,
                unique_detections=result.unique_detections,
                category_counts=result.category_counts,
                expires_at=expires_at,
                remaining_seconds=remaining_seconds,
                filename=sanitized.original_display_name,
                download_filename=sanitized.download_filename,
                detected_encoding=detected_encoding,
                size_bytes=parsed.size_bytes,
                media_type=sanitized.media_type,
            )

        headers: dict[str, str] = {
            "Content-Disposition": build_content_disposition(sanitized),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "X-PromptShield-Mode": mask_req.mode,
            "X-PromptShield-Total-Detections": str(result.total_detections),
            "X-PromptShield-Encoding": detected_encoding,
            "X-PromptShield-Category-Counts": json.dumps(
                result.category_counts,
                ensure_ascii=True,
                separators=(",", ":"),
            ),
        }
        if session_id is not None:
            headers["X-PromptShield-Session-Id"] = session_id

        return Response(
            content=result.masked_text.encode("utf-8"),
            media_type=sanitized.media_type,
            headers=headers,
        )

    @fastapi_app.post("/api/unmask", response_model=UnmaskResponse)
    async def api_unmask(request: Request) -> UnmaskResponse:
        raw_json = await read_strict_json_body(request, resolved_config)
        try:
            unmask_req = UnmaskRequest.model_validate(raw_json)
        except PydanticValidationError as exc:
            field_name = _extract_validation_field(exc)
            raise ValidationError(
                "リクエストパラメータの形式が正しくありません。",
                code="VALIDATION_ERROR",
                status_code=422,
                detail={"field": field_name} if field_name else None,
            ) from exc

        validated_id = validate_session_id(unmask_req.session_id)
        validate_text_input(
            unmask_req.text,
            field="text",
            max_bytes=resolved_config.max_text_bytes,
        )

        store: SessionStore = request.app.state.session_store
        mapping, expires_at, remaining_seconds = store.get_mapping_for_unmask(validated_id)
        try:
            result = await run_in_threadpool(
                unmask_text,
                unmask_req.text,
                mapping,
                max_restored_text_bytes=resolved_config.max_restored_text_bytes,
                max_unmatched_placeholders=resolved_config.max_unmatched_placeholders,
            )
        finally:
            mapping.clear()

        return UnmaskResponse(
            session_id=validated_id,
            restored_text=result.restored_text,
            restored_count=result.restored_count,
            restored_by_placeholder=result.restored_by_placeholder,
            unmatched_placeholders=result.unmatched_placeholders,
            unmatched_count=result.unmatched_count,
            unmatched_truncated=result.unmatched_truncated,
            expires_at=expires_at,
            remaining_seconds=remaining_seconds,
        )

    @fastapi_app.get("/api/sessions/{session_id}", response_model=SessionInfoResponse)
    async def get_session(request: Request, session_id: str) -> SessionInfoResponse:
        validated_id = validate_session_id(session_id)
        store: SessionStore = request.app.state.session_store
        return store.get_info(validated_id)

    @fastapi_app.delete("/api/sessions/{session_id}", response_model=DeleteSessionResponse)
    async def delete_session(request: Request, session_id: str) -> DeleteSessionResponse:
        validated_id = validate_session_id(session_id)
        store: SessionStore = request.app.state.session_store
        deleted = store.delete(validated_id)
        return DeleteSessionResponse(session_id=validated_id, deleted=deleted)

    @fastapi_app.get("/")
    async def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html", media_type="text/html; charset=utf-8")

    fastapi_app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
    return fastapi_app


def _build_default_app() -> FastAPI:
    return create_app(config=load_config())


app = _build_default_app()
