# 請求書アプリ

ローカルPC専用の請求書作成・PDF出力アプリ。明細を入力すると、その場でA4請求書のプレビューが更新され、PDFとして保存できる。

## 必要環境

- Windows 10 / 11
- Node.js 20 以上
- Google Chrome または Microsoft Edge（PDF生成に使用。インストール済みのものをそのまま使う）

## 起動

`start.bat` をダブルクリックする。初回だけ依存パッケージのインストールとビルドを行い、以降は起動とブラウザオープンだけ。

手動で動かす場合:

```text
npm install
npm run build
npm start
```

`http://127.0.0.1:8710` が開く。環境変数 `NO_OPEN=1` でブラウザの自動オープンを止められる。

## 使い方

1. 「請求書」→「新規作成」
2. 顧客マスタから宛先を選ぶ（手入力も可）。請求書には顧客情報のコピーが保存され、後でマスタを直しても過去の請求書は変わらない
3. 明細を追加。品目名はマスタの候補から選ぶと、単位・単価・税率が入る
4. 右のプレビューで確認し「PDF出力」。宛名・金額をまとめた確認ダイアログが出るので、内容を確かめてから発行する

- 請求書番号は `YYYYMM-NNN` で自動採番（手動で上書き可）
- 発行日は今日、支払期限は翌月末が初期値
- 入力は自動保存（700ms）。未保存と保存失敗は画面上部に表示され、失敗時はその場で再試行できる
- 「PDF出力」は確認ダイアログを経て発行し、状態が「発行済み」になる
- 一覧から複製・削除・PDF再出力ができる。発行後は編集不可。訂正は複製して新しい請求書を作る
- 一覧の「Excel出力」は絞り込みを引き継いだ `.xlsx` をダウンロードする（依存を増やさないため `shared/xlsx.ts` が ZIP と XML を自前で組み立てる）。CSV が要るときは `GET /api/invoices/export` も残している
- ご請求金額は既定で税込だけを出し、設定の「ご請求金額に税抜金額も並べて表示する」をオンにすると、PDF・Excel の帯に「¥110,000（税込）税抜 ¥100,000」と併記する。発行済みの PDF は発行時のまま変わらない。
- 設定の「発行日を表示する」「支払期限を表示する」をオフにすると、PDF・Excel の帳票にその行を表示しない（既定はどちらもオン）。発行済みの PDF は発行時のまま変わらない。
- 一覧上部の「テンプレート（Excel）」は、PDF 帳票と同じ A4 1枚のレイアウトを持つ空の請求書テンプレート（`.xlsx`）をダウンロードする。設定の内容は入れず、発行元・宛先・請求書番号・日付・明細（空行10行）・備考・振込先（見出しのみ）は Excel でそのまま入力できる。明細の金額（税抜）・金額（税込）・小計・合計・ご請求金額は数式で計算し、税率は数値のパーセント表示（10%・8% など）で入れる。レイアウトは `shared/invoice-xlsx.ts` の `invoiceTemplateXlsxSpec`、API は `GET /api/invoices/template.xlsx`
- 請求書1件の「Excel」は、エディタ上部と一覧の各行からダウンロードできる。PDF 帳票と同じ A4 1枚の帳票レイアウト（セル結合・罫線・金額書式・印刷設定。タイトル/宛先・発行元・ご請求金額・明細・小計/消費税/合計・備考/振込先）で、レイアウトは `shared/invoice-xlsx.ts`、スタイル付き `.xlsx` は `shared/xlsx.ts` の `createStyledXlsx` が持つ。発行済みでも出力でき、発行済みの Excel は発行時の会社情報・振込先で固定される（この機能より前に発行した請求書はスナップショットが無いため現在の設定を使う）

## データ

| パス | 内容 |
| --- | --- |
| `data/invoice.db` | SQLite データベース |
| `data/assets/` | ロゴ・印影の画像 |
| `data/backups/` | 起動時の日次バックアップ（直近7世代） |

