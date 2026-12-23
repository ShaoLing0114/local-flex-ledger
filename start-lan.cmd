@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请先安装 Node.js 20 或更新版本：https://nodejs.org/
  pause
  exit /b 1
)
echo 正在启动多端同步模式… 请让手机 / 平板连接同一 Wi-Fi，并访问下方打印的地址。
if exist .env (
  node --env-file=.env server.mjs --lan %*
) else (
  node server.mjs --lan %*
)
if errorlevel 1 pause
