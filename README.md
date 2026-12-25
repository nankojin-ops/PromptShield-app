# PromptShield

ChatGPT / Claude / Gemini などの生成AIへ業務テキスト・ログ・CSV・設定ファイルを入力する前に、個人情報や機密情報を**完全ローカル（外部送信ゼロ）**で自動検出・マスキングし、必要に応じてAIの回答に含まれるプレースホルダを元の値へ安全に復元できるポータブルWebアプリケーションです。

## 特徴と完全ローカル保証

- **外部送信ゼロ**: 外部API・外部LLM・外部CDN・外部テレメトリとの通信は一切行いません。
- **ディスク非永続**: 入力テキスト・アップロードファイル・検出値・復元対応表はすべてメモリ上（TTL・上限付き）でのみ処理され、データベースや一時ファイルへ保存しません。
- **軽量・ビルド不要**: Python 3.10〜3.12 + FastAPI + Uvicorn + Vanilla HTML/CSS/JS で動作し、Node.js やフロントエンドビルドは不要です。
- **ループバック限定待受**: `127.0.0.1` / `localhost` / `::1` のみにバインドし、`SecurityMiddleware` により Host / Origin / Referer / Sec-Fetch-Site / 非正規パス / WebSocket 拒否および厳格 CSP を適用します。

## 動作要件

- Python **3.10〜3.12**（Windows / macOS / Linux）
- モダンブラウザ（Chrome / Edge / Firefox / Safari）

## セットアップと起動

### Windows

`start.bat` をダブルクリック（またはコマンドプロンプトで実行）します。既存の `.venv` に依存パッケージが導入済みであれば、オフラインでそのまま起動します。

### macOS / Linux

```bash
chmod +x start.sh
./start.sh
```

### 手動起動（開発・オプション指定）

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python run.py --host 127.0.0.1 --port 8000
```

主な起動オプション：
- `--host`: 待受ホスト（`127.0.0.1` / `localhost` / `::1` のみ許可）
- `--port`: 待受ポート（`1〜65535`。未指定時に使用中なら `8001〜8010` を自動探索）
- `--no-browser`: 起動後のブラウザ自動オープンを無効化

## 主な機能

1. **テキストをマスキング**
   - プレースホルダ置換モード（`[EMAIL_1]` 等・復元可能）と固定伏せ字モード（`[REDACTED]`・復元不可）
   - プリセット切替：「標準」「厳格」「開発者ログ向け」
   - ビルトイン8カテゴリ ON/OFF 切替：
     - `EMAIL`: メールアドレス
     - `PHONE`: 電話番号（国内固定・携帯・フリー・ナビ・国際表記）
     - `CARD`: カード番号（Luhn検証・標準桁グループ・全桁同一除外）
     - `MYNUMBER`: マイナンバー（総務省チェックディジット検証・12桁）
     - `SECRET`: 認証情報・秘密鍵（APIキー、トークン、JWT、`Bearer <TOKEN>`、`Authorization: Basic <CREDENTIAL>`、PEM/PGP秘密鍵ブロック、`.env` / YAML / JSON 値）
     - `IP`: IPv4アドレス（0〜255厳密検証、ループバック除外切替）
     - `POSTAL`: 日本の郵便番号（`〒` 付き / `NNN-NNNN`）
     - `URL_CRED`: URL資格情報（`scheme://<USER>:<PASSWORD>@host`）および秘密クエリ/フラグメントパラメータ
   - カスタムNGワード（大文字小文字区別/無視切替、`[CUSTOM_n]`）および許可リスト（Allowlist：完全一致・ドメイン一致）
   - 検出一覧（デフォルト伏せ表示＋目トグル確認、個別除外して再マスク）
   - 安全なダミーサンプルデータ投入ボタン、コピー、ダウンロード
2. **AI回答を復元**
   - インメモリ一時セッション（UUID v4、既定 TTL 30分、最大50件、合計上限 100 MiB）を用いたシングルパス復元
   - 連鎖置換・二重置換ゼロ、復元件数・未一致プレースホルダ一覧（上限100件表示＋省略件数表示）
   - 個別セッション破棄およびグローバル「全データ即時消去」
