@echo off
setlocal

cd /d "%~dp0\..\.."
node tools\service-lifecycle.mjs stop ai-e2e
exit /b %errorlevel%
