@echo off
setlocal EnableDelayedExpansion

cd /d "%~dp0.."

if "%PROXY_PORT%"=="" set "PROXY_PORT=3000"
if "%AI_CHAT_SERVICE_PORT%"=="" set "AI_CHAT_SERVICE_PORT=3001"
if "%AI_E2E_PORT%"=="" set "AI_E2E_PORT=3002"
if "%MANAGEMENT_UI_PORT%"=="" set "MANAGEMENT_UI_PORT=5173"

echo ==========================================
echo   Stopping Nebula-Link Evo Services
echo ==========================================
set "STOP_ERROR=0"
echo.

node tools\service-lifecycle.mjs stop management-ui
if errorlevel 1 set "STOP_ERROR=1"
node tools\service-lifecycle.mjs stop management-ui-dev
if errorlevel 1 set "STOP_ERROR=1"
node tools\service-lifecycle.mjs stop ai-e2e
if errorlevel 1 set "STOP_ERROR=1"
node tools\service-lifecycle.mjs stop ai-chat-service
if errorlevel 1 set "STOP_ERROR=1"
node tools\service-lifecycle.mjs stop proxy-adapter
if errorlevel 1 set "STOP_ERROR=1"
node tools\service-lifecycle.mjs stop livekit
if errorlevel 1 set "STOP_ERROR=1"

echo.
echo [INFO] Checking project ports...
for %%P in (7880 %AI_CHAT_SERVICE_PORT% %PROXY_PORT% %AI_E2E_PORT% %MANAGEMENT_UI_PORT%) do (
    netstat -ano | findstr /R /C:":%%P  *.*LISTENING" >nul 2>&1
    if errorlevel 1 (
        echo [OK]   Port %%P is free.
    ) else (
        echo [WARN] Port %%P remains occupied. Its process was not managed by this launcher.
    )
)

echo.
echo ==========================================
echo   Stop complete!
echo ==========================================
if "%STOP_ERROR%"=="1" exit /b 1
exit /b 0
