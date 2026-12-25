"""検出エンジン（app/detectors.py）の単体テスト（TST-007〜TST-034, TST-078）。"""

from __future__ import annotations

import time

from app.config import BUILTIN_CATEGORIES
from app.detectors import detect_all
from app.masker import mask_text
from tests.conftest import (
    make_anthropic_key,
    make_aws_key,
    make_basic_cred,
    make_bearer_token,
    make_github_pat,
    make_github_token,
    make_google_key,
    make_jwt,
    make_luhn_card,
    make_mynumber,
    make_openai_key,
    make_pem_block,
    make_slack_token,
    make_url_with_cred,
)


def _cats(text: str, enabled: frozenset[str], **kwargs: object) -> list[tuple[str, str]]:
    res = mask_text(text, enabled_categories=enabled, **kwargs)  # type: ignore[arg-type]
    return [(d.category, d.original_value) for d in res.detections]


def test_tst007_category_toggles_all_off_single_all_on() -> None:
    card = make_luhn_card("453201511283036")
    mynum = make_mynumber("12345678901")
    secret = make_openai_key("x")
    url_c = make_url_with_cred("https", "usr", "pw99", "api.example.test", "/v1")
    text = (
        f"alice@example.test 090-1234-5678 {card} {mynum} "
        f"{secret} 192.0.2.10 〒100-0001 {url_c}"
    )

    # 全OFF
    res_none = mask_text(text, enabled_categories=frozenset(), exclude_loopback=False)
    assert res_none.total_detections == 0
    assert res_none.masked_text == text

    # 各カテゴリ単独ON（8通り）
    for cat in BUILTIN_CATEGORIES:
        res_single = mask_text(text, enabled_categories=frozenset({cat}), exclude_loopback=False)
        assert res_single.total_detections >= 1, f"{cat} が検出されませんでした"
        assert set(res_single.category_counts.keys()) == {cat}

    # 全ON
    res_all = mask_text(
        text,
        enabled_categories=frozenset(BUILTIN_CATEGORIES),
        exclude_loopback=False,
    )
    assert set(res_all.category_counts.keys()) == set(BUILTIN_CATEGORIES)


def test_tst008_card_luhn_grouping_and_boundaries() -> None:
    c13 = make_luhn_card("400000000000")
    c16 = make_luhn_card("453201511283036")
    c16_hyphen = f"{c16[:4]}-{c16[4:8]}-{c16[8:12]}-{c16[12:]}"
    c16_space = f"{c16[:4]} {c16[4:8]} {c16[8:12]} {c16[12:]}"
    c16_mixed = f"{c16[:4]}-{c16[4:8]} {c16[8:12]}-{c16[12:]}"
    c19 = make_luhn_card("453201511283036612")
    bad_luhn = c16[:-1] + str((int(c16[-1]) + 1) % 10)
    too_short = "453201511283"
    too_long = "4" + c19 + "0"
    embedded = f"99{c16}99"
    all_same = "0" * 16

    enabled = frozenset({"CARD"})
    assert _cats(c13, enabled) == [("CARD", c13)]
    assert _cats(c16, enabled) == [("CARD", c16)]
    assert _cats(c16_hyphen, enabled) == [("CARD", c16_hyphen)]
    assert _cats(c16_space, enabled) == [("CARD", c16_space)]
    assert _cats(c19, enabled) == [("CARD", c19)]

    for invalid in (c16_mixed, bad_luhn, too_short, too_long, embedded, all_same):
        assert _cats(invalid, enabled) == [], f"誤検知されました: {invalid}"


def test_tst009_mynumber_check_digit_and_boundaries() -> None:
    valid = make_mynumber("12345678901")
    valid_hyphen = f"{valid[:4]}-{valid[4:8]}-{valid[8:]}"
    valid_space = f"{valid[:4]} {valid[4:8]} {valid[8:]}"
    mixed = f"{valid[:4]}-{valid[4:8]} {valid[8:]}"
    bad_cd = valid[:-1] + str((int(valid[-1]) + 1) % 10)
    short11 = valid[:11]
    long13 = valid + "1"
    embedded14 = f"1{valid}2"

    enabled = frozenset({"MYNUMBER"})
    assert _cats(valid, enabled) == [("MYNUMBER", valid)]
    assert _cats(valid_hyphen, enabled) == [("MYNUMBER", valid_hyphen)]
    assert _cats(valid_space, enabled) == [("MYNUMBER", valid_space)]

    for invalid in (mixed, bad_cd, short11, long13, embedded14):
        assert _cats(invalid, enabled) == [], f"誤検知されました: {invalid}"


