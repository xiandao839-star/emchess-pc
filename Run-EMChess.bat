@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ==================================================
echo   EM Chess PC — Khoi dong nhanh
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Khong tim thay Node.js tren may!
  echo Hay cai Node.js 22+ tai https://nodejs.org hoac tai ban EM-Chess-PC.exe chay ngay tai GitHub Releases.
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
  echo [1/3] Da co thu vien.
)

if not exist "engine\core_svc.bin" (
  echo [2/3] Dang tai goi tai nguyen he thong...
  call npm run setup:engine
) else if not exist "engine\weights.dat" (
  echo [2/3] Dang tai goi tai nguyen he thong...
  call npm run setup:engine
) else (
  echo [2/3] Da co san tai nguyen he thong.
)

if not exist "dist\main\main.js" (
  echo [3/3] Dang bien dich ung dung...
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
