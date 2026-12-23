# Prueba el .exe de verdad en la máquina de Actions, con impresoras de mentira.
# Deja en salida\evidencia lo que «salió impreso», los tiempos, la memoria y una captura.
$ErrorActionPreference = 'Stop'
$raiz = Split-Path $PSScriptRoot
$exe = "$raiz\target\release\vendix-print.exe"
$dir = "$raiz\salida\evidencia"
New-Item -ItemType Directory -Force $dir | Out-Null

function Correr($argumentos) {
  $p = Start-Process $exe -ArgumentList $argumentos -PassThru
  if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "La autoprueba no terminó en 3 minutos" }
  $p.ExitCode
}

# Sigue apenas se cumple la condición, en vez de esperar siempre lo mismo.
function Esperar($segundos, $falla, [scriptblock]$condicion) {
  $fin = (Get-Date).AddSeconds($segundos)
  while (-not (& $condicion)) {
    if ((Get-Date) -gt $fin) { throw $falla }
    Start-Sleep -Milliseconds 250
  }
}

# Una de red y dos instaladas en Windows que escriben a un archivo en vez de a papel.
$red = Start-Process python -ArgumentList "`"$PSScriptRoot\impresora_falsa.py`" escuchar 9100 `"$dir\red`"" -PassThru -WindowStyle Hidden
Add-PrinterDriver -Name 'Generic / Text Only'
Add-PrinterPort -Name "$dir\windows-rapida.bin"
Add-Printer -Name 'Prueba rapida' -DriverName 'Generic / Text Only' -PortName "$dir\windows-rapida.bin"
Add-PrinterPort -Name "$dir\windows-diseno.pdf"
Add-Printer -Name 'Prueba diseno' -DriverName 'Microsoft Print To PDF' -PortName "$dir\windows-diseno.pdf"

try {
  $codigo = Correr "--autoprueba `"$dir`" 127.0.0.1:9100 `"rapida=Prueba rapida`" `"diseno=Prueba diseno`""
} finally {
  Stop-Process $red -Force
  if (Test-Path "$dir\reporte.txt") { Get-Content "$dir\reporte.txt" -Encoding utf8 }
  Remove-Item "$dir\impresion" -Recurse -Force -ErrorAction SilentlyContinue
}
if ($codigo -ne 0) { throw "La autoprueba falló con código $codigo" }
python "$PSScriptRoot\impresora_falsa.py" dibujar "$dir\red"
if ($LASTEXITCODE -ne 0) { throw 'Lo que llegó a la impresora de red está mal' }
if ((Get-ChildItem "$dir\red\*.bin").Count -ne 8) { throw 'A la impresora de red debían llegar 8 hojas' }
foreach ($f in 'windows-rapida.bin', 'windows-diseno.pdf') {
  if (-not (Test-Path "$dir\$f") -or (Get-Item "$dir\$f").Length -eq 0) { throw "No se imprimió $f" }
}

# La app de siempre: arranca junto al reloj, se registra en el inicio y abre su ventana
# cuando se ejecuta por segunda vez.
function Memoria {
  $app = Get-Process vendix-print
  $web = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object CommandLine -like '*VendixPrint*'
  $total = ($web | ForEach-Object { (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).PrivateMemorySize64 } | Measure-Object -Sum).Sum
  'app {0:N1} MB, WebView2 {1:N1} MB' -f ($app.PrivateMemorySize64 / 1MB), ($total / 1MB)
}
$app = Start-Process $exe -ArgumentList '--segundo-plano' -PassThru
$clave = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Esperar 15 'No quedó en el inicio de Windows' { (Get-ItemProperty $clave -ErrorAction SilentlyContinue).VendixPrint }
Start-Sleep 2 # que la memoria se estabilice antes de medirla
if ($app.HasExited) { throw 'La app se cerró sola' }
$medidas = @(("Tamaño del .exe: {0:N1} MB" -f ((Get-Item $exe).Length / 1MB)), "Memoria junto al reloj: $(Memoria)")
$inicio = (Get-ItemProperty $clave).VendixPrint
if ($inicio -notlike '*vendix-print.exe*--segundo-plano') { throw "No quedó en el inicio de Windows: $inicio" }

$segunda = Start-Process $exe -PassThru
if (-not $segunda.WaitForExit(10000)) { throw 'La segunda copia no se cerró' }
Esperar 20 'La ventana no abrió' { $app.Refresh(); $app.MainWindowTitle -eq 'Vendix Print' }
Start-Sleep 4 # que termine de dibujarse y de listar impresoras
$medidas += "Memoria con la ventana abierta: $(Memoria)"

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$imagen = New-Object System.Drawing.Bitmap $b.Width, $b.Height
[System.Drawing.Graphics]::FromImage($imagen).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$imagen.Save("$dir\ventana.png")

$app.CloseMainWindow() | Out-Null
Start-Sleep 3
if ($app.HasExited) { throw 'Al cerrar la ventana se cerró la app' }
$medidas += "Memoria tras cerrar la ventana: $(Memoria)"
Stop-Process $app -Force
$medidas | Tee-Object "$dir\medidas.txt"
