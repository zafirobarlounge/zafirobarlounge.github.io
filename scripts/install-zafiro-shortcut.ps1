$ErrorActionPreference = 'Stop'

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcherPath = Join-Path $scriptDirectory 'ZAFIRO Bar Lounge.bat'
$iconPath = Join-Path $scriptDirectory 'zafiro-bar-lounge.ico'
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopPath 'ZAFIRO Bar Lounge.lnk'

if (-not (Test-Path -LiteralPath $launcherPath)) {
  throw "No se encontro el lanzador: $launcherPath"
}

if (-not (Test-Path -LiteralPath $iconPath)) {
  throw "No se encontro el icono: $iconPath"
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $launcherPath
$shortcut.WorkingDirectory = $scriptDirectory
$shortcut.IconLocation = "$iconPath,0"
$shortcut.Description = 'ZAFIRO Bar Lounge - Administracion e impresion'
$shortcut.Save()

Write-Host "Acceso directo creado: $shortcutPath"
