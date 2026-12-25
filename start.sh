#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

VENV_PY=".venv/bin/python"

check_python_version() {
  "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'
}

if [[ -x "$VENV_PY" ]]; then
  if ! check_python_version "$VENV_PY"; then
    echo "エラー: .venv の Python バージョンが 3.10 未満です。" >&2
    exit 1
  fi
  if "$VENV_PY" -c 'import fastapi, uvicorn, python_multipart' >/dev/null 2>&1; then
    exec "$VENV_PY" run.py "$@"
  fi
fi

PYTHON_BIN=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 && check_python_version "$candidate"; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [[ -z "$PYTHON_BIN" ]]; then
  echo "エラー: Python 3.10 以上が見つかりません。インストールしてから再実行してください。" >&2
  exit 1
fi

if [[ ! -x "$VENV_PY" ]]; then
  echo "仮想環境 .venv を作成しています..."
  "$PYTHON_BIN" -m venv .venv
fi

if ! "$VENV_PY" -c 'import fastapi, uvicorn, python_multipart' >/dev/null 2>&1; then
  echo "依存パッケージをインストールしています..."
  "$VENV_PY" -m pip install --upgrade pip
  "$VENV_PY" -m pip install -r requirements.txt
fi

exec "$VENV_PY" run.py "$@"
