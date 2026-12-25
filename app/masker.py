"""決定論的衝突解決・単調増加衝突回避採番・マスキング・シングルパス復元。"""

from __future__ import annotations

import bisect
from collections import Counter
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from app.config import (
    DEFAULT_MAX_DETECTIONS,
    DEFAULT_MAX_EXCLUDED_VALUE_BYTES,
    DEFAULT_MAX_RESTORED_TEXT_BYTES,
    MAX_DETECTION_PREVIEW_CHARS,
    MAX_PEM_BYTES,
    MAX_PEM_HARD_CAP,
    MAX_UNMATCHED_PLACEHOLDERS,
)
from app.detectors import (
    PLACEHOLDER_TOKEN_RE,
    compile_allowlist,
    detect_all,
    is_allowlisted_compiled,
)
from app.models import (
    DetectionSpan,
    DetectionSummary,
    ExcludedItem,
    MaskMode,
    PayloadTooLargeError,
    UnprocessableEntityError,
)


@dataclass(frozen=True, slots=True)
class MaskResult:
    """マスキング処理の内部結果。"""

    masked_text: str
    detections: list[DetectionSummary]
    mapping: dict[str, str]
    total_detections: int
    unique_detections: int
    category_counts: dict[str, int]


@dataclass(frozen=True, slots=True)
class UnmaskResult:
    """シングルパス復元処理の内部結果。"""

    restored_text: str
    restored_count: int
    restored_by_placeholder: dict[str, int]
    unmatched_placeholders: list[str]
    unmatched_count: int
    unmatched_truncated: bool


def _normalize_newlines(value: str) -> str:
    return value.replace("\r\n", "\n").replace("\r", "\n")


def resolve_overlaps(
    spans: Iterable[DetectionSpan],
    *,
    max_detections: int = DEFAULT_MAX_DETECTIONS,
) -> list[DetectionSpan]:
    """優先度高 → 最長一致 → 左端優先で重複スパンを決定論的に解決する。"""
    ordered = sorted(
        spans,
        key=lambda sp: (-sp.priority, -(sp.end - sp.start), sp.start),
    )
    accepted_starts: list[int] = []
    accepted_ends: list[int] = []
    accepted: list[DetectionSpan] = []

    for span in ordered:
        if span.end <= span.start:
            continue
        idx = bisect.bisect_right(accepted_starts, span.start)
        if idx > 0 and accepted_ends[idx - 1] > span.start:
            continue
        if idx < len(accepted_starts) and accepted_starts[idx] < span.end:
            continue
        accepted_starts.insert(idx, span.start)
        accepted_ends.insert(idx, span.end)
        accepted.append(span)
        if len(accepted) > max_detections:
            raise UnprocessableEntityError(
                f"検出件数が上限（{max_detections:,} 件）を超えました。"
                "テキストを分割するか、対象カテゴリを絞ってください。",
                code="TOO_MANY_DETECTIONS",
            )

    accepted.sort(key=lambda sp: sp.start)
    return accepted