バックアップは `data` フォルダごとコピーすればよい。

## 設定

「設定」で発行元（社名・住所・TEL・メール）、登録番号（インボイス）、振込先、備考の初期値、ロゴ・印影（PNG/JPEG。画面は200KBまで。Cloudflare版のAPIは200KB、ローカル版のAPIは4MBまで）を登録する。登録番号を空にすると帳票には登録番号を表示しない（未登録事業者に記載義務はないため）。

## 計算ルール

- 明細は税抜入力。行金額 = `floor(数量 × 単価)`
- 税率は行ごと（10% / 8% / 0%）。0% は非課税・不課税・免税・対象外の税区分を選べる
- 税率ごとに対価額を合計し、税額は1請求書につき1回だけ1円未満を切り捨て
- 源泉徴収は扱わない
- 値引き・赤伝（マイナス明細）は扱わない（数量・単価は 0 以上）

## 開発

```text
npm run dev:server   # API + PDF生成 (8710)
npm run dev:client   # Vite (5173)。/api・/assets・/fonts は 8710 へ proxy
npm test             # 税計算の単体テスト + 実ChromeでのPDF生成・テキスト検証
npm run typecheck
```

### 構成

- `shared/` 計算・型（クライアントとサーバーで共用）
- `server/` Express、SQLite、帳票HTMLテンプレート、PDF生成
- `src/` React の画面（一覧・エディタ・顧客・品目・設定）
- `public/fonts/` 同梱の Noto Sans JP（帳票のフォント）

### 帳票

`server/template.ts` がHTMLテンプレート。プレビューとPDFは同じHTML/CSSを使うため、見た目は一致する。PDFはヘッドレスChromeの印刷で生成し、ページ番号はフッタテンプレートで付与する。

適格請求書の記載要件（issue #20）:

- 登録番号は「T」+ 13桁だけを受け付ける（全角は NFKC で半角に揃える）。空欄なら帳票に登録番号を出さない。
- 8% の明細には `8%※` と表示し、「※ は軽減税率（8%）対象」の注記を出す。
- 0% は「非課税 / 不課税 / 免税 / 対象外」の税区分を選べ、帳票の合計欄と CSV 出力にも区分ごとに出る。

発行した PDF の扱い（issue #12）:

- 発行した時点で PDF を KV（`issued/<user>/<invoice>/<hash>.pdf`）に保存し、`invoices` に発行日時・発行者・SHA-256・キーを残す。
- 以後の PDF 出力は保存済みのものを返す。DB の内容が変わっても（本来は不変ロックで変えられないが）送った PDF と同じものが返る。
- 明示的に作り直すときは `POST /api/invoices/:id/pdf?reissue=1`。新しい版として保存され、古い版も KV に残る。
- 発行・再発行は監査ログに `issue` としてハッシュ付きで残る（取消・訂正フローは未実装）。

PDF 生成の上限（issue #15）:

- 1ユーザーあたり1時間に10回まで。超えると `429` と `Retry-After`（秒数）・`retryAt` を返す。
- 同時生成は全体で2本、1ユーザーは1本まで。埋まっているときは `503` と `Retry-After`（他の人の出力を潰さない）。
- 枠は D1 の `pdf_leases` で取る（`INSERT OR IGNORE` が原子的なセマフォになる）。落ちたリクエストの枠は90秒で自動回収。
- 成功時は `X-Pdf-Quota-Remaining`（残り回数）を返し、サーバーログにも `pdf render owner=… remaining=…` を残す。
- 保存済み PDF の再出力（発行済み）は描画しないので、回数も同時実行も消費しない。

## 注意

- 待受は `127.0.0.1` のみ。LANや外部からはアクセスできない
- 認証はない（単一ユーザー・ローカル前提）
- Chrome/Edge が見つからない場合は `CHROME_PATH` に実行ファイルのパスを設定する

---

# Cloudflare 版（無料枠・デプロイ済み）

