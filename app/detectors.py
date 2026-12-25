"""個人情報・機密情報の線形時間検出エンジン・誤検知防止検証・Allowlist 判定。"""

from __future__ import annotations

import base64
import binascii
import bisect
import ipaddress
import re
from collections.abc import Iterable
from dataclasses import dataclass

from app.config import (
    CATEGORY_PRIORITIES,
    MAX_PEM_BYTES,
    MAX_PEM_HARD_CAP,
)
from app.models import DetectionSpan

# 統一プレースホルダトークン形式（衝突回避採番・復元・自己除外で共用）
PLACEHOLDER_TOKEN_RE = re.compile(
    r"\[(?:EMAIL|PHONE|CARD|MYNUMBER|SECRET|IP|POSTAL|URL_CRED|CUSTOM)_[1-9][0-9]*\]"
)

_EMAIL_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])"
    r"([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})"
    r"(?![A-Za-z0-9.-])"
)

_PHONE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    # +81 (0)90-1234-5678 / +81-90-1234-5678 / +81 3 1234 5678 / +819012345678
    (
        "jp_intl",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"\+81(?:[ -]?\(0\)|[ -])?[0-9](?:[ -]?[0-9]){8,10}"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # 一般 E.164（国番号-加入者番号）
    (
        "e164",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"\+[1-9][0-9]{0,2}-[0-9][0-9 -]{5,15}[0-9]"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # (03) 1234-5678 / (045)123-4567 形式
    (
        "jp_paren_area",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"\(0[1-9][0-9]{0,3}\)[ -]?[0-9]{1,4}[ -]?[0-9]{4}"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # 03(1234)5678 形式
    (
        "jp_paren_mid",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"0[1-9][0-9]{0,3}\([0-9]{1,4}\)[0-9]{4}"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # 090 / 080 / 070 / 050 携帯・IP電話（区切り統一または連続11桁）
    (
        "jp_mobile",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"0[5789]0(?:-[0-9]{4}-[0-9]{4}| [0-9]{4} [0-9]{4}|[0-9]{8})"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # 0120 / 0800 / 0570 フリー・ナビダイヤル
    (
        "jp_toll",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"(?:0120|0570)(?:-[0-9]{3}-[0-9]{3}| [0-9]{3} [0-9]{3}|[0-9]{6})"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    (
        "jp_0800",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"0800(?:-[0-9]{3}-[0-9]{4}| [0-9]{3} [0-9]{4}|[0-9]{7})"
            r"(?![0-9A-Za-z-])"
        ),
    ),
    # 国内固定電話（区切りあり: 03-1234-5678, 045 123 4567, 0123-45-6789 等）
    (
        "jp_landline",
        re.compile(
            r"(?<![0-9A-Za-z-])"
            r"0[1-9][0-9]{0,3}(?:-[0-9]{1,4}-[0-9]{4}| [0-9]{1,4} [0-9]{4})"
            r"(?![0-9A-Za-z-])"
        ),
    ),
)

_CARD_RE = re.compile(r"(?<![0-9A-Za-z-])[0-9](?:[ -]?[0-9]){12,18}(?![0-9A-Za-z-])")
_MYNUMBER_RE = re.compile(r"(?<![0-9A-Za-z-])[0-9]{4}(?:[ -]?[0-9]{4}){2}(?![0-9A-Za-z-])")
_MYNUMBER_WEIGHTS: tuple[int, ...] = (6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2)

_IP_RE = re.compile(
    r"(?<![0-9A-Za-z.])([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?![0-9A-Za-z]|\.[0-9])"
)

_POSTAL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"〒[ \t\u3000]?[0-9]{3}-?[0-9]{4}(?![0-9])"),
    re.compile(r"(?<![0-9A-Za-z-])[0-9]{3}-[0-9]{4}(?![0-9A-Za-z-])"),
)

# シークレット誤検知防止のため、既知プレフィックスは動的結合で構築する
_DASH5 = "-" * 5
_PEM_LABEL_EXPR = r"((?: (?:PGP|[A-Z0-9]{1,16})){0,4} PRIVATE KEY(?: BLOCK)?)"
_PEM_BEGIN_RE = re.compile(_DASH5 + "BEGIN" + _PEM_LABEL_EXPR + _DASH5)
_PEM_END_RE = re.compile(_DASH5 + "END" + _PEM_LABEL_EXPR + _DASH5)
_PEM_HEADER_LINE_RE = re.compile(
    r"^(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):[ \t]*.*$"
)
_PEM_BODY_LINE_RE = re.compile(r"^(?:[A-Za-z0-9+/=_-]+|=[A-Za-z0-9+/]{4})$")

_SK_PREFIX = "s" + "k" + "-"
_AWS_PREFIX = "A" + "(?:KIA|SIA|ROA|IDA)"
_GH_PREFIX = "gh" + "[pousr]_"
_GH_FINE_PREFIX = "github" + "_pat_"
_GOOG_PREFIX = "AI" + "za"
_SLACK_PREFIX = "xo" + "x[baprs]-"
_BEARER_WORD = "Bear" + "er"

_SECRET_TOKEN_PATTERNS: tuple[re.Pattern[str], ...] = (
    # OpenAI / Anthropic
    re.compile(
        r"(?<![A-Za-z0-9_-])"
        + _SK_PREFIX
        + r"(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,256}"
        + r"(?![A-Za-z0-9_-])"
    ),
    # AWS アクセスキー ID（AKIA / ASIA / AROA / AIDA の4種のみ）
    re.compile(r"(?<![A-Za-z0-9_])" + _AWS_PREFIX + r"[0-9A-Z]{16}(?![A-Za-z0-9_])"),
    # GitHub トークン
    re.compile(
        r"(?<![A-Za-z0-9_])(?:"
        + _GH_PREFIX
        + r"[A-Za-z0-9]{20,255}|"
        + _GH_FINE_PREFIX
        + r"[A-Za-z0-9_]{22,255})(?![A-Za-z0-9_])"
    ),
    # Google API キー
    re.compile(r"(?<![A-Za-z0-9_-])" + _GOOG_PREFIX + r"[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])"),
    # Slack トークン
    re.compile(r"(?<![A-Za-z0-9_-])" + _SLACK_PREFIX + r"[0-9A-Za-z-]{10,200}(?![A-Za-z0-9_-])"),
    # JWT（前後境界＋各セグメント上限）
    re.compile(
        r"(?<![A-Za-z0-9_-])"
        r"eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}"
        r"(?![A-Za-z0-9_-])"
    ),
)

_BEARER_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])"
    + _BEARER_WORD
    + r"[ \t]+([A-Za-z0-9._~+/=-]{16,4096})(?![A-Za-z0-9._~+/=-])"
)
_BASIC_HEADER_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])(?:Proxy-)?Authorization[ \t]*:[ \t]*Basic[ \t]+"
    r"([A-Za-z0-9+/=_-]{4,4096})(?![A-Za-z0-9+/=_-])"
)
_BASIC_STANDALONE_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])Basic[ \t]+([A-Za-z0-9+/=]{8,4096})(?![A-Za-z0-9+/=])"
)

