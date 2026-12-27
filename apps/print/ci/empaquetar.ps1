# Arma el paquete MSIX sin firmar y comprueba que Windows lo acepta y lo abre.
$ErrorActionPreference = 'Stop'
$raiz = Split-Path $PSScriptRoot
$capa = "$raiz\salida\msix"
New-Item -ItemType Directory -Force $capa | Out-Null
Copy-Item "$raiz\target\release\vendix-print.exe" $capa
Copy-Item "$raiz\msix\Assets" $capa -Recurse -Force
$version = [regex]::Match((Get-Content "$raiz\Cargo.toml" -Raw), '(?m)^version = "([\d.]+)"').Groups[1].Value
(Get-Content "$raiz\msix\AppxManifest.xml" -Raw).Replace('__VERSION__', $version) | Set-Content "$capa\AppxManifest.xml" -Encoding utf8

$makeappx = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\makeappx.exe' | Sort-Object FullName | Select-Object -Last 1
& $makeappx.FullName pack /o /d $capa /p "$raiz\salida\VendixPrint-$version-sin-firmar.msix"
if ($LASTEXITCODE -ne 0) { throw 'No se pudo armar el MSIX' }

# Sin firma no se instala con doble clic; en modo desarrollador Windows sí registra la carpeta.
reg add 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' /t REG_DWORD /f /v AllowDevelopmentWithoutDevLicense /d 1 | Out-Null
Import-Module Appx -UseWindowsPowerShell -WarningAction SilentlyContinue
Add-AppxPackage -Register "$capa\AppxManifest.xml"
$paquete = Get-AppxPackage Vendix.Print.Pruebas
Start-Process "shell:AppsFolder\$($paquete.PackageFamilyName)!App"
$fin = (Get-Date).AddSeconds(20)
do {
  Start-Sleep -Milliseconds 500
  $app = Get-Process vendix-print -ErrorAction SilentlyContinue
} until ($app.MainWindowTitle -or (Get-Date) -gt $fin)
if (-not $app.MainWindowTitle) { throw 'La app instalada como paquete no abrió su ventana' }
"Paquete $($paquete.PackageFullName): abre con ventana «$($app.MainWindowTitle)»" | Tee-Object "$raiz\salida\evidencia\paquete.txt"
Stop-Process $app -Force
Remove-AppxPackage $paquete.PackageFullName