PCを起動していなくても、スマホや別のPCから使える。無料枠のみで稼働中。

| | |
|---|---|
| URL | https://invoice.kaenozu.workers.dev |
| ログイン | メールアドレス + パスワード（初回だけ `/?token=<SETUP_TOKEN>` で登録） |
| データ | D1 `invoice`（APAC） |
| 画像 | KV `ASSETS_KV` |
| フォント | https://invoice-fonts.kaenozu.workers.dev（Access対象外・CORS許可） |

```text
ブラウザ →[メール+パスワード]→ Worker "invoice"
                          ├ D1        … 請求書・顧客・品目・設定・監査ログ
                          ├ KV        … ロゴ・印影
                          ├ Browser Rendering … PDF生成
                          └ Static Assets … dist/
```

ローカル版（Express + SQLite）はそのまま残してある。`server/` がローカル版、`worker/` がCloudflare版で、`shared/` の計算ロジックと `server/template.ts` の帳票HTMLは両者が共有する。

## 開発フロー

- `main` へ直接 push すると本番デプロイが走る
- PR を出すと **型チェック・テスト・ビルドのみ** が走る（デプロイはしない）
- レビュー後に main へマージすると自動でデプロイされる

## 変更・再デプロイ

```bash
npm run typecheck
npx vitest run
npm run deploy          # ビルド → マイグレーション → デプロイ
npm run deploy:fonts    # フォントを変えたときだけ
npx wrangler tail       # 本番ログ
```

## サインイン

サインイン画面はアプリ本体（React）にあり、`/api/auth/*` を叩く。

| 画面 / API | 内容 |
|---|---|
| `#/` 未ログイン時 | サインイン画面（`src/pages/SignInPage.tsx`） |
| 新規登録 | `src/pages/SignUpPage.tsx`。登録後は管理者の承認待ち（`?token=<SETUP_TOKEN>` 付きなら管理者として即有効） |
| `GET /api/auth/status` | `{ hasUser, signedIn, email }` |
| `POST /api/auth/login` | メール＋パスワード |
| `POST /api/auth/signup` | 初回登録（ユーザーが0人のときだけ・トークン必要）。トークンは最初の管理者を作るときだけ有効で、使用後は無効になる |
| `POST /api/auth/logout` | サインアウト（Cookie削除） |
| `GET /api/users` | ログインできる人の一覧（`{ me, isAdmin, users }`）。管理者は全件、一般ユーザーは自分だけ |
| `DELETE /api/users/:id` | ユーザー削除（自分自身と最後の1人は不可。データも完全削除） |

初回アクセス時は `https://<ホスト>/?token=<SETUP_TOKEN>` を開く。メールアドレスとパスワード（12文字以上）を登録すると、以降はサインイン画面から入る。ログイン状態は1端末30日間続く。

- 画面左下の **アカウント** からメールアドレスの確認と **パスワード変更**、**サインアウト** ができる。

### 複数人で使う

- 最初の1人だけは初回登録（`?token=`）で作り、2人目以降は**本人が新規登録**して管理者の承認を受ける（管理者が代わりにユーザーを作る API は無い）。
- 本人が登録時に決めたパスワードを使う。変更は アカウント 画面から。
- **データはユーザーごとに独立**（請求書・顧客・品目・設定・ロゴ/印影）。他人の請求書は一覧にも出ず、URLを直接叩いても 404。
- 請求書番号の採番もユーザー単位（別々の人が同じ `202612-001` を使える）。
- 登録は「承認制」：新規登録すると承認待ちになり、管理者が承認すると使えるようになる。
- 管理者の仕事はユーザーの承認・削除のみ。データには触れられない（他人の請求書は見えない）。
- 変更履歴（`audit_log`）には**操作した人のメール**が入る。
- パスワードは `pbkdf2$sha256$<反復回数>$<salt>$<hash>` 形式で保存する（PBKDF2-SHA256 100,000回 + サーバー側の秘密 `PASSWORD_PEPPER` を前置）。反復回数は保存値に入っているので、将来増やしても既存ユーザーはログインできる。
- パスワードの方針: 12文字以上 / メールアドレスを含むものは不可 / よく使われる文字列は不可 / 同一文字のみは不可。
- ログイン失敗は 15分で8回まで（D1、**メール + IP 単位**）。加えて、同じ IP からの失敗がメールを変えても15分で30回に達したら 429 にする（IP 単位の総上限）。第三者が他人のメールで失敗を積んでも、本人の IP は締め出されない。
- 全端末をログアウトさせたいときは `SESSION_SECRET` を入れ替える:

```bash
printf "$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")" | npx wrangler secret put SESSION_SECRET
```

パスワードを忘れた・変えたい場合は、**`users` の行を消さずに** `password_hash` だけを差し替える:

```bash
PASSWORD_PEPPER=<本番の値> npm run password:reset -- user@example.com
# ローカルの wrangler D1 に適用するなら --local
# SQL だけ作ってダッシュボードから実行するなら --print-sql
```

新しいパスワードは実行時にランダム生成され、1回だけ表示される。自分で決めたいときは `--password '...'` を付ける。

`users` を消して作り直すと、再登録で id が変わり、既存の請求書・顧客・設定・KV の画像が**見えなくなる**（データ自体は残る）。どうしても消す場合は、先に新しいユーザーを作ってから `owner_id` を付け替える:

```sql
UPDATE invoices SET owner_id = <新id> WHERE owner_id = <旧id>;
UPDATE customers SET owner_id = <新id> WHERE owner_id = <旧id>;
UPDATE items SET owner_id = <新id> WHERE owner_id = <旧id>;
UPDATE user_settings SET user_id = <新id> WHERE user_id = <旧id>;
UPDATE audit_log SET owner_id = <新id> WHERE owner_id = <旧id>;
-- KV の画像（image/<旧id>/... ）は再アップロードする
DELETE FROM users WHERE id = <旧id>;
```

孤児（`users` に無い `owner_id`）の検出:

```bash
npm run password:reset -- --orphans --print-sql
```

## ユーザーの削除（完全削除）

管理者が **アカウント → ユーザー** から削除すると、そのユーザーのデータは**完全に削除**される（issue #9）。

| 対象 | 扱い |
|---|---|
| `users` / `user_settings` | 行ごと削除 |
| `invoices` / `invoice_lines` | 発行済みも含めて行ごと削除（KV の保存 PDF も削除） |
| `customers` / `items` | 行ごと削除 |
| KV `image/<id>/*`、`issued/<id>/*`、ログイン失敗カウンタ | 削除 |

- **監査ログ（`audit_log`）は残す**。誰がいつ誰を削除したかと、消した件数（請求書・明細・顧客・品目）を記録する。証憑の履歴を保つため、削除操作そのものは消さない。
- 自分自身・最後の1人・最後の管理者は削除できない。
- KV の削除に失敗したキーは応答の `purge.assetsFailed` と監査ログに残る。D1 は消えているので、キー名を見て `npx wrangler kv key delete --namespace-id <id> <key>` で掃除する。
- 完全削除なので**元に戻せない**。残したい場合は削除せず、別ユーザーへ `owner_id` を付け替える（上の SQL）。

## Cloudflare Access に切り替える（任意）

パスワード方式より安全。ダッシュボード → Workers & Pages → `invoice` → Settings → Domains & Routes → **Enable Cloudflare Access** で自分のメールだけ許可し、`wrangler.jsonc` の `vars` に以下を設定して再デプロイすると、パスワード方式は自動的に無効になる（`worker/gate.ts` が Access 検出時に素通りする）。

| 変数 | 値 |
|---|---|
| `TEAM_DOMAIN` | `https://<チーム名>.cloudflareaccess.com` |
| `POLICY_AUD` | Accessアプリの Audience タグ |