def test_tst010_ip_validation_and_loopback_exclusion() -> None:
    text = (
        "10.0.0.1 192.168.1.10 203.0.113.255. "
        "127.0.0.1 127.255.255.254 "
        "256.0.0.1 01.02.03.04 1.2.3 1.2.3.4.5 v1.2.3.4"
    )
    enabled = frozenset({"IP"})
    res_excl = mask_text(text, enabled_categories=enabled, exclude_loopback=True)
    found_excl = {d.original_value for d in res_excl.detections}
    assert found_excl == {"10.0.0.1", "192.168.1.10", "203.0.113.255"}
    assert "203.0.113.255." not in found_excl
    assert "[IP_3]." in res_excl.masked_text

    res_incl = mask_text(text, enabled_categories=enabled, exclude_loopback=False)
    found_incl = {d.original_value for d in res_incl.detections}
    assert found_incl == {
        "10.0.0.1",
        "192.168.1.10",
        "203.0.113.255",
        "127.0.0.1",
        "127.255.255.254",
    }


def test_tst011_phone_variants_and_non_phones() -> None:
    enabled = frozenset({"PHONE"})
    valid_samples = [
        "090-1234-5678",
        "090 1234 5678",
        "09012345678",
        "03-1234-5678",
        "(03) 1234-5678",
        "(03)1234-5678",
        "03(1234)5678",
        "0120-123-456",
        "0800-123-4567",
        "0570-123-456",
        "+81 (0)90-1234-5678",
        "+81-90-1234-5678",
        "+819012345678",
    ]
    for sample in valid_samples:
        found = _cats(f"連絡先: {sample} です", enabled)
        assert found == [("PHONE", sample)], f"未検出: {sample} -> {found}"

    invalid_samples = ["2026-12-25", "123-45", "ORD-20261225-001", "03--1234-5678"]
    for sample in invalid_samples:
        assert _cats(sample, enabled) == [], f"誤検知: {sample}"


def test_tst012_postal_codes() -> None:
    enabled = frozenset({"POSTAL"})
    for sample in ("〒100-0001", "〒　100-0001", "100-0001", "〒1000001"):
        assert _cats(f"住所 {sample} 東京都", enabled) == [("POSTAL", sample)]
    for invalid in ("12-3456", "123-456", "1234-5678"):
        assert _cats(invalid, enabled) == []


def test_tst013_email_validation() -> None:
    enabled = frozenset({"EMAIL"})
    for valid in ("alice@example.test", "alice+tag@sub.example.test"):
        assert _cats(f"mail: {valid}!", enabled) == [("EMAIL", valid)]
    invalid_emails = (
        "@example.test",
        "user@",
        "user@localhost",
        "a..b@example.test",
        ".a@example.test",
    )
    for invalid in invalid_emails:
        assert _cats(invalid, enabled) == [], f"誤検知: {invalid}"


def test_tst015_016_017_018_secret_tokens_aws_jwt_bearer_basic() -> None:
    enabled = frozenset({"SECRET"})
    samples = [
        make_openai_key("a"),
        make_anthropic_key("b"),
        make_github_token("ghp"),
        make_github_pat(),
        make_google_key(),
        make_slack_token("b"),
        make_jwt(),
    ]
    for s in samples:
        res = mask_text(f'key="{s}", next', enabled_categories=enabled)
        assert res.total_detections == 1, f"未検出: {s}"
        assert s not in res.masked_text

    # AWS 4種受理 & 非対象拒否
    for pfx in ("AKIA", "ASIA", "AROA", "AIDA"):
        key = make_aws_key(pfx)
        assert _cats(key, enabled) == [("SECRET", key)]
    for bad_pfx in ("AIOA", "XXXX"):
        assert _cats(make_aws_key(bad_pfx), enabled) == []

    # JWT 境界・2セグメント欠損
    jwt = make_jwt()
    assert _cats(f"prefix_{jwt}", enabled) == []
    assert _cats(".".join(jwt.split(".")[:2]), enabled) == []

    # Bearer & Basic
    bearer = make_bearer_token("X")
    token_part = bearer.split(" ", 1)[1]
    assert _cats(f"Authorization: {bearer}", enabled) == [("SECRET", token_part)]
    assert _cats(bearer, enabled) == [("SECRET", token_part)]
    assert _cats("Authorization: Bear" + "er ", enabled) == []

    b64 = make_basic_cred("admin", "s3cr3tpass")
    assert _cats(f"Authorization: Basic {b64}", enabled) == [("SECRET", b64)]
    assert _cats(f"Basic {b64}", enabled) == [("SECRET", b64)]
    assert _cats("Basic plan", enabled) == []


