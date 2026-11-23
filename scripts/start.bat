@echo off
setlocal EnableDelayedExpansion

if "%NODE_ENV%"=="" set NODE_ENV=production
if "%PROXY_PORT%"=="" set "PROXY_PORT=3000"
if "%AI_CHAT_SERVICE_PORT%"=="" set "AI_CHAT_SERVICE_PORT=3001"
if "%AI_E2E_PORT%"=="" set "AI_E2E_PORT=3002"
if "%MANAGEMENT_UI_PORT%"=="" set "MANAGEMENT_UI_PORT=5173"
if "%PROXY_ADAPTER_URL%"=="" set "PROXY_ADAPTER_URL=http://127.0.0.1:%PROXY_PORT%"
if "%AI_CHAT_SERVICE_URL%"=="" set "AI_CHAT_SERVICE_URL=http://127.0.0.1:%AI_CHAT_SERVICE_PORT%"
if "%MANAGEMENT_AI_URL%"=="" set "MANAGEMENT_AI_URL=http://127.0.0.1:%AI_CHAT_SERVICE_PORT%"
if "%MANAGEMENT_PROXY_URL%"=="" set "MANAGEMENT_PROXY_URL=http://127.0.0.1:%PROXY_PORT%"
if "%MANAGEMENT_E2E_URL%"=="" set "MANAGEMENT_E2E_URL=http://127.0.0.1:%AI_E2E_PORT%"
if "%CORS_ORIGINS%"=="" set "CORS_ORIGINS=http://localhost:%MANAGEMENT_UI_PORT%,http://127.0.0.1:%MANAGEMENT_UI_PORT%"

cd /d "%~dp0.."

echo ==========================================
echo   Nebula-Link Evo Production Startup
echo ==========================================
echo.

REM Check if pnpm is available
where pnpm >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] pnpm not found. Please install pnpm.
    echo         Run: npm install -g pnpm
    exit /b 1
)
echo [OK] pnpm found.
echo.

REM ============================================
REM Step 1: Build shared package
REM ============================================
echo [INFO] Building shared package...
cmd /c libs\shared\build.bat
if %errorlevel% neq 0 (
    echo [ERROR] Shared package build failed.
    exit /b 1
)
echo [OK] Shared package built successfully.
echo.


REM ============================================
REM Step 3: Check ports before building
REM ============================================
echo [INFO] Checking ports...
call :check_port %PROXY_PORT%
if %errorlevel% neq 0 (
    echo [ERROR] Port %PROXY_PORT% is already in use.
    echo         Run stop.bat to stop the existing service.
    exit /b 1
)
call :check_port %AI_CHAT_SERVICE_PORT%
if %errorlevel% neq 0 (
    echo [ERROR] Port %AI_CHAT_SERVICE_PORT% is already in use.
    echo         Run stop.bat to stop the existing service.
    exit /b 1
)
call :check_port %AI_E2E_PORT%
if %errorlevel% neq 0 (
    echo [ERROR] Port %AI_E2E_PORT% is already in use.
    echo         Run stop.bat to stop services started by this launcher.
    exit /b 1
)
call :check_port %MANAGEMENT_UI_PORT%
if %errorlevel% neq 0 (
    echo [ERROR] Management UI port %MANAGEMENT_UI_PORT% is already in use.
    exit /b 1
)
echo [OK] Ports %PROXY_PORT%, %AI_CHAT_SERVICE_PORT%, %AI_E2E_PORT% and %MANAGEMENT_UI_PORT% are available.
echo.

REM ============================================
REM Start LiveKit after checking service ports
REM ============================================
echo [INFO] Starting LiveKit Server...
cmd /c tools\livekit\start.bat
if errorlevel 1 (
    echo [ERROR] LiveKit Server failed to start.
    exit /b 1
)
echo [OK] LiveKit Server started.
echo.
REM ============================================
REM Step 4: Build packages sequentially
REM ============================================
echo [INFO] Building proxy-adapter...
cmd /c "cd /d ""%~dp0..\services\proxy-adapter"" && pnpm build"
if %errorlevel% neq 0 (
    echo [ERROR] proxy-adapter build failed.
    exit /b 1
)

