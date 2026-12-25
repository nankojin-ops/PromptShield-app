"""配布構成・起動スクリプト・改行コード・シークレット非含有回帰テスト（TST-081〜086）。"""

from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
from pathlib import Path

import run as run_module

REPO_ROOT = Path(__file__).resolve().parent.parent


def _build_secret_patterns() -> list[tuple[str, re.Pattern[str]]]:
    """policy.mjs の SECRET_PATTERNS 相当を自己誤検知回避のため動的結合で構築する。"""
    dash5 = "-" * 5
    return [
        ("AWS Access Key ID", re.compile(r"\b" + "A" + "KIA[0-9A-Z]{16}\b")),
        ("GitHub PAT", re.compile(r"\b" + "gh" + "[pousr]_[A-Za-z0-9]{30,}\b")),
        ("GitHub Fine-grained PAT", re.compile(r"\b" + "github" + "_pat_[A-Za-z0-9_]{22,}\b")),
        (
            "API Secret Key",
            re.compile(r"\b" + "s" + "k-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b"),
        ),
        ("Google API Key", re.compile(r"\b" + "AI" + "za[0-9A-Za-z_-]{35}\b")),
        ("Slack Token", re.compile(r"\b" + "xo" + "x[baprs]-[A-Za-z0-9-]{10,}\b")),
        (
            "Private Key Block",
            re.compile(dash5 + "BEGIN (?:[A-Z0-9 ]+)?PRIVATE " + "KEY" + dash5),
        ),
        (
            "URL Credentials",
            re.compile(
                r"\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp)"
                r"://[^:\s/@\"'`<>]+:(?!\*+REDACTED\*+)(?!\$)(?!<)[^@\s/\"'`<>$]{3,}@[^\s/\"'`<>]+",
                re.IGNORECASE,
            ),
        ),
        (
            "Bearer Token",
            re.compile(
                r"\b"
                + "Bear"
                + r"er\s+(?!\*+REDACTED\*+)(?!\$)(?!<)"
                r"(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|[A-Za-z0-9._~+/-]{20,}=*)\b"
            ),
        ),
    ]


def test_tst081_run_py_url_format_and_loopback_guard() -> None:
    # IPv4 getsockname()
    s4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s4.bind(("127.0.0.1", 0))
        url4 = run_module.format_url_from_sockname(s4)
        assert url4.startswith("http://127.0.0.1:")
    finally:
        s4.close()

    # IPv6 getsockname() が利用可能な環境では角括弧付き URL を検証
    try:
        s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    except OSError:
        s6 = None
    if s6 is not None:
        try:
            s6.bind(("::1", 0))
            url6 = run_module.format_url_from_sockname(s6)
            assert url6.startswith("http://[::1]:")
        except OSError:
            pass
        finally:
            s6.close()

    # 非ループバック起動拒否
    assert run_module.main(["--host", "0.0.0.0", "--no-browser"]) == 1

    # access_log=False が明示されていること
    run_src = (REPO_ROOT / "run.py").read_text(encoding="utf-8")
    assert "access_log=False" in run_src
    assert "ProxyHandler({})" in run_src


def test_tst082_start_bat_crlf_and_offline_guard() -> None:
    raw = (REPO_ROOT / "start.bat").read_bytes()
    assert b"\r\n" in raw
    assert b"\n" not in raw.replace(b"\r\n", b"")
    text = raw.decode("utf-8")
    assert '"%~dp0"' in text
    assert "py -3" in text
    assert "import fastapi, uvicorn, python_multipart" in text
    assert "(3, 10)" in text


def test_tst083_start_sh_lf_executable_and_syntax() -> None:
    sh_path = REPO_ROOT / "start.sh"
    raw = sh_path.read_bytes()
    assert b"\r" not in raw
    if sys.platform != "win32":
        assert os.access(sh_path, os.X_OK)
        res = subprocess.run(
            ["bash", "-n", str(sh_path)], capture_output=True, text=True, check=False
        )
        assert res.returncode == 0, res.stderr
    text = raw.decode("utf-8")
    assert "set -euo pipefail" in text
    assert "import fastapi, uvicorn, python_multipart" in text


def test_tst084_085_packaging_files_and_readme_lf() -> None:
    # requirements.txt は素の uvicorn（[standard] なし）かつ python-multipart>=0.0.18
    reqs = (REPO_ROOT / "requirements.txt").read_text(encoding="utf-8")
    assert "uvicorn[standard]" not in reqs
    assert "uvicorn" in reqs
    assert "fastapi" in reqs
    assert "python-multipart>=0.0.18" in reqs

    assert (REPO_ROOT / ".gitattributes").exists()
    pyproject_text = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert "python-multipart>=0.0.18" in pyproject_text
    assert (REPO_ROOT / "requirements-dev.txt").exists()

    ci_text = (REPO_ROOT / ".github" / "workflows" / "build.yml").read_text(encoding="utf-8")
    assert "ubuntu-latest" in ci_text
    assert "windows-latest" in ci_text

    readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
    required_keywords = (
        "完全ローカル",
        "免責",
        "人名",
        "全角",
        "IPv6",
        "CSV",
        ".env.local",
        "Markdown",
    )
    for keyword in required_keywords:
        assert keyword in readme

    # Python ファイルはすべて LF
    py_files = [
        REPO_ROOT / "run.py",
        *(REPO_ROOT / "app").rglob("*.py"),
        *(REPO_ROOT / "tests").rglob("*.py"),
    ]
    for path in py_files:
        assert b"\r" not in path.read_bytes(), f"CRLF 混入: {path}"


def test_tst086_no_raw_secret_literals_in_repo() -> None:
    patterns = _build_secret_patterns()
    targets: list[Path] = []
    for root_name in ("app", "tests", ".github"):
        base = REPO_ROOT / root_name
        if base.exists():
            for p in base.rglob("*"):
                if p.is_file() and "__pycache__" not in p.parts:
                    targets.append(p)
    for file_name in (
        "run.py",
        "start.sh",
        "start.bat",
        "README.md",
        "pyproject.toml",
        "requirements.txt",
        "requirements-dev.txt",
        ".gitattributes",
    ):
        p = REPO_ROOT / file_name
        if p.exists():
            targets.append(p)

    findings: list[str] = []
    for target in targets:
        text = target.read_text(encoding="utf-8", errors="ignore")
        for pat_name, regex in patterns:
            if regex.search(text):
                findings.append(f"{target.relative_to(REPO_ROOT)}: {pat_name}")
    assert findings == [], f"生シークレット連続リテラルが検出されました: {findings}"