def mask_text(
    text: str,
    *,
    mode: MaskMode = "placeholder",
    enabled_categories: frozenset[str],
    exclude_loopback: bool = True,
    custom_terms: Iterable[str] = (),
    custom_case_sensitive: bool = False,
    allowlist: Iterable[str] = (),
    excluded_items: Iterable[ExcludedItem] = (),
    max_detections: int = DEFAULT_MAX_DETECTIONS,
    max_excluded_value_bytes: int = DEFAULT_MAX_EXCLUDED_VALUE_BYTES,
    max_detection_preview_chars: int = MAX_DETECTION_PREVIEW_CHARS,
    max_pem_bytes: int = MAX_PEM_BYTES,
    max_pem_hard_cap: int = MAX_PEM_HARD_CAP,
) -> MaskResult:
    """テキスト中の個人情報・機密情報を一貫マスキングする。"""
    if not text:
        return MaskResult(
            masked_text="",
            detections=[],
            mapping={},
            total_detections=0,
            unique_detections=0,
            category_counts={},
        )

    raw_spans = detect_all(
        text,
        enabled_categories=enabled_categories,
        exclude_loopback=exclude_loopback,
        custom_terms=custom_terms,
        custom_case_sensitive=custom_case_sensitive,
        max_pem_bytes=max_pem_bytes,
        max_pem_hard_cap=max_pem_hard_cap,
    )

    compiled_allowlist = compile_allowlist(allowlist)
    excluded_keys = {
        (item.category, _normalize_newlines(item.value)) for item in excluded_items
    }

    # 除外は衝突解決前に適用（上位除外時に下位カテゴリが再評価される仕様）
    filtered_spans: list[DetectionSpan] = []
    for span in raw_spans:
        if is_allowlisted_compiled(span, compiled_allowlist):
            continue
        if (span.category, _normalize_newlines(span.text)) in excluded_keys:
            continue
        filtered_spans.append(span)

    resolved = resolve_overlaps(filtered_spans, max_detections=max_detections)
    if not resolved:
        return MaskResult(
            masked_text=text,
            detections=[],
            mapping={},
            total_detections=0,
            unique_detections=0,
            category_counts={},
        )

    # 既存テキスト内のプレースホルダ風トークンを事前予約（衝突回避 O(K + R)）
    reserved_placeholders: set[str] = {m.group(0) for m in PLACEHOLDER_TOKEN_RE.finditer(text)}
    next_index: dict[str, int] = {}

    def _allocate_placeholder(category: str) -> str:
        idx = next_index.get(category, 1)
        while True:
            candidate = f"[{category}_{idx}]"
            idx += 1
            if candidate not in reserved_placeholders:
                reserved_placeholders.add(candidate)
                next_index[category] = idx
                return candidate

    key_to_placeholder: dict[tuple[str, str], str] = {}
    key_counts: dict[tuple[str, str], int] = {}
    key_order: list[tuple[str, str]] = []
    mapping: dict[str, str] = {}
    category_counts: Counter[str] = Counter()

    chunks: list[str] = []
    cursor = 0
    for span in resolved:
        chunks.append(text[cursor : span.start])
        agg_key = (span.category, span.text)
        if agg_key not in key_to_placeholder:
            if mode == "redacted":
                placeholder = "[REDACTED]"
            else:
                placeholder = _allocate_placeholder(span.category)
                mapping[placeholder] = span.text
            key_to_placeholder[agg_key] = placeholder
            key_counts[agg_key] = 0
            key_order.append(agg_key)
        else:
            placeholder = key_to_placeholder[agg_key]

        key_counts[agg_key] += 1
        category_counts[span.category] += 1
        chunks.append(placeholder)
        cursor = span.end
    chunks.append(text[cursor:])

    detections: list[DetectionSummary] = []
    for agg_key in key_order:
        category, orig_value = agg_key
        encoded_len = len(orig_value.encode("utf-8"))
        excludable = encoded_len <= max_excluded_value_bytes
        preview = orig_value[:max_detection_preview_chars]
        detections.append(
            DetectionSummary(
                category=category,  # type: ignore[arg-type]
                placeholder=key_to_placeholder[agg_key],
                original_value=orig_value if excludable else "",
                preview=preview,
                original_truncated=not excludable,
                excludable=excludable,
                count=key_counts[agg_key],
            )
        )

    return MaskResult(
        masked_text="".join(chunks),
        detections=detections,
        mapping=mapping if mode == "placeholder" else {},
        total_detections=len(resolved),
        unique_detections=len(detections),
        category_counts=dict(category_counts),
    )


def unmask_text(
    text: str,
    mapping: Mapping[str, str],
    *,
    max_restored_text_bytes: int = DEFAULT_MAX_RESTORED_TEXT_BYTES,
    max_unmatched_placeholders: int = MAX_UNMATCHED_PLACEHOLDERS,
) -> UnmaskResult:
    """シングルパス正規表現走査により連鎖置換・二重置換なしで安全に復元する。"""
    if not text:
        return UnmaskResult(
            restored_text="",
            restored_count=0,
            restored_by_placeholder={},
            unmatched_placeholders=[],
            unmatched_count=0,
            unmatched_truncated=False,
        )

    chunks: list[str] = []
    total_out_bytes = 0
    cursor = 0
    restored_count = 0
    restored_by_placeholder: Counter[str] = Counter()
    unmatched_seen: set[str] = set()
    unmatched_list: list[str] = []

    def _append(segment: str) -> None:
        nonlocal total_out_bytes
        if not segment:
            return
        total_out_bytes += len(segment.encode("utf-8"))
        if total_out_bytes > max_restored_text_bytes:
            raise PayloadTooLargeError(
                "復元後のテキストサイズが上限を超えました。"
                "入力を分割して実行してください。"
            )
        chunks.append(segment)

    for match in PLACEHOLDER_TOKEN_RE.finditer(text):
        _append(text[cursor : match.start()])
        token = match.group(0)
        original = mapping.get(token)
        if original is not None:
            _append(original)
            restored_count += 1
            restored_by_placeholder[token] += 1
        else:
            _append(token)
            if token not in unmatched_seen:
                unmatched_seen.add(token)
                if len(unmatched_list) < max_unmatched_placeholders:
                    unmatched_list.append(token)
        cursor = match.end()

    _append(text[cursor:])
    unmatched_count = len(unmatched_seen)

    return UnmaskResult(
        restored_text="".join(chunks),
        restored_count=restored_count,
        restored_by_placeholder=dict(restored_by_placeholder),
        unmatched_placeholders=unmatched_list,
        unmatched_count=unmatched_count,
        unmatched_truncated=unmatched_count > max_unmatched_placeholders,
    )
