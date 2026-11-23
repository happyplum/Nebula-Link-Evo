@echo off
setlocal EnableDelayedExpansion

cd /d "%~dp0..\.."

if "%MANAGEMENT_UI_PORT%"=="" set "MANAGEMENT_UI_PORT=5173"

if not "%NEBULA_UI_DEPS_READY%"=="1" (
    echo [INFO] Building Debug UI dependencies...
    cmd /c "pnpm --filter @nebula-link-evo/agent-activity-ui... --filter @nebula-link-evo/agent-stream-client... build"
    if errorlevel 1 (
        echo [ERROR] Debug UI dependency build failed.
        exit /b 1
    )
)

echo [INFO] Starting the Debug UI development server...
node tools\service-lifecycle.mjs start management-ui-dev %MANAGEMENT_UI_PORT% apps/debug-ui /health node node_modules\vite\bin\vite.js --host 127.0.0.1 --port %MANAGEMENT_UI_PORT% --strictPort
if errorlevel 1 exit /b 1

echo [OK] Debug UI is running at http://localhost:%MANAGEMENT_UI_PORT%/debug/
exit /b 0
