@echo off
setlocal EnableDelayedExpansion

set NODE_ENV=development
set LOG_LEVEL=info
if "%PROXY_PORT%"=="" set "PROXY_PORT=3000"
if "%AI_CHAT_SERVICE_PORT%"=="" set "AI_CHAT_SERVICE_PORT=3001"
if "%AI_E2E_PORT%"=="" set "AI_E2E_PORT=3002"
if "%MANAGEMENT_UI_PORT%"=="" set "MANAGEMENT_UI_PORT=5173"
if "%PROXY_ADAPTER_URL%"=="" set "PROXY_ADAPTER_URL=http://127.0.0.1:%PROXY_PORT%"
if "%AI_CHAT_SERVICE_URL%"=="" set "AI_CHAT_SERVICE_URL=http://127.0.0.1:%AI_CHAT_SERVICE_PORT%"
if "%MANAGEMENT_E2E_URL%"=="" set "MANAGEMENT_E2E_URL=http://127.0.0.1:%AI_E2E_PORT%"
if "%DEBUG_UI_PROXY_TARGET%"=="" set "DEBUG_UI_PROXY_TARGET=%PROXY_ADAPTER_URL%"
if "%DEBUG_UI_AI_TARGET%"=="" set "DEBUG_UI_AI_TARGET=%AI_CHAT_SERVICE_URL%"
if "%DEBUG_UI_E2E_TARGET%"=="" set "DEBUG_UI_E2E_TARGET=%MANAGEMENT_E2E_URL%"
set "NEBULA_SKIP_MANAGER_UI=1"
set "NEBULA_UI_DEPS_READY=1"

cd /d "%~dp0.."

echo ==========================================
echo   Nebula-Link Evo - Dev Mode
echo ==========================================
echo.

REM Step 1: Build and start backend services
echo [1/2] Starting backend services...
cmd /c scripts\start.bat
if %errorlevel% neq 0 (
    echo [ERROR] Backend services failed to start.
    exit /b 1
)

REM Step 2: Start Debug UI dev server
echo.
echo [2/2] Starting Debug UI dev server...
cmd /c apps\debug-ui\start.bat
if %errorlevel% neq 0 (
    echo [ERROR] Debug UI failed to start.
    exit /b 1
)

echo.
echo ==========================================
echo   Development mode ready!
echo.
echo   Services:
echo     Proxy Adapter:     http://localhost:%PROXY_PORT%
echo     AI Chat Service:   http://localhost:%AI_CHAT_SERVICE_PORT%
echo     AI E2E:            http://localhost:%AI_E2E_PORT%/ai-e2e/
echo     LiveKit Server:    ws://localhost:7880
echo     Debug UI:          http://localhost:%MANAGEMENT_UI_PORT%/debug/
echo.
echo   API Endpoints:
echo     Proxy Health:      http://localhost:%PROXY_PORT%/api/v1/health
echo     AI Chat Health:    http://localhost:%AI_CHAT_SERVICE_PORT%/health
echo     Debug Health:      http://localhost:%PROXY_PORT%/debug/api/health
echo.
echo   SSE Endpoints:
echo     Debug SSE:         http://localhost:%PROXY_PORT%/debug/api/stream
echo     Chat SSE:          http://localhost:%AI_CHAT_SERVICE_PORT%/api/v1/chat/sessions/{sessionId}/stream
echo.
echo To stop: run stop.bat
echo ==========================================
echo.

exit /b 0