def test_tst019_020_pem_and_pgp_closed_and_fail_closed() -> None:
    enabled = frozenset({"SECRET"})
    rsa_pem = make_pem_block("RSA PRIVATE KEY")
    pgp_pem = make_pem_block(
        "PGP PRIVATE KEY BLOCK",
        ["Version: Demo", "", "mQENBFtestbody123", "=abcd"],
    )
    pub_pem = make_pem_block("PUBLIC KEY", ["MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"])

    res = mask_text(f"{rsa_pem}\n\n{pgp_pem}\n\n{pub_pem}", enabled_categories=enabled)
    assert res.total_detections == 2
    assert "MIIEowIBAAKCAQEAtestline1" not in res.masked_text
    assert "mQENBFtestbody123" not in res.masked_text
    assert "PUBLIC KEY" in res.masked_text

    # 終端マーカーなし: フェイルクローズで本文を丸ごと保護
    unclosed = make_pem_block(
        "EC PRIVATE KEY",
        [
            "Proc-Type: 4,ENCRYPTED",
            "",
            "MHcCAQEEIsecretbodyline123",
            "moresecretbase64line456",
            "",
            "通常の後続テキスト",
        ],
        closed=False,
    )
    res_unclosed = mask_text(unclosed, enabled_categories=enabled)
    assert res_unclosed.total_detections == 1
    assert "MHcCAQEEIsecretbodyline123" not in res_unclosed.masked_text
    assert "moresecretbase64line456" not in res_unclosed.masked_text
    assert "通常の後続テキスト" in res_unclosed.masked_text


def test_tst021_022_023_env_yaml_json_two_stage() -> None:
    enabled = frozenset({"SECRET"})
    # .env（UTF-8 BOM付き）
    env_text = (
        "\ufeffAPI_KEY=alpha_secret_123456=\n"
        'PASSWORD="abc\\"def_secret"\n'
        "TOKEN=secret_val_999 # inline comment\n"
        "HASH_PASS=abc#notcomment\n"
        "EMPTY=\n"
        "REF=${OTHER_VAR}\n"
        "MIXED_TOKEN=${A}:${B}\n"
        "API_KEY_ENABLED=true\n"
    )
    res_env = mask_text(env_text, enabled_categories=enabled)
    assert "alpha_secret_123456=" not in res_env.masked_text
    assert 'abc\\"def_secret' not in res_env.masked_text
    assert "secret_val_999" not in res_env.masked_text
    assert "# inline comment" in res_env.masked_text
    assert "abc#notcomment" not in res_env.masked_text
    assert "${OTHER_VAR}" in res_env.masked_text
    assert "${A}:${B}" not in res_env.masked_text
    assert "API_KEY_ENABLED=true" in res_env.masked_text

    # YAML ブロックスカラー
    yaml_text = (
        "app:\n"
        "  client_secret: |\n"
        "    line_one_secret_value\n"
        "    line_two_secret_value\n"
        "  db_password: >\n"
        "    folded_secret_part1\n"
        "    folded_secret_part2\n"
        "  api_key: ${RUNTIME_KEY}\n"
        "  service_name: promptshield\n"
    )
    res_yaml = mask_text(yaml_text, enabled_categories=enabled)
    for leaked in (
        "line_one_secret_value",
        "line_two_secret_value",
        "folded_secret_part1",
        "folded_secret_part2",
    ):
        assert leaked not in res_yaml.masked_text
    assert "${RUNTIME_KEY}" in res_yaml.masked_text
    assert "service_name: promptshield" in res_yaml.masked_text

    # minified JSON
    minified = '{"nested":{"api_key":"mini\\"sec12345","ref":"${SECRET_REF}","name":"ok"}}'
    res_json = mask_text(minified, enabled_categories=enabled)
    assert 'mini\\"sec12345' not in res_json.masked_text
    assert "${SECRET_REF}" in res_json.masked_text
    assert '"name":"ok"' in res_json.masked_text

    # 整形 JSON のマスク→復元往復一致と JSON 妥当性
    import json

    from app.masker import unmask_text

    pretty = json.dumps(
        {"service": {"api_key": 'val"with_quote_123', "ref": "${RUNTIME_REF}", "ok": True}},
        indent=2,
    )
    res_pretty = mask_text(pretty, enabled_categories=enabled)
    assert json.loads(res_pretty.masked_text)["service"]["ref"] == "${RUNTIME_REF}"
    assert "with_quote_123" not in res_pretty.masked_text
    unm_pretty = unmask_text(res_pretty.masked_text, res_pretty.mapping)
    assert unm_pretty.restored_text == pretty
    assert json.loads(unm_pretty.restored_text)["service"]["api_key"] == 'val"with_quote_123'