Access の JWT（`Cf-Access-Jwt-Assertion`）は署名・`aud`・`iss`・`exp`/`nbf` を検証し、`kid` が見つからない鍵では通さない。そのうえで JWT の `email` を `users.email` と突合してユーザーを決める。

- **未登録のメールは 403**（先頭のユーザーへフォールバックしない）。Access で許可する人は、先にアプリ側のユーザーとして登録しておく。
- 承認待ち（`pending`）のユーザーは 403。
- **Cookie セッションは Access より優先**。パスワードで明示的にログインした場合はそのユーザーとして扱う（両方あるときに意図せず別ユーザーへ切り替わらない）。

## ローカルで動かす

```bash
npm run db:local     # ローカルD1にスキーマ適用
cp .dev.vars.example .dev.vars   # ローカル用の環境変数（初回だけ）
npm run dev:worker   # http://127.0.0.1:8787
```

`.dev.vars` の `PASSWORD_PEPPER` / `SESSION_SECRET` を埋めると、ローカルでもログインが有効になる（推奨）。`ENVIRONMENT=development` は「localhost での開発専用」で、このときだけ認証設定なしでも `localhost` / `127.0.0.1` からのアクセスを通す。本番（`ENVIRONMENT=production`）で認証の設定が無い・片方だけの場合は、データを返さず 500 になる。

## テストと CI

```bash
npm test                      # ユニット/統合（E2E を除く）
npm run test:pdf              # 帳票の E2E（Chrome/Edge が必要）
npm run test:ui               # 画面の E2E（ビルド + Chrome/Edge）
node scripts/smoke.mjs        # デプロイ後のスモーク（読み取りのみ）
```

- Worker のテストは `app.request()` を直接叩き、`node:sqlite` に全マイグレーションを適用した D1 アダプタを使う（`tests/worker-*.test.ts`）。認証・承認待ち・セッション失効・テナント分離・採番の競合・Access の email 突合はここで回帰を見ている。
- CI（`.github/workflows/deploy.yml`）は `npm ci` で lock どおりにインストールし、型・テスト・ビルドを確認する。lock には Linux 用の optional 依存も含めてあるので、プラットフォームを混ぜても再現する。`npm audit` の High/Critical は失敗にする（例外は下記）。
- `pdf` ジョブが Chrome と Noto CJK フォントを入れて PDF E2E を実行する。PR でも main でも必須。
- `ui` ジョブが実ブラウザで画面を確認する（発行済みの読み取り専用、数量エラーの表示と PDF ボタンの無効化、プレビューの sandbox）。PR でも main でも必須。
- main へのデプロイ後、`scripts/smoke.mjs` が走る。`SMOKE_EMAIL` / `SMOKE_PASSWORD`（スモーク専用ユーザー）を Secrets に入れておくと、ログイン→請求書作成→PDF→削除まで確認する。無ければ読み取り（status・未認証 401・フォント CSS）だけ。

### 依存の監査（High/Critical で止める）

`npm audit --json` の結果を `scripts/audit-gate.mjs` が読み、`high` / `critical` が残っていれば CI を落とす。レジストリ障害で `npm audit` 自体が失敗したときは、JSON の `metadata` が無いので同じく落ちる（「脆弱性なし」と取り違えない）。

```bash
npm audit --json > audit.json || true
node scripts/audit-gate.mjs audit.json                       # 例外は security/audit-allowlist.json
node scripts/audit-gate.mjs audit.json path/to/allowlist.json # 別の allowlist を使う
```

例外は `security/audit-allowlist.json` にだけ、**理由と期限つき**で書く（中身は既定で `[]`）。

```json
[
  {
    "package": "left-pad",
    "id": "https://github.com/advisories/GHSA-xxxx-yyyy",
    "expires": "2027-01-31",
    "reason": "上流の修正待ち。影響はプレビュー経路のみで、入力は自前の値だけ"
  }
]
```

