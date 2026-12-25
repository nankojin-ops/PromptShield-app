"""PromptShield テスト共通フィクスチャ・動的テストデータ生成ヘルパー。"""

from __future__ import annotations

import base64
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from app.config import AppConfig
from app.main import create_app


def make_luhn_card(prefix15_or_more: str) -> str:
    """指定された先頭桁列から Luhn 検証合格のカード番号文字列を生成する。"""
    digits = [int(ch) for ch in prefix15_or_more]
    # 末尾にチェックディジット 0 を仮置きした状態で偶数インデックス(右から2,4,...)を倍にする
    total = 0
    for idx, d in enumerate(reversed(digits)):
        if idx % 2 == 0:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    check = (10 - (total % 10)) % 10
    return f"{prefix15_or_more}{check}"


def make_mynumber(first11: str) -> str:
    """総務省チェックディジット算出式で正当な 12 桁番号を生成する。"""
    weights = (6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2)
    total = sum(int(ch) * w for ch, w in zip(first11, weights, strict=True))
    rem = total % 11
    cd = 0 if rem <= 1 else 11 - rem
    return f"{first11}{cd}"


def make_openai_key(seed: str = "a") -> str:
    return "s" + "k" + "-proj-" + (seed * 24)


def make_anthropic_key(seed: str = "b") -> str:
    return "s" + "k" + "-ant-" + (seed * 24)


def make_aws_key(prefix: str = "AKIA", tail: str = "IOSFODNN7EXAMPLE") -> str:
    return prefix[:1] + prefix[1:] + tail


def make_github_token(prefix: str = "ghp") -> str:
    return prefix + "_" + ("Z" * 36)


def make_github_pat() -> str:
    return "github" + "_pat_" + ("1aB2" * 8)


def make_google_key() -> str:
    return "AI" + "za" + ("SyD12" * 7)


def make_slack_token(kind: str = "b") -> str:
    return "xo" + f"x{kind}-" + "1234567890-abcdef1234"


def make_jwt() -> str:
    header = "eyJhbGciOiJIUzI1NiJ9"
    payload = "eyJzdWIiOiJ1c2VyXzEyMyJ9"
    sig = "sig_demo_12345678"
    return f"{header}.{payload}.{sig}"


def make_bearer_token(seed: str = "T") -> str:
    return "Bear" + "er " + (seed * 28)


def make_basic_cred(user: str, password: str) -> str:
    return base64.b64encode(f"{user}:{password}".encode()).decode("ascii")


def make_pem_block(
    label: str = "RSA PRIVATE KEY",
    body_lines: list[str] | None = None,
    *,
    closed: bool = True,
) -> str:
    dashes = "-" * 5
    lines = [f"{dashes}BEGIN {label}{dashes}"]
    default_body = ["MIIEowIBAAKCAQEAtestline1", "aBcDeFgHiJkLmNoPqRsTuVwX"]
    lines.extend(body_lines if body_lines is not None else default_body)
    if closed:
        lines.append(f"{dashes}END {label}{dashes}")
    return "\n".join(lines)


def make_url_with_cred(scheme: str, user: str, password: str, host: str, path: str = "/app") -> str:
    return f"{scheme}://" + f"{user}:{password}" + f"@{host}{path}"


@pytest.fixture()
def client() -> Iterator[TestClient]:
    """デフォルト設定の FastAPI TestClient（ループバック Host 付き）。"""
    app = create_app(config=AppConfig())
    with TestClient(app, base_url="http://127.0.0.1:8000") as test_client:
        yield test_client
