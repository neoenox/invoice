# 作業ルール（invoice リポジトリ）

過去の失敗を繰り返さないための最低ライン。作業前に目を通すこと。

## 始める前に

- `git status` と現在のブランチを確認する。別スレッドの作業ツリーが残っていることがある。
- `main` から新しいブランチを切る。
- PR はテーマ単位。1 issue = 1 PR が原則。依存で分けられないときは、PR 本文に理由を書く。

## コミット前に必ず

- `npm run typecheck`
- `npm test`（ユニット/統合。E2E は除く）
- 画面を触ったら `npm run test:ui`（実ブラウザ。disabled・エラー表示・sandbox は型やビルドでは保証できない）
- 帳票/PDF を触ったら `npm run test:pdf`
- `npm run build`

## 変えてはいけない前提

- 請求書・顧客の実データ（PII）を GitHub Actions の Artifacts や公開リポジトリに置かない。
- 認証・認可・テナント分離を変えたら `tests/worker-*.test.ts` に回帰テストを足す。
- 発行済み請求書は不変。訂正は複製で行う（`worker/repo.ts` の `InvoiceLockedError`）。
- 金額計算は `shared/calc.ts` の整数演算を経由する。浮動小数を直接使わない。

## レビューと issue

- 指摘は該当行を読んで確認してから起票する。過大な表現（Critical など）は実際の影響に合わせて直す。
- 修正には再現テストを同時に書く。テストが旧コードで落ちることを確認する。

## Windows

- PowerShell スクリプトは ASCII で書く（UTF-8 BOM なしの日本語は PowerShell 5.1 で壊れる）。
- Git Bash で `schtasks` などの `/` 引数が化けるときは `MSYS_NO_PATHCONV=1` を付ける。
