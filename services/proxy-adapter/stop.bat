@echo off
setlocal

cd /d "%~dp0\..\.."
node tools\service-lifecycle.mjs stop proxy-adapter
exit /b %errorlevel%
