@echo off
setlocal

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-zafiro-shortcut.ps1"
if errorlevel 1 (
  echo.
  echo No fue posible crear el acceso directo de ZAFIRO.
  pause
  exit /b 1
)

echo.
echo El acceso directo "ZAFIRO Bar Lounge" se creo en el escritorio.
pause

endlocal