- `package`: `npm audit` の `vulnerabilities` のキー（パッケージ名）。
- `id`: 任意。`npm audit` の `via` に入っている値（勧告の `source`・`url`・`title`・依存名）のどれかと**完全一致**すれば許可する（上の例は `url` に合わせている）。省略すると同じパッケージの High/Critical をすべて許可するので、勧告が特定できるなら書く。
- `expires`: 必須。`YYYY-MM-DD`（UTC の 0 時）。その日時以降は許可されないので、**期限が切れると CI が落ちる**。延ばすときは理由とあわせて更新する。
- `reason`: 必須ではないが、なぜ許容するかを必ず書く（レビューで見る）。
- 依存を更新して脆弱性が消えたら、その項目を削除する（残っていても害は無いが、期限切れで CI が落ちるため）。

## データ移行（ローカルの invoice.db から）

```bash
sqlite3 data/invoice.db .dump > dump.sql
# dump.sql から BEGIN TRANSACTION / COMMIT / _cf_KV の行を削除してから
npx wrangler d1 execute invoice --remote --file=dump.sql
```text

ロゴ・印影は設定画面から再アップロードする（KVに保存されるため、ローカルの `data/assets/` からはコピーされない）。

## 無料枠の制限と対策

| 項目 | 無料枠 | 対策 |
|---|---|---|
| PDF作成（Browser Rendering） | 1日10分 | 1枚5〜15秒。失敗時は再試行し、駄目なら503で案内（日本時間9時にリセット） |
| CPU時間 | 1リクエスト 10ms | JSONは1MB、画像は200KBまでに制限 |
| D1 | 500MB / 書込10万行/日 | 個人利用では十分 |
| KV | 1GB | ロゴ・印影のみ |

上限で困る場合のみ Workers Paid（月$5）にすると、CPU 5分・D1 10GB・ブラウザ時間も大幅に増える。

## 監査ログ

設定・顧客・品目・請求書（作成・更新・複製・削除・発行）・ユーザーの承認と削除を `audit_log` に記録する。請求書を削除しても履歴は残る。

- 1行ごとに操作者・日時・対象（`entity` / `entity_id`）・変更前後を残す。
- 各行は `hash = sha256(前の行の hash + 内容)` で鎖につながっている。途中の行を書き換えると検証（`repo.verifyAuditChain`）で検出できる。
- 管理者は アカウント → **変更履歴** で一覧・検索・CSV 出力ができる（`GET /api/audit`, `GET /api/audit/export`）。

**保全方針（重要）**: このログは「誰がいつ何を変えたかの記録」であり、完全な改ざん防止ではない。D1 の管理者権限を持つ人はテーブル全体を作り直せるし、ハッシュ鎖も同じ DB 内にある。電子帳簿保存法の真実性確保を単独で保証するものではないので、必要なら日次のエクスポートを別ストレージ（R2 等）に退避し、定期的にハッシュを外部に記録すること。

## バックアップ

### 自動バックアップ（推奨）

`scripts/backup.mjs` が D1 と KV（ロゴ・印影・発行済み PDF）を、日時フォルダにまとめて書き出す。

```bash
npm run backup -- --out D:/backups/invoice --keep 14
# 実行内容の確認だけ（wrangler は呼ばない）
npm run backup -- --out D:/backups/invoice --dry-run
# ローカル開発用（wrangler dev の D1/KV）
npm run backup -- --out D:/backups/invoice --local
```

- 出力: `invoice.sql`（D1 ダンプ）、`kv/…`（KV のキーごとのファイル）、`manifest.json`（件数と SHA-256）
- `manifest.json` の `consistency` には、D1 が参照する KV のキー（`referenced`）と、KV に取れなかったキー（`missing`）・DB から参照されていないキー（`extra`）を残す
- リポジトリの中で `--out` を指定すると拒否する（データをコミットしないため）
- `--local` は `wrangler dev` のローカル D1/KV を使う。スキーマが古いと参照キーの問い合わせで失敗するので、先に `npm run db:local` を流しておく
- 認証は `npx wrangler login` か、`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`
- `--keep`（既定14）を超えた古い世代は、成功後に削除する