# .env / YAML / JSON 2段階線形抽出（後方参照ゼロ）
_KV_LINE_RE = re.compile(
    r"^(?:\ufeff)?([ \t]*)(?:export[ \t]+)?"
    r'(["\']?)([A-Za-z0-9_.-]{1,128})(["\']?)[ \t]*([:=])[ \t]*',
    re.MULTILINE,
)
_KV_INLINE_JSON_RE = re.compile(r'(?:^|[{,\[ \t])"([A-Za-z0-9_.-]{1,128})"[ \t]*:[ \t]*')
_YAML_BLOCK_INDICATOR_RE = re.compile(r"^[|>][+-]?[1-9]?(?:[ \t]+#.*)?[ \t]*$")
_SINGLE_ENV_REF_RE = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_.-]*\}$")
_KEY_NORM_RE = re.compile(r"[-.]")
_INLINE_COMMENT_RE = re.compile(r"[ \t]+#")

_SECRET_KEY_EXACT_TOKENS: frozenset[str] = frozenset(
    {
        "API_KEY",
        "APIKEY",
        "SECRET",
        "TOKEN",
        "PASS",
        "PASSWORD",
        "PASSWD",
        "PWD",
        "PRIVATE_KEY",
        "PRIVATEKEY",
        "ACCESS_KEY",
        "ACCESSKEY",
        "CLIENT_SECRET",
        "DATABASE_URL",
        "DB_PASS",
        "DB_PASSWORD",
        "REDIS_URL",
        "AUTH_TOKEN",
        "SESSION_SECRET",
        "WEBHOOK_URL",
        "CREDENTIAL",
        "CREDENTIALS",
        "ENCRYPTION_KEY",
        "SIGNING_KEY",
        "MASTER_KEY",
        "DSN",
        "CONN_STR",
        "CONNECTION_STRING",
        "BASIC_AUTH",
        "AUTH_HEADER",
    }
)
# _KEY_PART_RE によるトークン境界判定（BYPASS / COMPASS などの誤検知を防止）
_SECRET_KEY_CONTAINS_RE = re.compile(
    r"(?:^|_)(?:"
    r"API_?KEY|SECRET|TOKEN|PASS|PASSWORD|PASSWD|PWD|PRIVATE_?KEY|ACCESS_?KEY|"
    r"CLIENT_SECRET|DATABASE_URL|DB_PASS(?:WORD)?|REDIS_URL|AUTH_TOKEN|"
    r"SESSION_SECRET|WEBHOOK_URL|CREDENTIALS?|ENCRYPTION_KEY|SIGNING_KEY|"
    r"MASTER_KEY|DSN|CONN_STR|CONNECTION_STRING|BASIC_AUTH|AUTH_HEADER"
    r")(?:$|_)"
)
_NON_SECRET_KEY_SUFFIXES: tuple[str, ...] = (
    "_ENABLED",
    "_REQUIRED",
    "_DISABLED",
    "_COUNT",
    "_LENGTH",
    "_MIN_LENGTH",
    "_MAX_LENGTH",
    "_TTL",
    "_TIMEOUT",
    "_INTERVAL",
    "_RETRIES",
    "_MAX",
    "_MIN",
)
_TRIVIAL_SECRET_VALUES: frozenset[str] = frozenset({"true", "false", "null", "none", "~"})
_MAX_QUOTED_VALUE_LEN = MAX_PEM_BYTES

