@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "VENV_PY=%~dp0.venv\Scripts\python.exe"
if exist "%VENV_PY%" (
    "%VENV_PY%" -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
    if errorlevel 1 (
        echo エラー: .venv の Python バージョンが 3.10 未満です。
        pause
        exit /b 1
    )
    "%VENV_PY%" -c "import fastapi, uvicorn, python_multipart" >nul 2>&1
    if not errorlevel 1 (
        "%VENV_PY%" run.py %*
        exit /b %ERRORLEVEL%
    )
)

set "PYTHON_CMD="
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if not errorlevel 1 set "PYTHON_CMD=py -3"
if not defined PYTHON_CMD (
    python -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
    if not errorlevel 1 set "PYTHON_CMD=python"
)
if not defined PYTHON_CMD (
    echo エラー: Python 3.10 以上が見つかりません。インストールしてから再実行してください。
    pause
    exit /b 1
)

if not exist "%VENV_PY%" (
    echo 仮想環境 .venv を作成しています...
    %PYTHON_CMD% -m venv .venv
    if errorlevel 1 exit /b 1
)

"%VENV_PY%" -c "import fastapi, uvicorn, python_multipart" >nul 2>&1
if errorlevel 1 (
    echo 依存パッケージをインストールしています...
    "%VENV_PY%" -m pip install --upgrade pip
    if errorlevel 1 exit /b 1
    "%VENV_PY%" -m pip install -r requirements.txt
    if errorlevel 1 exit /b 1
)

"%VENV_PY%" run.py %*
exit /b %ERRORLEVEL%
