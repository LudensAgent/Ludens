@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [Ludens Agent] Node.js 22+ is not installed. Please install from https://nodejs.org/
  pause
  exit /b 1
)
if not exist "node_modules" (
  echo [Ludens Agent] Installing dependencies for the first time...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
node scripts\setup.mjs %*
if errorlevel 1 pause
