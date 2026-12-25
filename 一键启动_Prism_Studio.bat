@echo off
pushd "%~dp0"
if not exist "out\main\index.js" call npm run build
if exist "public\media" xcopy /Y /D /Q "public\media\*" "out\renderer\media\" >nul 2>&1
if exist "public\audio" xcopy /Y /D /Q "public\audio\*" "out\renderer\audio\" >nul 2>&1
set "RUNTIME_DIR=%LOCALAPPDATA%\PrismStudioRuntime\electron-35"
if not exist "%RUNTIME_DIR%\electron.exe" (
  mkdir "%RUNTIME_DIR%" >nul 2>&1
  xcopy /E /I /Y /Q "node_modules\electron\dist\*" "%RUNTIME_DIR%\" >nul
)
start "" "%RUNTIME_DIR%\electron.exe" .
