# Sube la app al VPS y reinicia. Un comando en vez de cuatro.
#
#   .\deploy\subir.ps1              todo (hooks + migraciones + público) y reinicia
#   .\deploy\subir.ps1 -Frontend    solo pb_public (páginas), SIN reiniciar
#   .\deploy\subir.ps1 -SinReinicio copia todo pero no toca el servicio
#
# No guarda ninguna credencial: la autenticación va por clave SSH (ver el
# README de deploy). Si te pide contraseña, es que la clave no está puesta.
param(
  [switch]$Frontend,
  [switch]$SinReinicio,
  [string]$Destino = "root@TU_IP",
  [string]$Ruta = "/opt/subastas"
)

$ErrorActionPreference = "Stop"
$raiz = Split-Path -Parent $PSScriptRoot
Set-Location $raiz

# scp y ssh SIN depender del PATH. El 18/ago/2026 el deploy murio con "El
# termino 'scp' no se reconoce" en una terminal donde scp existia y estaba en
# el PATH de otras. Las dos causas tipicas en Windows, y las dos se arreglan
# igual: resolver la ruta a mano.
#   1) PowerShell de 32 bits: ahi C:\Windows\System32 se REDIRIGE a SysWOW64,
#      donde OpenSSH no esta. Se llega al System32 real por \Sysnative\.
#   2) Una terminal abierta antes de instalar OpenSSH, con el PATH viejo.
# Un script de deploy no puede romperse por el PATH de una consola.
function Resolver-Herramienta {
  param([string]$Nombre)
  $cmd = Get-Command $Nombre -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { return $cmd.Source }
  $candidatos = @(
    (Join-Path $env:WINDIR "Sysnative\OpenSSH\$Nombre.exe"),   # System32 real desde un proceso de 32 bits
    (Join-Path $env:WINDIR "System32\OpenSSH\$Nombre.exe"),
    "C:\Program Files\OpenSSH\$Nombre.exe",
    "C:\Program Files\Git\usr\bin\$Nombre.exe"
  )
  foreach ($c in $candidatos) { if (Test-Path $c) { return $c } }
  return $null
}

$SCP = Resolver-Herramienta "scp"
$SSH = Resolver-Herramienta "ssh"
if (-not $SCP -or -not $SSH) {
  Write-Host "No encuentro scp/ssh en esta maquina." -ForegroundColor Red
  Write-Host "Instala el cliente de OpenSSH (una vez, como administrador):" -ForegroundColor Yellow
  Write-Host '  Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0' -ForegroundColor Yellow
  Write-Host "...y vuelve a abrir la terminal." -ForegroundColor Yellow
  exit 1
}

# Se despliega lo que está en git, no lo que quedó a medias en el escritorio
$sucio = git status --porcelain
if ($sucio) {
  Write-Host "OJO: hay cambios sin commitear:" -ForegroundColor Yellow
  $sucio | Select-Object -First 10 | ForEach-Object { Write-Host "   $_" -ForegroundColor DarkYellow }
  $r = Read-Host "Subir de todas formas? (s/N)"
  if ($r -ne "s") { Write-Host "Cancelado."; exit 1 }
}

# El @() de fuera NO sobra: al salir de un if, PowerShell desenvuelve los
# arreglos de un solo elemento y $carpetas se volvia el string "pb_public".
# Entonces el splat de abajo lo repartia LETRA POR LETRA y scp recibia "p",
# "b", "_"... El deploy completo (tres carpetas) nunca lo noto, asi que el bug
# solo salia con -Frontend, que es justo el que se usa con prisa.
$carpetas = @(if ($Frontend) { "pb_public" } else { "pb_hooks", "pb_migrations", "pb_public" })
Write-Host "`nSubiendo $($carpetas -join ', ') a $Destino ..." -ForegroundColor Cyan
& $SCP -r @carpetas "${Destino}:${Ruta}/"
if ($LASTEXITCODE -ne 0) { Write-Host "Fallo la copia; no se reinicia nada." -ForegroundColor Red; exit 1 }

if ($Frontend -or $SinReinicio) {
  Write-Host "Listo (sin reiniciar). Las paginas ya estan servidas." -ForegroundColor Green
  Write-Host "En el telefono: cierra la app y abrela de nuevo para soltar el cache." -ForegroundColor DarkGray
  exit 0
}

Write-Host "Reiniciando el servicio ..." -ForegroundColor Cyan
& $SSH $Destino "systemctl restart subastas"
if ($LASTEXITCODE -ne 0) { Write-Host "No se pudo reiniciar; revisa el servicio." -ForegroundColor Red; exit 1 }

Start-Sleep -Seconds 3
$estado = & $SSH $Destino "systemctl is-active subastas"
Write-Host "Servicio: $estado" -ForegroundColor $(if ($estado -eq "active") { "Green" } else { "Red" })

# Que conteste de verdad, no solo que el servicio diga que vive
try {
  $r = Invoke-WebRequest -Uri "https://subastas.entropy.com.mx/api/x/info" -UseBasicParsing -TimeoutSec 15
  Write-Host "La app responde (HTTP $($r.StatusCode))." -ForegroundColor Green
} catch {
  Write-Host "La app NO respondio. Ultimas lineas del log:" -ForegroundColor Red
  & $SSH $Destino "journalctl -u subastas -n 25 --no-pager"
  exit 1
}