def test_tst024_025_026_027_028_url_cred_userinfo_and_params() -> None:
    enabled = frozenset({"URL_CRED"})
    u1 = make_url_with_cred("https", "user", "pass123", "example.test", "/path")
    u2 = make_url_with_cred("postgresql", "admin", "p@ss", "db.internal:5432", "/app")
    u3 = make_url_with_cred("https", "", "onlypass", "example.test", "/path")
    assert _cats(u1, enabled) == [("URL_CRED", "user:pass123")]
    assert _cats(u2, enabled) == [("URL_CRED", "admin:p@ss")]
    assert _cats(u3, enabled) == [("URL_CRED", ":onlypass")]
    assert _cats("https://example.test/normal", enabled) == []

    # @ 入りパス/クエリは誤検知しない
    assert _cats("https://example.test/@author/article", enabled) == []
    assert _cats("https://example.test/profile?handle=@user", enabled) == []

    # クエリ / フラグメント / 空値
    q_url = "https://example.test/cb?token=secretTok&page=1&lang=ja#access_token=fragTok&expires_in=3600"
    res_q = mask_text(q_url, enabled_categories=enabled)
    assert "secretTok" not in res_q.masked_text
    assert "fragTok" not in res_q.masked_text
    assert "page=1&lang=ja" in res_q.masked_text
    assert "expires_in=3600" in res_q.masked_text

    empty_q = "https://example.test/cb?token=&page=2"
    assert _cats(empty_q, enabled) == []

    # 長大 URL 境界性能
    for host_len in (2000, 2040, 2060, 4050):
        long_url = "https://" + ("a" * host_len) + ".test"
        t0 = time.monotonic()
        detect_all(long_url, enabled_categories=enabled)
        assert time.monotonic() - t0 < 1.0


def test_tst029_030_031_032_033_034_custom_and_allowlist() -> None:
    # カスタム大文字小文字区別/無視
    t = "ProjectApollo と projectapollo と 機密案件名 と a.b+c(1)[x]*?^$"
    res_cs = mask_text(
        t,
        enabled_categories=frozenset(),
        custom_terms=["ProjectApollo"],
        custom_case_sensitive=True,
    )
    assert res_cs.total_detections == 1
    assert "projectapollo" in res_cs.masked_text

    res_ci = mask_text(
        t,
        enabled_categories=frozenset(),
        custom_terms=["ProjectApollo", "   ", "ProjectApollo", "機密案件名", "a.b+c(1)[x]*?^$"],
        custom_case_sensitive=False,
    )
    assert res_ci.total_detections == 4

    # Allowlist 完全一致・ドメイン一致（なりすまし拒否）・SECRET/URL_CRED 保護
    mail_text = (
        "public@example.test private@example.test "
        "a@sub.example.test a@badexample.test a@example.test.evil.invalid"
    )
    res_exact = mask_text(
        mail_text,
        enabled_categories=frozenset({"EMAIL"}),
        allowlist=["public@example.test"],
    )
    assert "public@example.test" in res_exact.masked_text
    assert "private@example.test" not in res_exact.masked_text

    res_dom = mask_text(
        mail_text,
        enabled_categories=frozenset({"EMAIL"}),
        allowlist=["example.test"],
    )
    assert "public@example.test" in res_dom.masked_text
    assert "a@sub.example.test" in res_dom.masked_text
    assert "a@badexample.test" not in res_dom.masked_text
    assert "a@example.test.evil.invalid" not in res_dom.masked_text

    u_cred = make_url_with_cred("https", "user", "pw99", "example.test", "/api")
    res_sec = mask_text(
        f"url={u_cred}\nAPI_KEY=example.test_secret_999",
        enabled_categories=frozenset(BUILTIN_CATEGORIES),
        allowlist=["example.test"],
    )
    assert "user:pw99" not in res_sec.masked_text
    assert "example.test_secret_999" not in res_sec.masked_text