echo [INFO] Building ai-chat-service...
cmd /c "cd /d ""%~dp0..\services\ai-chat-service"" && pnpm build"
if %errorlevel% neq 0 (
    echo [ERROR] ai-chat-service build failed.
    exit /b 1
)

echo [INFO] Building browser-control-client and its dependency closure...
cmd /c "pnpm --filter @nebula-link-evo/browser-control-client... build"
if %errorlevel% neq 0 (
    echo [ERROR] browser-control-client build failed.
    exit /b 1
)

echo [INFO] Building ai-e2e...
cmd /c "cd /d ""%~dp0..\services\ai-e2e"" && pnpm build"
if %errorlevel% neq 0 (
    echo [ERROR] ai-e2e build failed.
    exit /b 1
)

echo [INFO] Building management UI...
cmd /c "cd /d ""%~dp0..\apps\debug-ui"" && pnpm build"
if %errorlevel% neq 0 (
    echo [ERROR] Management UI build failed.
    exit /b 1
)
if not exist "apps\debug-ui\dist\index.html" (
    echo [ERROR] apps\debug-ui\dist\index.html not found.
    exit /b 1
)

echo [OK] All packages built successfully.
echo.

REM ============================================
REM Step 5: Verify build artifacts
REM ============================================
echo [INFO] Verifying build artifacts...
if not exist "libs\shared\dist\index.js" (
    echo [ERROR] libs\shared\dist\index.js not found.
    exit /b 1
)
if not exist "services\proxy-adapter\dist\server.js" (
    echo [ERROR] services\proxy-adapter\dist\server.js not found.
    exit /b 1
)
if not exist "services\ai-chat-service\dist\server.js" (
    echo [ERROR] services\ai-chat-service\dist\server.js not found.
    exit /b 1
)
if not exist "services\ai-e2e\dist\server.js" (
    echo [ERROR] services\ai-e2e\dist\server.js not found.
    exit /b 1
)
echo [OK] All build artifacts verified.
echo.

REM ============================================
REM Step 6: Start services
REM ============================================
echo [INFO] Starting services...
echo.

cmd /c services\proxy-adapter\start.bat --skip-build
if %errorlevel% neq 0 (
    echo [ERROR] Proxy Adapter failed to start.
    exit /b 1
)

cmd /c services\ai-chat-service\start.bat --skip-build
if %errorlevel% neq 0 (
    echo [ERROR] AI Chat Service failed to start.
    exit /b 1
)

cmd /c services\ai-e2e\start.bat --skip-build
if %errorlevel% neq 0 (
    echo [ERROR] AI E2E failed to start.
    exit /b 1
)

if not "%NEBULA_SKIP_MANAGER_UI%"=="1" (
    echo [INFO] Starting the unified management UI...
    node tools\service-lifecycle.mjs start management-ui %MANAGEMENT_UI_PORT% . /health node tools\admin-host.mjs
    if errorlevel 1 (
        echo [ERROR] Management UI failed to start.
        exit /b 1
    )
)

echo.
echo ==========================================
echo   All services started successfully!
echo ==========================================
echo.
echo   Services:
echo     - Management UI:    http://localhost:%MANAGEMENT_UI_PORT%/
echo     - Proxy Adapter:    http://localhost:%PROXY_PORT%
echo     - AI Chat Service:  http://localhost:%AI_CHAT_SERVICE_PORT%
echo     - AI E2E:           http://localhost:%AI_E2E_PORT%/ai-e2e/
echo     - LiveKit Server:   ws://localhost:7880
echo.
echo   Run start-dev.bat for development.
echo.
echo   Run stop.bat to stop all services.
echo.

goto :eof

REM ============================================
REM Helper: Check if port is listening
REM ============================================
:check_port
netstat -ano | findstr /R /C:":%1  *.*LISTENING" >nul 2>&1
if %errorlevel% equ 0 (
    exit /b 1
) else (
    exit /b 0
)
