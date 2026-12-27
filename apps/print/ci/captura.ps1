# Guarda la pantalla completa en un PNG.
param([string]$Destino)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$imagen = New-Object System.Drawing.Bitmap $b.Width, $b.Height
[System.Drawing.Graphics]::FromImage($imagen).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$imagen.Save($Destino)
