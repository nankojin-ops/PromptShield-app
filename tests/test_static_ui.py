"""静的 Web UI（app/static/*）のセキュリティ・要件適合テスト（TST-059〜065）。"""

from __future__ import annotations

import re
from pathlib import Path

STATIC_DIR = Path(__file__).resolve().parent.parent / "app" / "static"


def _read_static(name: str) -> str:
    return (STATIC_DIR / name).read_text(encoding="utf-8")


def test_tst059_no_external_urls_or_storage_apis() -> None:
    html = _read_static("index.html")
    css = _read_static("styles.css")
    js = _read_static("app.js")
    combined = "\n".join((html, css, js))

    assert "http://" not in combined
    assert "https://" not in combined
    assert "cdn." not in combined.lower()
    for forbidden in ("localStorage", "sessionStorage", "document.cookie", "indexedDB"):
        assert forbidden not in combined, f"禁止ストレージAPI検出: {forbidden}"

    for label in ("テキストをマスキング", "AI回答を復元", "ファイルをマスキング"):
        assert label in html


def test_tst060_061_062_063_064_ui_behavior_contracts() -> None:
    js = _read_static("app.js")
    assert "MAX_PREVIEW_CHARS_FALLBACK = 512" in js
    assert "MAX_UI_DETECTION_ROWS_FALLBACK = 200" in js
    assert "det.excludable" in js
    assert "deleteSessionRemote" in js
    assert "DELETE" in js
    assert "setTimeout" in js and "URL.revokeObjectURL(url)" in js
    assert "helper.value = \"\"" in js and "helper.remove()" in js
    assert "purgeAllData" in js
    assert "buildSampleText" in js
    assert "els.fileInput.value = \"\"" in js
    assert "hidden" in js and "classList" in js
    # CR-008: 多段階個別除外の保持・マージ・リセット・解除ボタン
    for token in (
        "textAppliedExcluded",
        "fileAppliedExcluded",
        "mergeExcludedItems",
        "updateAppliedExcludedBadge",
        "btnResetExcludedText",
        "btnResetExcludedFile",
        "state.textAppliedExcluded.clear()",
        "state.fileAppliedExcluded.clear()",
    ):
        assert token in js, f"CR-008 必須ロジック不足: {token}"


def test_tst065_no_inline_scripts_styles_handlers_or_dangerous_dom_sinks() -> None:
    html = _read_static("index.html")
    js = _read_static("app.js")

    # インライン <script> 禁止（src 付き外部読み込みのみ許可）
    for match in re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.DOTALL | re.IGNORECASE):
        attrs, body = match.group(1), match.group(2)
        assert "src=" in attrs
        assert body.strip() == ""

    # style 属性 / インラインイベントハンドラ禁止
    assert re.search(r'\sstyle\s*=', html, re.IGNORECASE) is None
    assert re.search(r'\son[a-z]+\s*=', html, re.IGNORECASE) is None

    # 全 textarea / text input に autocomplete="off" spellcheck="false" autocapitalize="off"
    for match in re.finditer(r"<textarea\b([^>]*)>", html, re.IGNORECASE | re.DOTALL):
        attrs = match.group(1)
        assert 'autocomplete="off"' in attrs
        assert 'spellcheck="false"' in attrs
        assert 'autocapitalize="off"' in attrs

    for match in re.finditer(r'<input\b([^>]*type="text"[^>]*)>', html, re.IGNORECASE | re.DOTALL):
        attrs = match.group(1)
        assert 'autocomplete="off"' in attrs
        assert 'spellcheck="false"' in attrs
        assert 'autocapitalize="off"' in attrs

    # 危険 DOM API / 動的実行 API 禁止
    forbidden_sinks = (
        "innerHTML",
        "outerHTML",
        "document.write",
        "insertAdjacentHTML",
        "eval(",
        "new Function",
    )
    for sink in forbidden_sinks:
        assert sink not in js, f"危険 API 検出: {sink}"
    assert ".style." not in js
