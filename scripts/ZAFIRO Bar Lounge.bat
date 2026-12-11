@echo off
setlocal

set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"

if not exist "%CHROME%" (
  echo Google Chrome no se encontro en la ubicacion habitual.
  echo Instala Google Chrome o ajusta la variable CHROME en este archivo.
  pause
  exit /b 1
)

set "ZAFIRO_PROFILE=%LOCALAPPDATA%\ZAFIRO\ChromePOSPrinting"
rem El POS abre el login si hace falta y recupera este parametro al iniciar sesion.
set "ZAFIRO_URL=https://zafirobarlounge.github.io/admin/pos?zafiro-kiosk-printing=1"

rem Perfil aislado de Chrome para ZAFIRO Admin e impresion sin dialogos.
start "ZAFIRO Bar Lounge" "%CHROME%" --user-data-dir="%ZAFIRO_PROFILE%" --kiosk-printing --no-first-run --no-default-browser-check --new-window "%ZAFIRO_URL%"

endlocal
