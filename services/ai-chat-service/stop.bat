@echo off
setlocal

cd /d "%~dp0\..\.."
node tools\service-lifecycle.mjs stop ai-chat-service
exit /b %errorlevel%
