# toeic-pwa

Empty-shell, offline-capable PWA for TOEIC 900 study (Part 5 Speed Drill & Official Test Mark Sheet).
No copyrighted textbook content is stored in this repository; all question banks and results sync exclusively with the user's private `toeic-data` repository via a fine-grained PAT.

- ゼロ依存・ゼロビルド（HTML / CSS / ES Modules のみ）。GitHub Pages の `main` ルートをそのまま配信します。
- すべて `./` 相対パスなので `https://<user>.github.io/toeic-pwa/` のサブパス配下で動作します。
- データ契約は `toeic-data` の README（Schema v1: `bank/part5.jsonl`, `keys/<test_id>.json`, `results/<YYYY-MM-DD>-<session_id>.json`）に準拠します。
- 同梱しているのは完全オリジナルのデモ問題 3 問（`src/app/demo.js`、結果は送信しない）だけです。

## 機能

| モード | 内容 |
| --- | --- |
| Part 5 スピード演習 | 未出題を中心に 1 セット（既定 20 問）を自動編成し、直近の解答が「誤答 / `?` / 中断なしの時間超過」だった問題を最大 5 問ミックス。1 問ごとの時間はタイムスタンプ差分で計測し、画面ロック・アプリ切替中の時間は除外して `interrupted: true` を付けます（中断ありは超過扱いにしません）。目標秒数に対する累計ペース差（`-14秒 順調` / `+22秒 遅れ`）を表示。終了直後にオフラインで答え合わせ。 |
| 公式問題集マークシート | プリセット: Reading 75分 / Listening 45分 / Part 5 10分 / Part 7 55分 / カスタム。`keys/` の正解キーで自動採点（キーなしでも記録可）。Reading ではチェックポイント記録。締切は実時間で判定し、締切時点の解答を確定 → 1 タップで延長モード。結果は「制限内正答」と「延長込み正答」を分けて保存。Screen Wake Lock 対応端末では画面消灯を防止。 |
| 同期 | 起動時・手動で `bank/part5.jsonl`・`keys/`・`results/` を取得して IndexedDB にキャッシュ（GitHub の `sha` が同じファイルは再取得しない）。結果は 1 セッション 1 ファイルで送信キューに即保存し、オンライン時に Contents API で `PUT`。オフライン時はヘッダーに未送信件数を表示し、`online` イベント・アプリ復帰・バッジ/履歴画面の再送ボタンでリトライ。 |

演習途中でアプリが終了しても、進行中のセッションは IndexedDB に保存されておりホームから再開できます。

## GitHub Pages の有効化

1. GitHub で `toeic-pwa` リポジトリの **Settings → Pages** を開く。
2. **Build and deployment → Source** を `Deploy from a branch`、Branch を `main` / `/ (root)` にして Save。
3. 数分後に `https://<user>.github.io/toeic-pwa/` で公開されます（`.nojekyll` 同梱のためそのまま配信されます）。

## iPhone のホーム画面に追加

1. iPhone の **Safari** で上記 URL を開く。
2. 共有ボタン → **ホーム画面に追加** → 追加。
3. ホーム画面のアイコンから起動するとフルスクリーンで動作します。一度オンラインで開けば、以後はオフラインでも起動・演習できます。

## Fine-grained PAT の発行（最小権限）

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**。
2. **Repository access**: `Only select repositories` → `toeic-data` のみを選択。
3. **Permissions → Repository permissions → Contents**: `Read and write`（他はすべて `No access`。Metadata: Read-only は自動付与）。
4. 有効期限を設定して発行し、アプリの **設定** 画面に貼り付けて「接続テスト」。

PAT はこの端末の IndexedDB にのみ保存され、結果 JSON やログには出力されません。GitHub API へのリクエストは Service Worker でキャッシュしません。端末を手放すときは設定画面の「PAT を削除」を使ってください。

## 開発

```sh
npm test                   # = node --test "tests/**/*.test.js"（外部依存なし）
npm run serve              # python3 -m http.server 8080 → http://localhost:8080/
node tools/gen-icons.mjs   # PNG アイコン再生成（icons/icon.svg と同じ図柄）
```

- 純粋ロジック: `src/logic/`（Base64 / JSONL / セット編成 / タイマー / マークシート / 送信キュー / GitHub クライアント）
- UI・IndexedDB・同期: `src/app/`
- Service Worker のキャッシュ対象を変えたら `sw.js` の `VERSION` を上げてください（`tests/static.test.js` が precache 漏れを検出します）。
- 一覧取得は Git Trees API（`recursive=1`）で行い、Contents API の 1 ディレクトリ 1,000 件上限を受けません。GitHub が一覧を切り詰めた（`truncated`）場合は「同期が不完全」と表示し、見えなかったキーやキャッシュは消しません。

### 同期・送信の安全策

- 同期の前にリポジトリとブランチの存在・アクセス権に加え、**Private であること**を確認します。Public リポジトリ・認証・権限・リポジトリ / ブランチ不在・ネットワークのエラーでは、IndexedDB のキャッシュ（問題バンク・正解キー・履歴）を一切書き換えず、同期エラーとして表示します。
- 同期はブランチ先端のコミット SHA を最初に 1 回だけ解決し、ツリー一覧とすべてのファイル取得（`?ref=<コミット SHA>`）をそのコミットに固定します。同期中にブランチが進んでも古い blob SHA と新しい本文が混ざりません。
- 問題バンク・正解キー・新着結果のダウンロードがすべて成功してから、バンク・キー・履歴・`last_sync` を 1 つの IndexedDB トランザクションでまとめて反映します。途中で失敗した場合は何も書き換えません。
- 1 MB を超えるファイル（例: 大きな `bank/part5.jsonl`）は `object` メディアタイプで取得し、本文を `raw` で取り直します（100 MB まで）。
- 送信キューの各結果には作成時の送信先 `owner/repo@branch` を固定保存します。設定と異なる送信先の結果は送信せず、履歴画面で「現在の送信先に変更」か「破棄」を選べます。
- 送信前に必ず `GET /repos/{owner}/{repo}` で Private を確認し、**Public リポジトリへの送信はブロック**します（接続テストでも NG 表示）。
- 同じパスに既存ファイルがある場合（409/422）は、内容が完全に一致するときだけ送信済みとし、異なる場合は `conflict` として上書きしません。照合用の取得が認証エラー・通信エラーになった場合は、`PUT` 失敗時と同じく残りの送信を止めます。
- 各結果は送信直前にストレージから最新状態を読み直し、存在・送信先一致を確認したうえで原子的に `sending` に確保してから送信します。送信中の結果は履歴画面から破棄・送信先変更できません（トーストで通知）。
- セッション終了時の「送信キュー追加・ローカル履歴保存・進行中セッション削除」は 1 つの IndexedDB トランザクションで行います。
