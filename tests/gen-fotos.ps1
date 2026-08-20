# Genera dos fotos de prueba (frente/reverso) junto a este script.
Add-Type -AssemblyName System.Drawing
foreach ($n in @(@("frente", "#e8930c"), @("reverso", "#1c64d9"))) {
  $bmp = New-Object System.Drawing.Bitmap 600, 800
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.ColorTranslator]::FromHtml($n[1]))
  $font = New-Object System.Drawing.Font "Arial", 40
  $g.DrawString("CARTA " + $n[0].ToUpper(), $font, [System.Drawing.Brushes]::White, 60, 350)
  $g.Dispose()
  $bmp.Save("$PSScriptRoot\$($n[0]).jpg", [System.Drawing.Imaging.ImageFormat]::Jpeg)
  $bmp.Dispose()
}
Write-Host "Fotos generadas en $PSScriptRoot"
