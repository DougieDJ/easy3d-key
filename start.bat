@echo off
rem Double-click to start Easy3D Key on this computer only. It opens in your browser.
rem (start-network.bat uses this file too, to start it for your whole home network.)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed yet.
  echo Opening the download page. Install the LTS version, then start this again.
  start "" https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules\three" (
  echo First run: installing libraries. This can take a minute...
  call npm install --omit=dev
  if errorlevel 1 (
    echo.
    echo Install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

node server.js --open %*
echo.
echo You can close this window now.
pause
