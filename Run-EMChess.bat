@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ==================================================
echo   EM Chess PC v3.9 — Khoi dong nhanh (tu source)
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Khong tim thay Node.js tren may!
  echo Hay cai Node.js 22+ tai https://nodejs.org hoac tai ban EM-Chess-PC.exe khong can cai Node.js tai GitHub Releases.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/3] Dang cai dat thu vien ^(npm install^)...
  call npm install
  if errorlevel 1 (
    echo [LOI] npm install that bai!
    pause
    exit /b 1
  )
) else (
  echo [1/3] Da co node_modules.
)

if not exist "engine\pikafish.exe" (
  echo [2/3] Chua co pikafish.exe — dang tu dong tai Pikafish + NNUE...
  call npm run setup:engine
  if errorlevel 1 (
    echo [CANH BAO] Tai Pikafish that bai. Ban van co the chon file pikafish.exe thu cong trong app.
  )
) else if not exist "engine\pikafish.nnue" (
  echo [2/3] Chua co pikafish.nnue — dang tu dong tai Pikafish + NNUE...
  call npm run setup:engine
) else (
  echo [2/3] Da co san engine\pikafish.exe va engine\pikafish.nnue.
)

if not exist "dist\main\main.js" (
  echo [3/3] Dang bien dich ma nguon ^(npm run build^)...
  call npm run build
  if errorlevel 1 (
    echo [LOI] Bien dich that bai!
    pause
    exit /b 1
  )
)

echo.
echo Dang mo EM Chess PC...
call npm start
if errorlevel 1 (
  echo.
  echo [LOI] Ung dung da dong voi ma loi %ERRORLEVEL%.
  pause
)
endlocal
