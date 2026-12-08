@echo off
cd /d "%~dp0"

if not exist node_modules (
  echo === 初回セットアップ: 依存パッケージをインストールしています ===
  call npm install --no-audit --no-fund
  if errorlevel 1 goto error
)

if not exist dist (
  echo === 画面をビルドしています ===
  call npm run build
  if errorlevel 1 goto error
)

echo === 請求書アプリを起動しています ===
call npm start
goto end

:error
echo.
echo セットアップに失敗しました。上のログを確認してください。
pause

:end
