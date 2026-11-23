@echo off
setlocal EnableDelayedExpansion

cd /d "%~dp0..\.."
node tools\service-lifecycle.mjs stop management-ui-dev
exit /b %errorlevel%