# URL 資格情報 / 秘密クエリ・フラグメント
_URL_AUTHORITY_RE = re.compile(
    r"[A-Za-z][A-Za-z0-9+.-]{0,15}://([^\s/?#\"'<>()\[\]]{1,2048})"
)
_URL_FULL_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]{0,15}://[^\s\"'<>()\[\]]{1,4096}")
_SECRET_QUERY_PARAMS: frozenset[str] = frozenset(
    {
        "api_key",
        "apikey",
        "token",
        "access_token",
        "id_token",
        "refresh_token",
        "secret",
        "client_secret",
        "password",
        "passwd",
        "pwd",
        "key",
        "auth",
        "sig",
        "signature",
        "x-amz-signature",
        "x-amz-security-token",
        "sas",
        "x-goog-signature",
    }
)


def _is_valid_email(local: str, domain: str) -> bool:
    if len(local) + 1 + len(domain) > 254:
        return False
    if local.startswith(".") or local.endswith(".") or ".." in local:
        return False
    if domain.startswith(".") or domain.endswith(".") or ".." in domain:
        return False
    labels = domain.split(".")
    if len(labels) < 2:
        return False
    for label in labels:
        if not label or label.startswith("-") or label.endswith("-"):
            return False
    return True


def _detect_email(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["EMAIL"]
    for match in _EMAIL_RE.finditer(text):
        local, domain = match.group(1), match.group(2)
        if _is_valid_email(local, domain):
            spans.append(
                DetectionSpan(
                    category="EMAIL",
                    start=match.start(),
                    end=match.end(),
                    text=match.group(0),
                    priority=priority,
                )
            )
    return spans


def _is_valid_phone(kind: str, raw: str) -> bool:
    if "--" in raw:
        return False
    digits = "".join(ch for ch in raw if ch.isdigit())
    if kind == "jp_intl":
        # +81 (0)90-1234-5678 は (0) を除いた国内相当桁数で検証
        after_cc = raw[3:].lstrip(" -")
        if after_cc.startswith("(0)"):
            # 81 + 0 + 9〜10桁 = 12〜13桁（0抜きで 11〜12桁）
            return len(digits) in (12, 13)
        return len(digits) in (11, 12)
    if kind == "e164":
        return 8 <= len(digits) <= 15
    if kind == "jp_mobile":
        return len(digits) == 11
    if kind == "jp_toll":
        return len(digits) == 10
    if kind == "jp_0800":
        return len(digits) == 11
    if kind in ("jp_landline", "jp_paren_area", "jp_paren_mid"):
        return len(digits) in (10, 11)
    return False


def _detect_phone(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["PHONE"]
    for kind, pattern in _PHONE_PATTERNS:
        for match in pattern.finditer(text):
            raw = match.group(0)
            if _is_valid_phone(kind, raw):
                spans.append(
                    DetectionSpan(
                        category="PHONE",
                        start=match.start(),
                        end=match.end(),
                        text=raw,
                        priority=priority,
                    )
                )
    return spans


def _is_valid_card_grouping(raw: str) -> bool:
    has_hyphen = "-" in raw
    has_space = " " in raw
    if has_hyphen and has_space:
        return False
    if not has_hyphen and not has_space:
        return 13 <= len(raw) <= 19
    sep = "-" if has_hyphen else " "
    groups = tuple(len(part) for part in raw.split(sep))
    if groups in ((4, 4, 4, 4), (4, 6, 5), (4, 6, 4)):
        return True
    if len(groups) == 4 and groups[:3] == (4, 4, 4) and 1 <= groups[3] <= 4:
        return True
    if len(groups) == 5 and groups[:4] == (4, 4, 4, 4) and 1 <= groups[4] <= 3:
        return True
    return False


def _passes_luhn(digits: str) -> bool:
    total = 0
    reverse_digits = digits[::-1]
    for idx, ch in enumerate(reverse_digits):
        num = ord(ch) - 48
        if idx % 2 == 1:
            num *= 2
            if num > 9:
                num -= 9
        total += num
    return total % 10 == 0


def _detect_card(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["CARD"]
    for match in _CARD_RE.finditer(text):
        raw = match.group(0)
        if not _is_valid_card_grouping(raw):
            continue
        digits = "".join(ch for ch in raw if ch.isdigit())
        if not (13 <= len(digits) <= 19):
            continue
        if len(set(digits)) == 1:
            continue
        if _passes_luhn(digits):
            spans.append(
                DetectionSpan(
                    category="CARD",
                    start=match.start(),
                    end=match.end(),
                    text=raw,
                    priority=priority,
                )
            )
    return spans


def _passes_mynumber_check_digit(digits: str) -> bool:
    total = 0
    for ch, weight in zip(digits[:11], _MYNUMBER_WEIGHTS, strict=True):
        total += (ord(ch) - 48) * weight
    remainder = total % 11
    check_digit = 0 if remainder <= 1 else 11 - remainder
    return check_digit == (ord(digits[11]) - 48)


def _detect_mynumber(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["MYNUMBER"]
    for match in _MYNUMBER_RE.finditer(text):
        raw = match.group(0)
        if "-" in raw and " " in raw:
            continue
        digits = "".join(ch for ch in raw if ch.isdigit())
        if len(digits) != 12 or len(set(digits)) == 1:
            continue
        if _passes_mynumber_check_digit(digits):
            spans.append(
                DetectionSpan(
                    category="MYNUMBER",
                    start=match.start(),
                    end=match.end(),
                    text=raw,
                    priority=priority,
                )
            )
    return spans


def _detect_ip(text: str, *, exclude_loopback: bool) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["IP"]
    for match in _IP_RE.finditer(text):
        raw = match.group(1)
        octets = raw.split(".")
        valid = True
        for oct_str in octets:
            if len(oct_str) > 1 and oct_str.startswith("0"):
                valid = False
                break
            if int(oct_str) > 255:
                valid = False
                break
        if not valid:
            continue
        try:
            addr = ipaddress.IPv4Address(raw)
        except ipaddress.AddressValueError:
            continue
        if exclude_loopback and addr.is_loopback:
            continue
        spans.append(
            DetectionSpan(
                category="IP",
                start=match.start(1),
                end=match.end(1),
                text=raw,
                priority=priority,
            )
        )
    return spans


def _detect_postal(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["POSTAL"]
    for pattern in _POSTAL_PATTERNS:
        for match in pattern.finditer(text):
            spans.append(
                DetectionSpan(
                    category="POSTAL",
                    start=match.start(),
                    end=match.end(),
                    text=match.group(0),
                    priority=priority,
                )
            )
    return spans


def _scan_unclosed_pem_end(text: str, body_start: int, max_end: int) -> int:
    """終端マーカー欠落または上限超過時のフェイルクローズ終端を線形探索する。"""
    pos = body_start
    limit = min(len(text), max_end)
    last_good = body_start
    # 開始ヘッダ行自体の改行を先にスキップ（直後のヘッダ行・空行1行を正しく判定）
    if pos < limit and text[pos] == "\r":
        pos += 1
    if pos < limit and text[pos] == "\n":
        pos += 1
    blank_seen = 0
    in_header = True
    while pos < limit:
        newline_idx = text.find("\n", pos, limit)
        if newline_idx == -1:
            line_end = limit
            next_pos = limit
        else:
            line_end = newline_idx
            next_pos = newline_idx + 1
        line = text[pos:line_end].rstrip("\r")
        stripped = line.strip()
        if not stripped:
            if blank_seen < 1:
                blank_seen += 1
                in_header = False
                pos = next_pos
                continue
            break
        if in_header and _PEM_HEADER_LINE_RE.match(stripped):
            last_good = line_end
            pos = next_pos
            continue
        if _PEM_BODY_LINE_RE.match(stripped):
            in_header = False
            last_good = line_end
            pos = next_pos
            continue
        break
    return last_good


def _detect_pem_secrets(
    text: str,
    *,
    max_pem_bytes: int = MAX_PEM_BYTES,
    max_pem_hard_cap: int = MAX_PEM_HARD_CAP,
) -> list[DetectionSpan]:
    """PEM / PGP 秘密鍵ブロックを O(N + M log M) で検出する。"""
    end_positions_by_label: dict[str, list[tuple[int, int]]] = {}
    for end_match in _PEM_END_RE.finditer(text):
        label = end_match.group(1)
        end_positions_by_label.setdefault(label, []).append((end_match.start(), end_match.end()))

    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["SECRET"]
    cursor = 0
    for begin_match in _PEM_BEGIN_RE.finditer(text):
        start = begin_match.start()
        if start < cursor:
            continue
        label = begin_match.group(1)
        candidates = end_positions_by_label.get(label)
        end_pos: int | None = None
        if candidates:
            idx = bisect.bisect_left(candidates, (begin_match.end(), 0))
            if idx < len(candidates):
                cand_start, cand_end = candidates[idx]
                if cand_end - start <= max_pem_hard_cap and cand_start >= begin_match.end():
                    end_pos = cand_end
        if end_pos is None:
            end_pos = _scan_unclosed_pem_end(text, begin_match.end(), start + max_pem_bytes)
        spans.append(
            DetectionSpan(
                category="SECRET",
                start=start,
                end=end_pos,
                text=text[start:end_pos],
                priority=priority,
            )
        )
        cursor = end_pos
    return spans


def _is_secret_key_name(raw_key: str) -> bool:
    norm = _KEY_NORM_RE.sub("_", raw_key).upper()
    if any(norm.endswith(suffix) for suffix in _NON_SECRET_KEY_SUFFIXES):
        return False
    if norm in _SECRET_KEY_EXACT_TOKENS:
        return True
    return _SECRET_KEY_CONTAINS_RE.search(norm) is not None


def _is_excluded_secret_value(value: str) -> bool:
    stripped = value.strip()
    if len(stripped) < 4:
        return True
    if stripped.lower() in _TRIVIAL_SECRET_VALUES:
        return True
    if _SINGLE_ENV_REF_RE.fullmatch(stripped):
        return True
    if PLACEHOLDER_TOKEN_RE.fullmatch(stripped):
        return True
    return False


def _scan_quoted_value(text: str, quote_pos: int) -> tuple[int, int] | None:
    """開始クォート位置から線形走査し、内側値の範囲 (start, end) を返す。

    未閉じクォートまたは上限超過時は平文漏洩防止のためフェイルクローズで改行/limit までを返す。
    """
    quote_char = text[quote_pos]
    start = quote_pos + 1
    pos = start
    text_len = len(text)
    limit = min(text_len, start + _MAX_QUOTED_VALUE_LEN)
    while pos < limit:
        ch = text[pos]
        if ch == "\\":
            if pos + 1 < text_len and text[pos + 1] not in ("\n", "\r"):
                pos = min(pos + 2, limit)
                continue
            pos += 1
            continue
        if ch == quote_char:
            return start, pos
        if ch in ("\n", "\r"):
            return (start, pos) if pos > start else None
        pos += 1
    return (start, pos) if pos > start else None


def _scan_yaml_block_scalar(
    text: str,
    line_end: int,
    key_indent: int,
    *,
    max_bytes: int = MAX_PEM_BYTES,
) -> tuple[int, int] | None:
    """YAML リテラル / 折り返しブロックスカラー（| / >）の本文範囲を抽出する。"""
    pos = line_end
    if pos < len(text) and text[pos] == "\r":
        pos += 1
    if pos < len(text) and text[pos] == "\n":
        pos += 1
    else:
        return None

    body_start = pos
    last_content_end = body_start
    limit = min(len(text), body_start + max_bytes)
    has_content = False

    while pos < limit:
        nl = text.find("\n", pos, limit)
        raw_end = limit if nl == -1 else nl
        next_pos = limit if nl == -1 else nl + 1
        line = text[pos:raw_end].rstrip("\r")
        if line.strip() == "":
            pos = next_pos
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= key_indent:
            break
        has_content = True
        last_content_end = pos + len(line)
        pos = next_pos

    if not has_content or last_content_end <= body_start:
        return None
    return body_start, last_content_end


def _detect_kv_secrets(text: str) -> list[DetectionSpan]:
    """2段階線形抽出で .env / YAML / JSON（minified 含む）の機密値を検出する。"""
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["SECRET"]
    seen_ranges: set[tuple[int, int]] = set()

    def _add(start: int, end: int) -> None:
        if end <= start:
            return
        value = text[start:end]
        if _is_excluded_secret_value(value):
            return
        key = (start, end)
        if key in seen_ranges:
            return
        seen_ranges.add(key)
        spans.append(
            DetectionSpan(
                category="SECRET",
                start=start,
                end=end,
                text=value,
                priority=priority,
            )
        )

    # 1. 行指向（.env / YAML / 整形 JSON）
    for match in _KV_LINE_RE.finditer(text):
        open_quote, raw_key, close_quote, sep = (
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        if open_quote != close_quote:
            continue
        if not _is_secret_key_name(raw_key):
            continue
        val_pos = match.end()
        if val_pos >= len(text):
            continue
        nl = text.find("\n", val_pos)
        line_end = len(text) if nl == -1 else nl
        line_rest = text[val_pos:line_end].rstrip("\r")
        if not line_rest:
            continue

        ch = text[val_pos]
        if ch in ('"', "'"):
            quoted = _scan_quoted_value(text, val_pos)
            if quoted is not None:
                _add(quoted[0], quoted[1])
            continue
        if ch in ("{", "["):
            continue
        if sep == ":" and _YAML_BLOCK_INDICATOR_RE.match(line_rest):
            indent = len(match.group(1).expandtabs(2))
            block = _scan_yaml_block_scalar(text, line_end, indent)
            if block is not None:
                _add(block[0], block[1])
            continue

        # 非クォート値：空白直後の # のみコメント扱い、JSON末尾カンマ等は除外
        if sep == ":" and open_quote == '"':
            end = val_pos
            limit = min(line_end, val_pos + _MAX_QUOTED_VALUE_LEN)
            while end < limit and text[end] not in (",", "}", "]", "\n", "\r", " ", "\t", '"', "'"):
                end += 1
            raw_val = text[val_pos:end].rstrip(" \t")
            if raw_val:
                _add(val_pos, val_pos + len(raw_val))
            continue

        comment_match = _INLINE_COMMENT_RE.search(line_rest)
        raw_val = line_rest[: comment_match.start()] if comment_match else line_rest
        raw_val = raw_val.rstrip(" \t")
        if raw_val:
            _add(val_pos, val_pos + len(raw_val))

    # 2. インライン JSON（minified JSON 対応・last_inline_end で厳密 O(N)）
    last_inline_end = 0
    for match in _KV_INLINE_JSON_RE.finditer(text):
        if match.start(1) < last_inline_end:
            continue
        raw_key = match.group(1)
        if not _is_secret_key_name(raw_key):
            continue
        val_pos = match.end()
        if val_pos >= len(text):
            continue
        ch = text[val_pos]
        if ch == '"':
            quoted = _scan_quoted_value(text, val_pos)
            if quoted is not None:
                _add(quoted[0], quoted[1])
                last_inline_end = max(last_inline_end, quoted[1])
        elif ch in ("{", "["):
            continue
        else:
            # 非クォート値は区切り・空白・引用符・改行で即時停止
            end = val_pos
            limit = min(len(text), val_pos + _MAX_QUOTED_VALUE_LEN)
            while end < limit and text[end] not in (",", "}", "]", "\n", "\r", " ", "\t", '"', "'"):
                end += 1
            raw_val = text[val_pos:end].rstrip(" \t")
            if raw_val:
                _add(val_pos, val_pos + len(raw_val))
            last_inline_end = max(last_inline_end, end)

    return spans


def _is_basic_user_pass_b64(token: str) -> bool:
    if len(token) % 4 != 0:
        return False
    try:
        decoded = base64.b64decode(token, validate=True).decode("utf-8", errors="strict")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return False
    if ":" not in decoded:
        return False
    _, password = decoded.split(":", 1)
    return bool(password)


def _detect_secret(
    text: str,
    *,
    max_pem_bytes: int = MAX_PEM_BYTES,
    max_pem_hard_cap: int = MAX_PEM_HARD_CAP,
) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["SECRET"]

    spans.extend(
        _detect_pem_secrets(
            text,
            max_pem_bytes=max_pem_bytes,
            max_pem_hard_cap=max_pem_hard_cap,
        )
    )
    for pattern in _SECRET_TOKEN_PATTERNS:
        for match in pattern.finditer(text):
            spans.append(
                DetectionSpan(
                    category="SECRET",
                    start=match.start(),
                    end=match.end(),
                    text=match.group(0),
                    priority=priority,
                )
            )
    for match in _BEARER_RE.finditer(text):
        token = match.group(1)
        if not PLACEHOLDER_TOKEN_RE.fullmatch(token):
            spans.append(
                DetectionSpan(
                    category="SECRET",
                    start=match.start(1),
                    end=match.end(1),
                    text=token,
                    priority=priority,
                )
            )
    for match in _BASIC_HEADER_RE.finditer(text):
        token = match.group(1)
        if not PLACEHOLDER_TOKEN_RE.fullmatch(token):
            spans.append(
                DetectionSpan(
                    category="SECRET",
                    start=match.start(1),
                    end=match.end(1),
                    text=token,
                    priority=priority,
                )
            )
    for match in _BASIC_STANDALONE_RE.finditer(text):
        token = match.group(1)
        if _is_basic_user_pass_b64(token):
            spans.append(
                DetectionSpan(
                    category="SECRET",
                    start=match.start(1),
                    end=match.end(1),
                    text=token,
                    priority=priority,
                )
            )

    spans.extend(_detect_kv_secrets(text))
    return spans


def _detect_url_params_in_segment(
    text: str,
    seg_start: int,
    seg_end: int,
    priority: int,
    out: list[DetectionSpan],
) -> None:
    pos = seg_start
    while pos < seg_end:
        # 区切り文字 & / ; を探索
        amp = text.find("&", pos, seg_end)
        semi = text.find(";", pos, seg_end)
        if amp == -1 and semi == -1:
            part_end = seg_end
        elif amp == -1:
            part_end = semi
        elif semi == -1:
            part_end = amp
        else:
            part_end = min(amp, semi)

        eq = text.find("=", pos, part_end)
        if eq > pos:
            name = text[pos:eq].lower()
            val_start = eq + 1
            val_end = part_end
            if name in _SECRET_QUERY_PARAMS and val_end > val_start:
                val = text[val_start:val_end]
                if not PLACEHOLDER_TOKEN_RE.fullmatch(val):
                    out.append(
                        DetectionSpan(
                            category="URL_CRED",
                            start=val_start,
                            end=val_end,
                            text=val,
                            priority=priority,
                        )
                    )
        pos = part_end + 1


def _detect_url_cred(text: str) -> list[DetectionSpan]:
    spans: list[DetectionSpan] = []
    priority = CATEGORY_PRIORITIES["URL_CRED"]

    # (a) Userinfo 資格情報（rfind("@") により @ 入りパスワード・空ユーザー対応）
    for match in _URL_AUTHORITY_RE.finditer(text):
        authority = match.group(1)
        at_idx = authority.rfind("@")
        if at_idx <= 0:
            continue
        hostport = authority[at_idx + 1 :]
        if not hostport:
            continue
        userinfo = authority[:at_idx]
        if ":" not in userinfo:
            continue
        _, password = userinfo.split(":", 1)
        if not password or PLACEHOLDER_TOKEN_RE.fullmatch(userinfo):
            continue
        start = match.start(1)
        end = start + at_idx
        spans.append(
            DetectionSpan(
                category="URL_CRED",
                start=start,
                end=end,
                text=userinfo,
                priority=priority,
            )
        )

    # (b) 秘密クエリ / フラグメントパラメータ
    for match in _URL_FULL_RE.finditer(text):
        url_start = match.start()
        url_end = match.end()
        q_pos = text.find("?", url_start, url_end)
        h_pos = text.find("#", url_start, url_end)
        if q_pos != -1:
            q_end = h_pos if (h_pos != -1 and h_pos > q_pos) else url_end
            _detect_url_params_in_segment(text, q_pos + 1, q_end, priority, spans)
        if h_pos != -1:
            _detect_url_params_in_segment(text, h_pos + 1, url_end, priority, spans)
            frag_q = text.find("?", h_pos + 1, url_end)
            if frag_q != -1:
                _detect_url_params_in_segment(text, frag_q + 1, url_end, priority, spans)

    return spans


def _detect_custom(
    text: str,
    custom_terms: Iterable[str],
    *,
    case_sensitive: bool,
) -> list[DetectionSpan]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in custom_terms:
        term = raw.strip()
        if not term:
            continue
        dedup_key = term if case_sensitive else term.lower()
        if dedup_key in seen:
            continue
        seen.add(dedup_key)
        cleaned.append(term)
    if not cleaned:
        return []
    cleaned.sort(key=len, reverse=True)
    flags = 0 if case_sensitive else re.IGNORECASE
    pattern = re.compile("|".join(re.escape(term) for term in cleaned), flags)
    priority = CATEGORY_PRIORITIES["CUSTOM"]
    return [
        DetectionSpan(
            category="CUSTOM",
            start=match.start(),
            end=match.end(),
            text=match.group(0),
            priority=priority,
        )
        for match in pattern.finditer(text)
    ]


def _normalize_domain_entry(entry: str) -> str | None:
    cleaned = entry.strip().lower()
    if cleaned.startswith("*."):
        cleaned = cleaned[2:]
    elif cleaned.startswith("@"):
        cleaned = cleaned[1:]
    if not cleaned or "@" in cleaned or "." not in cleaned:
        return None
    if cleaned.startswith(".") or cleaned.endswith(".") or ".." in cleaned:
        return None
    return cleaned


@dataclass(frozen=True, slots=True)
class CompiledAllowlist:
    """ループ外で事前構築した高速 Allowlist 照合構造。"""

    exact_set: frozenset[str]
    exact_lower_set: frozenset[str]
    allowed_domains: frozenset[str]

    @property
    def is_empty(self) -> bool:
        return not self.exact_set


def compile_allowlist(allowlist: Iterable[str]) -> CompiledAllowlist:
    """Allowlist エントリ群から完全一致・ドメイン一致セットを事前計算する。"""
    exact: set[str] = set()
    exact_lower: set[str] = set()
    domains: set[str] = set()
    for raw in allowlist:
        if not raw:
            continue
        entry = raw.strip()
        if not entry:
            continue
        exact.add(entry)
        exact_lower.add(entry.lower())
        dom = _normalize_domain_entry(entry)
        if dom is not None:
            domains.add(dom)
    return CompiledAllowlist(
        exact_set=frozenset(exact),
        exact_lower_set=frozenset(exact_lower),
        allowed_domains=frozenset(domains),
    )


def _domain_matches_compiled(domain_lower: str, allowed_domains: frozenset[str]) -> bool:
    if not allowed_domains:
        return False
    candidate = domain_lower
    while True:
        if candidate in allowed_domains:
            return True
        dot_idx = candidate.find(".")
        if dot_idx == -1:
            return False
        candidate = candidate[dot_idx + 1 :]


def is_allowlisted_compiled(span: DetectionSpan, compiled: CompiledAllowlist) -> bool:
    """事前コンパイル済み Allowlist で O(1)/O(labels) 照合する。"""
    if compiled.is_empty:
        return False
    if span.category == "EMAIL":
        if span.text in compiled.exact_set or span.text.lower() in compiled.exact_lower_set:
            return True
        if "@" in span.text:
            _, domain = span.text.rsplit("@", 1)
            return _domain_matches_compiled(domain.lower(), compiled.allowed_domains)
        return False
    # SECRET / URL_CRED / CUSTOM / その他は完全一致のみ（ドメイン一致は絶対適用しない）
    return span.text in compiled.exact_set


def is_allowlisted(span: DetectionSpan, allowlist: Iterable[str]) -> bool:
    """Allowlist 相互作用ルール表に従ってスパンを除外すべきか判定する（互換ラッパー）。"""
    return is_allowlisted_compiled(span, compile_allowlist(allowlist))


def detect_all(
    text: str,
    *,
    enabled_categories: frozenset[str],
    exclude_loopback: bool = True,
    custom_terms: Iterable[str] = (),
    custom_case_sensitive: bool = False,
    max_pem_bytes: int = MAX_PEM_BYTES,
    max_pem_hard_cap: int = MAX_PEM_HARD_CAP,
) -> list[DetectionSpan]:
    """有効な全カテゴリとカスタム NG ワードの検出候補スパンを返す。"""
    if not text:
        return []

    spans: list[DetectionSpan] = []
    if "SECRET" in enabled_categories:
        spans.extend(
            _detect_secret(
                text,
                max_pem_bytes=max_pem_bytes,
                max_pem_hard_cap=max_pem_hard_cap,
            )
        )
    if "URL_CRED" in enabled_categories:
        spans.extend(_detect_url_cred(text))
    if "CARD" in enabled_categories:
        spans.extend(_detect_card(text))
    if "MYNUMBER" in enabled_categories:
        spans.extend(_detect_mynumber(text))
    if "EMAIL" in enabled_categories:
        spans.extend(_detect_email(text))
    if "PHONE" in enabled_categories:
        spans.extend(_detect_phone(text))
    if "IP" in enabled_categories:
        spans.extend(_detect_ip(text, exclude_loopback=exclude_loopback))
    if "POSTAL" in enabled_categories:
        spans.extend(_detect_postal(text))
    spans.extend(_detect_custom(text, custom_terms, case_sensitive=custom_case_sensitive))
    return spans