日次実行の例:

```text
# Windows（タスクスケジューラ）
node E:\invoice\scripts\backup.mjs --out D:\backups\invoice --keep 14

# cron（毎日 3:00）
0 3 * * * cd /path/to/invoice && node scripts/backup.mjs --out /backups/invoice --keep 14 >> /var/log/invoice-backup.log 2>&1
```

### 失敗の検知

- 失敗すると `<out>/last-error.json` に時刻と理由を残し、`BACKUP_WEBHOOK_URL`（Slack/Discord 互換の JSON）があれば POST する
- 成功すると `<out>/last-run.json` を更新し、`last-error.json` を消す
- 鮮度だけを確認する: `node scripts/backup.mjs --out D:\backups\invoice --check --max-age-hours 36`（古い・欠けていれば exit 1）
- タスクスケジューラの「前回の実行結果」が 0 以外なら失敗。`--check` を2本目のタスクで回すと、止まったことに気づける
- `BACKUP_NOTIFY=always` を付けると成功時も通知する（既定は失敗時のみ）

### 参照切れの検知（D1 が指す KV のオブジェクトが無い）

- バックアップは D1 を先に取り、そのあと KV を列挙して取る。その間に発行や設定変更があると、DB と KV が一瞬ずれる。そこで KV を取ったあとに D1 へ「参照しているキー」を問い合わせ（`issued_pdf_key`、`image/<user_id>/<logo_file|hanko_file>`）、KV に無いものがあれば失敗として扱う。
- 失敗しても `manifest.json` は書く（`consistency.missing` にキーが残る）。世代の削除（`--keep`）は成功したときだけ行うので、直前のバックアップは残る。
- **まずもう一度実行する**。バックアップ中の更新による一時的なずれなら、2 回目は通る。
- 再実行しても同じキーが欠けるなら、**KV のオブジェクトが消えている**（DB 側に参照だけが残っている）。消えたロゴ・印影は `kv/` から戻すか `user_settings` の該当列を空にする。発行済み PDF は再発行で作り直せないため、D1 Time Travel で戻せるかも確認する。

### 復旧手順（四半期に1回は訓練する）

1. スクラッチの D1 を作る: `npx wrangler d1 create invoice-restore`
2. マイグレーションを適用: `npx wrangler d1 migrations apply invoice-restore --remote`（`wrangler.jsonc` に一時的に binding を足すか、`--config` で別設定を使う）
3. ダンプを投入: `npx wrangler d1 execute invoice-restore --remote --file=backup/invoice.sql`
4. 件数を突き合わせる: `SELECT (SELECT COUNT(*) FROM invoices), (SELECT COUNT(*) FROM invoice_lines), (SELECT COUNT(*) FROM customers), (SELECT COUNT(*) FROM items);`
5. KV を戻す: `npx wrangler kv key put <key> --path <file> --namespace-id <id> --remote`（`kv/` 配下のファイルをキーに戻す）
6. 問題なければ `wrangler.jsonc` の `database_id` / KV の `id` を切り替えて再デプロイ

- 第一手段は D1 Time Travel（Free は7日）。`npx wrangler d1 time-travel restore invoice --bookmark <id>`（または `--timestamp`）で戻せる。
- 目標: RPO 24時間（日次バックアップ）、RTO 1時間（スクラッチへ復元して切り替えるまで）。

### 注意

- バックアップには個人情報・取引情報が入る。暗号化したディスクか、自分だけが読めるクラウドに置く。
- **公開リポジトリの GitHub Actions Artifacts には上げない**（誰でも取得できる）。CI で退避するなら R2 などの非公開ストレージと暗号化を使う。
- 復旧訓練をしたら、日付・かかった時間・件数をこの README か運用メモに残す。