def test_tst078_redos_resilience() -> None:
    enabled = frozenset(BUILTIN_CATEGORIES)
    dashes = "-" * 5
    many_unclosed = "\n".join(f"{dashes}BEGIN LABEL{i} PRIVATE KEY{dashes}" for i in range(1500))
    long_jwt_like = "eyJ" + ("a" * 8000) + "." + ("b" * 8000) + "." + ("c" * 8000) + "!"
    long_env = "\n".join(f"SECRET_{i}=" + ("x" * 20) for i in range(1000))

    for payload in (many_unclosed, long_jwt_like, long_env):
        t0 = time.monotonic()
        mask_text(payload, enabled_categories=enabled)
        assert time.monotonic() - t0 < 2.0


def test_sec001_inline_json_unquoted_linear_time() -> None:
    payload = '"api_key":x ' * 80_000
    t0 = time.monotonic()
    res = mask_text(payload, enabled_categories=frozenset({"SECRET"}))
    assert time.monotonic() - t0 < 2.0
    assert res.total_detections == 0


def test_cr002_env_default_expansion_masked_only_simple_ref_kept() -> None:
    env_text = (
        "API_KEY=${API_KEY:-secret1234}\n"
        "DB_PASS=${DB_PASS:=MyRealP4ss}\n"
        "TOKEN=${OTHER_VAR}\n"
    )
    res = mask_text(env_text, enabled_categories=frozenset({"SECRET"}))
    assert "secret1234" not in res.masked_text
    assert "MyRealP4ss" not in res.masked_text
    assert "${OTHER_VAR}" in res.masked_text


def test_cr003_url_fragment_nested_query_secret_masked() -> None:
    url = "https://example.test/?page=1#/callback?access_token=spa_secret_99&state=ok"
    res = mask_text(url, enabled_categories=frozenset({"URL_CRED"}))
    assert "spa_secret_99" not in res.masked_text
    assert "page=1" in res.masked_text
    assert "state=ok" in res.masked_text


def test_cr004_unclosed_pem_long_single_line_body_fail_closed() -> None:
    body_1600 = "A1b2" * 400
    pem = make_pem_block("EC PRIVATE KEY", [body_1600], closed=False)
    res = mask_text(pem, enabled_categories=frozenset({"SECRET"}))
    assert res.total_detections == 1
    assert body_1600 not in res.masked_text
    assert "A1b2" not in res.masked_text


def test_cr005_quoted_value_over_16k_and_unclosed_fail_closed() -> None:
    long_val = "s" * 20_000
    env_long = f'API_KEY="{long_val}"\n'
    res_long = mask_text(env_long, enabled_categories=frozenset({"SECRET"}))
    assert long_val not in res_long.masked_text
    assert res_long.total_detections == 1

    env_unclosed = 'API_KEY="unclosed_secret_value_999\nNEXT=ok\n'
    res_unclosed = mask_text(env_unclosed, enabled_categories=frozenset({"SECRET"}))
    assert "unclosed_secret_value_999" not in res_unclosed.masked_text
    assert "NEXT=ok" in res_unclosed.masked_text


def test_sec003_compiled_allowlist_performance() -> None:
    allowlist_miss = [f"allowed{i}.example.test" for i in range(100)]
    payload = "a@b.co " * 100_000
    t0 = time.monotonic()
    res_hit = mask_text(
        payload,
        enabled_categories=frozenset({"EMAIL"}),
        allowlist=[*allowlist_miss, "b.co"],
    )
    assert time.monotonic() - t0 < 5.0
    assert res_hit.total_detections == 0

    from app.detectors import compile_allowlist, detect_all, is_allowlisted_compiled

    compiled = compile_allowlist(allowlist_miss)
    t1 = time.monotonic()
    spans = detect_all(payload, enabled_categories=frozenset({"EMAIL"}))
    matched = [s for s in spans if is_allowlisted_compiled(s, compiled)]
    assert time.monotonic() - t1 < 5.0
    assert len(spans) == 100_000
    assert matched == []
