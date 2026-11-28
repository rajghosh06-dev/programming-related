@echo off
setlocal EnableExtensions
title Cloning for Local Text Indexing
cd /d "%~dp0"

where git >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [!] Git is not installed or not available in PATH.
    echo [i] Please install Git for Windows from https://git-scm.com/download/win and retry.
    pause
    exit /b 1
)

for /f "delims=" %%V in ('git --version 2^>nul') do set "GIT_VER=%%V"
echo [*] Detected: %GIT_VER%

set "TARGET_DIR=tmp\txt-idx"
if exist "%TARGET_DIR%" (
    if exist "%TARGET_DIR%\.git" (
        for /f "delims=" %%R in ('git -C "%TARGET_DIR%" config --get remote.origin.url 2^>nul') do set "EXISTING_REMOTE=%%R"
        for /f "delims=" %%B in ('git -C "%TARGET_DIR%" branch --show-current 2^>nul') do set "EXISTING_BRANCH=%%B"
        echo [i] Destination "%TARGET_DIR%" already exists.
        echo [i] Remote: %EXISTING_REMOTE% ^| Branch: %EXISTING_BRANCH%
        if exist "%TARGET_DIR%\.repo-id" (
            echo [OK] Valid repository marker ^(.repo-id^) found. You can mount "%TARGET_DIR%" directly using /mount.
            pause
            exit /b 0
        ) else (
            echo [!] Existing directory does not contain .repo-id. Remove or rename it manually before cloning.
            pause
            exit /b 1
        )
    ) else (
        echo [!] Destination "%TARGET_DIR%" already exists and is not a Git repository.
        echo [i] Move or remove "%TARGET_DIR%" manually, then re-run this script.
        pause
        exit /b 1
    )
)

if not exist "tmp" mkdir "tmp"
set "STAGE_DIR=tmp\txt-idx.staging.%RANDOM%"
if exist "%STAGE_DIR%" set "STAGE_DIR=tmp\txt-idx.staging.%RANDOM%_%RANDOM%"

echo [*] Cloning branch 'main' (shallow depth 1; full working tree ~459 MB)...
git clone --branch main --single-branch --depth 1 https://github.com/rajghosh06-dev/Programming-Related.git "%STAGE_DIR%"
if %ERRORLEVEL% neq 0 (
    echo [!] Git clone failed. Cleaning up staging directory...
    if exist "%STAGE_DIR%" rmdir /s /q "%STAGE_DIR%"
    pause
    exit /b 1
)

for /f "delims=" %%B in ('git -C "%STAGE_DIR%" branch --show-current 2^>nul') do set "CLONED_BRANCH=%%B"
if /i not "%CLONED_BRANCH%"=="main" (
    echo [!] Verification failed: expected branch 'main', got '%CLONED_BRANCH%'.
    rmdir /s /q "%STAGE_DIR%"
    pause
    exit /b 1
)

if not exist "%STAGE_DIR%\.repo-id" (
    echo [!] Verification failed: .repo-id marker not found in cloned repository.
    rmdir /s /q "%STAGE_DIR%"
    pause
    exit /b 1
)

move "%STAGE_DIR%" "%TARGET_DIR%" >nul
if %ERRORLEVEL% neq 0 (
    echo [!] Failed to move staging directory to "%TARGET_DIR%".
    pause
    exit /b 1
)

echo [OK] Clone verified on branch 'main' with .repo-id marker.
echo [i] Local files ready in: %~dp0%TARGET_DIR%
echo [i] Use /mount in the web terminal and select "%TARGET_DIR%" to enable local $ search.
pause
exit /b 0
