@echo off
setlocal
chcp 65001 >nul
title Pocket Codex
cd /d "%~dp0" || goto missing
if not exist "launch.mjs" goto missing
where.exe node.exe >nul 2>nul || goto nonode
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" || goto nonode
if not exist "node_modules\ws\package.json" goto install
if not exist "node_modules\@ngrok\ngrok\package.json" goto install
if not exist "node_modules\qrcode-generator\package.json" goto install
goto run
:install
echo 首次运行，正在安装依赖，请保持联网。
call npm.cmd ci --ignore-scripts --no-audit --no-fund
if errorlevel 1 goto failed
:run
node.exe launch.mjs %*
if errorlevel 1 goto failed
exit /b 0
:missing
echo 请先完整解压项目，并保留 start.cmd 和 launch.mjs 在同一目录。桌面上请创建快捷方式。
goto failed
:nonode
echo 请先从 https://nodejs.org/ 安装 Node.js 22 或更高版本。
:failed
echo 启动失败，请检查上方错误。
pause
exit /b 1
