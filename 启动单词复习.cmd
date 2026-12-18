@echo off
setlocal
cd /d "%~dp0"
title CET Vocabulary Review

rem Prefer the Node bundled with DeepSeek Harness, then fall back to PATH.
set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if exist "%NODE%" goto check
for /d %%D in ("%USERPROFILE%\.dsh\dsh-runtimes\*") do (
  if exist "%%~fD\dependencies\node\bin\node.exe" set "NODE=%%~fD\dependencies\node\bin\node.exe"
)
if exist "%NODE%" goto check

where node >nul 2>nul
if not errorlevel 1 (
  set "NODE=node"
  goto check
)

echo.
echo Node.js not found.
echo Start DeepSeek Harness once (it bundles Node), or install Node.js 20+.
echo.
pause
exit /b 1

:check
"%NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)"
if errorlevel 1 (
  echo.
  echo Node.js 20 or newer is required, but this Node is too old:
  "%NODE%" --version
  echo.
  pause
  exit /b 1
)

:run
if /I "%~1"=="--review" set "VOCAB_AUTOSTART=1"
echo Starting CET vocabulary review...
echo Keep this window open while you study. Close it to stop the server.
echo.
"%NODE%" server.mjs
set "CODE=%errorlevel%"
echo.
echo Server stopped. Exit code: %CODE%
echo If the browser did not open, check the messages above.
echo.
pause
exit /b %CODE%
