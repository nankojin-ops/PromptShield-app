"""マスキング・衝突解決・衝突回避採番・シングルパス復元テスト（TST-001〜006, 014, 045）。"""

from __future__ import annotations

from app.config import BUILTIN_CATEGORIES
from app.masker import mask_text, unmask_text
from app.models import ExcludedItem
from tests.conftest import (
    make_luhn_card,
    make_mynumber,
    make_openai_key,
    make_url_with_cred,
)


def test_tst001_consistent_placeholders_all_categories() -> None:
    card = make_luhn_card("453201511283036")
    mynum = make_mynumber("12345678901")
    secret = make_openai_key("k")
    url_c = make_url_with_cred("https", "adm", "pw12", "svc.example.test", "/api")
    text = (
        f"a@example.test b@example.test a@example.test "
        f"090-1234-5678 {card} {mynum} 192.0.2.5 〒100-0001 {url_c} {secret} ProjectApollo"
    )
    res = mask_text(
        text,
        mode="placeholder",
        enabled_categories=frozenset(BUILTIN_CATEGORIES),
        exclude_loopback=False,
        custom_terms=["ProjectApollo"],
    )
    assert res.masked_text.count("[EMAIL_1]") == 2
    assert "[EMAIL_2]" in res.masked_text
    for expected in (
        "[PHONE_1]",
        "[CARD_1]",
        "[MYNUMBER_1]",
        "[IP_1]",
        "[POSTAL_1]",
        "[URL_CRED_1]",
        "[SECRET_1]",
        "[CUSTOM_1]",
    ):
        assert expected in res.masked_text
    for raw in (
        "a@example.test",
        "b@example.test",
        card,
        mynum,
        secret,
        "adm:pw12",
        "ProjectApollo",
    ):
        assert raw not in res.masked_text


def test_tst002_redacted_mode_and_aggregation() -> None:
    secret = make_openai_key("r")
    text = f"a@example.test 090-1234-5678 {secret} a@example.test {secret}"
    res = mask_text(
        text,
        mode="redacted",
        enabled_categories=frozenset(BUILTIN_CATEGORIES),
    )
    assert res.mapping == {}
    assert "[REDACTED]" in res.masked_text
    assert "a@example.test" not in res.masked_text
    counts = {(d.category, d.original_value): d.count for d in res.detections}
    assert counts[("EMAIL", "a@example.test")] == 2
    assert counts[("SECRET", secret)] == 2
    assert all(d.placeholder == "[REDACTED]" for d in res.detections)


def test_tst003_collision_avoidance_with_existing_placeholder_token() -> None:
    text = "既存トークン [EMAIL_1] と実メール alice@example.test"
    res = mask_text(text, enabled_categories=frozenset({"EMAIL"}))
    assert "[EMAIL_1]" in res.masked_text
    assert "[EMAIL_2]" in res.masked_text
    assert "alice@example.test" not in res.masked_text
    assert res.mapping == {"[EMAIL_2]": "alice@example.test"}

    restored = unmask_text(res.masked_text, res.mapping)
    assert restored.restored_text == text
    assert restored.unmatched_placeholders == ["[EMAIL_1]"]


def test_tst005_006_empty_benign_and_invalid_placeholder_tokens() -> None:
    for text in ("", " \t\r\n ", "こんにちは世界 🚀 12345"):
        res = mask_text(text, enabled_categories=frozenset(BUILTIN_CATEGORIES))
        assert res.total_detections == 0
        assert res.masked_text == text

    weird = "[EMAIL_01] [EMAIL_1 [UNKNOWN_1] [EMAIL_1]\n"
    res_w = mask_text(weird, enabled_categories=frozenset({"EMAIL"}))
    assert res_w.total_detections == 0
    unm = unmask_text(weird, {"[EMAIL_1]": "a@example.test"})
    assert "[EMAIL_01]" in unm.restored_text
    assert "[EMAIL_1 " in unm.restored_text
    assert "[UNKNOWN_1]" in unm.restored_text
    assert "a@example.test\n" in unm.restored_text


def test_tst014_overlap_priority_and_remask_reevaluation() -> None:
    url_c = make_url_with_cred("postgresql", "admin", "pw99", "db.example.test", "/app")
    env_line = f"DATABASE_URL={url_c}"
    res = mask_text(env_line, enabled_categories=frozenset(BUILTIN_CATEGORIES))
    # SECRET と URL_CRED が同率100のため、最長一致で DATABASE_URL 値全体（SECRET）が勝つ
    assert res.total_detections == 1
    assert res.detections[0].category == "SECRET"
    assert res.detections[0].original_value == url_c

    # 上位 SECRET を除外すると下位 URL_CRED が再評価・採用される
    res_excl = mask_text(
        env_line,
        enabled_categories=frozenset(BUILTIN_CATEGORIES),
        excluded_items=[ExcludedItem(category="SECRET", value=url_c)],
    )
    assert res_excl.total_detections == 1
    assert res_excl.detections[0].category == "URL_CRED"
    assert res_excl.detections[0].original_value == "admin:pw99"

    # 優先度違い重複（CUSTOM 90 > EMAIL 60）と同一優先度・同一長・左端優先
    from app.masker import resolve_overlaps
    from app.models import DetectionSpan

    res_prio = mask_text(
        "contact alice@example.test",
        enabled_categories=frozenset({"EMAIL"}),
        custom_terms=["alice@example.test"],
    )
    assert res_prio.total_detections == 1
    assert res_prio.detections[0].category == "CUSTOM"

    sp_left = DetectionSpan(category="EMAIL", start=0, end=5, text="abcde", priority=60)
    sp_right = DetectionSpan(category="EMAIL", start=2, end=7, text="cdefg", priority=60)
    assert resolve_overlaps([sp_right, sp_left]) == [sp_left]


def test_tst045_single_pass_unmask_no_chained_replacement() -> None:
    secret = make_openai_key("z")
    # カスタム値に [SECRET_1] を含める（別値のプレースホルダと衝突し得る）
    text = f"literal=[SECRET_1] key={secret}"
    res = mask_text(
        text,
        enabled_categories=frozenset({"SECRET"}),
        custom_terms=["[SECRET_1]"],
    )
    # 先頭側の予約により secret には [SECRET_2] が採番される
    assert res.mapping.get("[CUSTOM_1]") == "[SECRET_1]"
    assert res.mapping.get("[SECRET_2]") == secret

    # 仮に mapping の値が互いのプレースホルダ文字列を含んでいても 1 パスなので連鎖置換されない
    direct_map = {
        "[SECRET_1]": "[EMAIL_1]",
        "[EMAIL_1]": "REAL_EMAIL@example.test",
    }
    unm = unmask_text("A=[SECRET_1] B=[EMAIL_1]", direct_map)
    assert unm.restored_text == "A=[EMAIL_1] B=REAL_EMAIL@example.test"
    assert unm.restored_count == 2
