@echo off
setlocal EnableDelayedExpansion

cd /d "%~dp0"
set "LK_BINARY=%~dp0livekit-server.exe"
set "LK_VERSION_FILE=%~dp0.version"

echo ==========================================
echo   LiveKit Server
echo ==========================================
echo.

REM Read current installed version
set "LK_CURRENT_VERSION="
if exist "%LK_VERSION_FILE%" (
    for /f "usebackq tokens=1 delims=" %%V in ("%LK_VERSION_FILE%") do set "LK_CURRENT_VERSION=%%V"
)

if "%NEBULA_LIVEKIT_SKIP_UPDATE_CHECK%"=="1" (
    if not exist "%LK_BINARY%" (
        echo [ERROR] Offline LiveKit startup requires the installed binary.
        exit /b 1
    )
    if not exist "%LK_VERSION_FILE%" (
        echo [ERROR] Offline LiveKit startup requires the installed .version marker.
        exit /b 1
    )
    echo [OK] Reusing the installed LiveKit version.
    goto start_livekit_server
)
REM Check if curl is available
where curl >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] curl not found. Required for LiveKit auto-download.
    echo         Install curl or manually download livekit-server to tools/livekit/
    exit /b 1
)

REM Query latest version from GitHub API
echo [INFO] Querying latest LiveKit version...
set "LK_LATEST_VERSION="
powershell -NoProfile -Command "(Invoke-RestMethod -Uri 'https://api.github.com/repos/livekit/livekit/releases/latest' -Headers @{'User-Agent'='nebula-link'}).tag_name" > "%TEMP%\lk_ver.tmp"
for /f "usebackq tokens=1 delims=" %%V in ("%TEMP%\lk_ver.tmp") do set "LK_LATEST_VERSION=%%V"
del /f "%TEMP%\lk_ver.tmp" >nul 2>&1
if "!LK_LATEST_VERSION!"=="" (
    echo [ERROR] Failed to query LiveKit latest version. Check network.
    exit /b 1
)

REM Strip leading "v" for comparison
set "LK_LATEST_CLEAN=!LK_LATEST_VERSION:v=!"

REM Determine if update needed
set "NEED_UPDATE=1"
if exist "%LK_BINARY%" (
    if "!LK_CURRENT_VERSION!"=="!LK_LATEST_CLEAN!" (
        set "NEED_UPDATE=0"
        echo [OK] LiveKit Server !LK_LATEST_CLEAN! is up to date.
    )
)

REM Download if needed
if "!NEED_UPDATE!"=="1" (
    if exist "%LK_BINARY%" (
        echo [INFO] LiveKit Server outdated: !LK_CURRENT_VERSION! -^> !LK_LATEST_CLEAN!
    ) else (
        echo [INFO] LiveKit Server not found in tools/livekit/
    )

    set "LK_ZIP=livekit_!LK_LATEST_CLEAN!_windows_amd64.zip"
    set "LK_DOWNLOAD_URL=https://github.com/livekit/livekit/releases/download/!LK_LATEST_VERSION!/!LK_ZIP!"

    echo [INFO] Downloading LiveKit Server !LK_LATEST_CLEAN! ...
    curl -sL -o "%~dp0!LK_ZIP!" "!LK_DOWNLOAD_URL!"
    if errorlevel 1 (
        echo [ERROR] Failed to download LiveKit Server.
        exit /b 1
    )

    echo [INFO] Extracting...
    powershell -NoProfile -Command "Expand-Archive -Path '%~dp0!LK_ZIP!' -DestinationPath '%~dp0' -Force" >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] Failed to extract LiveKit Server.
        del /f "%~dp0!LK_ZIP!" >nul 2>&1
        exit /b 1
    )
    del /f "%~dp0!LK_ZIP!" >nul 2>&1

    if not exist "%LK_BINARY%" (
        echo [ERROR] livekit-server.exe not found after extraction.
        exit /b 1
    )

    echo !LK_LATEST_CLEAN!> "%LK_VERSION_FILE%"
    echo [OK] LiveKit Server !LK_LATEST_CLEAN! installed.
)

:start_livekit_server
echo.
echo [INFO] Starting the installed LiveKit Server...
REM LiveKit 1.13+ removed the --log-level CLI flag; use env var instead.
set "LIVEKIT_LOG_LEVEL=error"
node ..\service-lifecycle.mjs start livekit 7880 "%~dp0." - tools\livekit\livekit-server.exe --dev
if errorlevel 1 (
    echo [ERROR] LiveKit Server failed to start.
    exit /b 1
)
echo [OK] LiveKit Server started on port 7880.
exit /b 0