3. **ファイルをマスキング**
   - 対応拡張子：`.txt`, `.csv`, `.tsv`, `.log`, `.md`, `.json`, `.env`, `.yaml`, `.yml`（上限 10 MiB）
   - 文字コード自動判定：UTF-8 / UTF-8 BOM / cp932（Shift_JIS）
   - バイナリ（NULバイト含有）・非対応拡張子・過大サイズを拒否
   - 安全な `Content-Disposition`（`*_masked.<ext>`）でダウンロード

## API 概要

| Method / Path | 概要 |
|---|---|
| `GET /api/health` | 稼働状態・アクティブセッション数・保持バイト数 |
| `GET /api/config` | カテゴリ・プリセット・許可拡張子・各種上限・既定値 |
| `POST /api/mask` | テキストマスキング（上限 1 MiB / JSON 4 MiB） |
| `POST /api/mask/file` | ファイルマスキング（上限 10 MiB / `response_mode=file\|json`） |
| `POST /api/unmask` | シングルパス復元（出力膨張上限 10 MiB） |
| `GET /api/sessions/{session_id}` | セッションメタ情報取得（原文は返却しません） |
| `DELETE /api/sessions/{session_id}` | セッション即時破棄 |

※セキュリティ設定の環境変数（例：`PROMPTSHIELD_HOST`, `PROMPTSHIELD_PORT`, `PROMPTSHIELD_NO_BROWSER`, `PROMPTSHIELD_SESSION_TTL_SECONDS`, `PROMPTSHIELD_MAX_SESSIONS` 等）で動作を調整できます。

## 設定例（プレースホルダ表記）

`.env` ファイルなどで秘匿情報を扱う場合の検出対象イメージ：

```env
API_KEY=<API_KEY>
DATABASE_URL=postgresql://<USER>:<PASSWORD>@db.example.test:5432/app
AUTH_HEADER=Authorization: Bearer <TOKEN>
```

## 制限事項と免責事項

- **検出率の限界**: 正規表現とチェックディジットによる決定論的検出のため、人名・住所・自由記述に含まれる文脈依存の機密情報は自動検出できません。必要に応じて「カスタムNGワード」を併用し、生成AIへ入力する前に必ず目視で最終確認してください。本ツールは機密情報の100%完全検出を保証するものではありません。
- **全角数字・IPv6 未対応**: MVP では半角数字および IPv4 アドレスを対象としています（郵便番号 `〒` 直後の全角スペースのみ許容）。全角電話番号・全角郵便番号・全角 IP・IPv6 アドレスは検出対象外です。
- **CSV / TSV の文字コードと数式インジェクション**: `cp932` で入力したファイルは UTF-8 で出力されるため、旧版 Excel 等で直接開く場合に文字化けすることがあります。また、原本構造維持のため `=`, `+`, `-`, `@` で始まるセルの数式インジェクション無害化は行っていません。表計算ソフトで開く際は内容を確認してください。
- **複合ドットファイル非対応**: 許可拡張子は末尾一致で厳密に判定するため、`.env` は利用できますが `.env.local` や `.env.production` 等は非対応（415エラー）となります。テキスト貼り付けタブまたは `.env` への一時リネームをご利用ください。
- **Markdown 記法の解釈**: プレースホルダ（`[EMAIL_1]` 等）は Markdown の参照リンク風記法や `_` を含むため、ビューアによってリンクや斜体として解釈される場合があります。必要に応じてコードブロックと併用してください。
- **OS・外部境界**: OS のスワップ領域やクリップボードに残留したデータ、API 直接利用時にクライアントが旧セッションへ `DELETE` を送信しない場合の TTL 内残存（最大30分）は本アプリの制御境界外です。
- **Windows 実機検証について**: 自動テスト・CI（`windows-latest`）に CRLF および構文検査を含めていますが、実機ダブルクリックでの初回オンラインインストールやブラウザ連動確認は利用環境に応じて実施してください。

## 開発・検証コマンド

```bash
pip install -r requirements-dev.txt
python -m compileall -q app tests run.py
ruff check app tests run.py
bash -n start.sh
pytest -v
```
