@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请先安装 Node.js 20 或更新版本：https://nodejs.org/
  pause
  exit /b 1
)
echo 正在启动本机灵活账本… 启动后请在浏览器打开 http://127.0.0.1:8787
if exist .env (
  node --env-file=.env server.mjs %*
) else (
  node server.mjs %*
)
if errorlevel 1 pause
