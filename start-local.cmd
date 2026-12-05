@echo off
cd /d "%~dp0"
set HOST=127.0.0.1
set PORT=4173
set NODE_ENV=development
set DISCORD_WEBHOOK_URL=
node gory_webhook_server.js
pause
