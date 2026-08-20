# Apaga HTTP/3 (QUIC) en el Caddy del servidor. Un comando en vez de cinco.
#
#   .\deploy\arreglar-http3.ps1            aplica el arreglo
#   .\deploy\arreglar-http3.ps1 -Revertir  deja el Caddyfile como estaba
#
# POR QUE EXISTE: el 18/ago/2026 varios usuarios no podian entrar por las
# noches. El servidor estaba impecable (cero 429, cero 5xx, 2 ms de media,
# 2883 pings externos sin un hueco): el fallo ni siquiera llegaba a
# PocketBase. Caddy anunciaba `Alt-Svc: h3=":443"; ma=2592000` -o sea, "usa
# QUIC por UDP durante 30 dias"- y de 3577 conexiones por HTTP/3 murieron 1587
# con errores de red (44%), contra CERO de 2726 por HTTP/2 sobre TCP. Las redes
# de casa mexicanas estrangulan UDP en la hora pico; y como la cabecera dura 30
# dias, el navegador seguia insistiendo aunque el usuario cambiara de wifi a
# datos. De ahi el "no importa la red".
#
# No guarda ninguna credencial: la autenticacion va por clave SSH.
param([switch]$Revertir)

$ErrorActionPreference = "Stop"
$raiz = Split-Path -Parent $PSScriptRoot
Set-Location $raiz

$Destino = "root@TU_IP"
$Respaldo = "/etc/caddy/Caddyfile.antes-de-apagar-http3"

# Mismo resolvedor que subir.ps1: un script de deploy no puede romperse porque
# la consola tenga el PATH viejo o sea de 32 bits (ahi System32 se redirige a
# SysWOW64, donde OpenSSH no esta; el System32 real es \Sysnative\).
function Resolver-Herramienta {
  param([string]$Nombre)
  $cmd = Get-Command $Nombre -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { return $cmd.Source }
  $candidatos = @(
    (Join-Path $env:WINDIR "Sysnative\OpenSSH\$Nombre.exe"),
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
  exit 1
}

if ($Revertir) {
  Write-Host "`nRestaurando el Caddyfile anterior..." -ForegroundColor Cyan
  & $SSH $Destino "test -f $Respaldo && cp $Respaldo /etc/caddy/Caddyfile && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy && echo REVERTIDO"
  if ($LASTEXITCODE -ne 0) { Write-Host "No se pudo revertir; revisa el servidor a mano." -ForegroundColor Red; exit 1 }
  Write-Host "Listo: HTTP/3 vuelve a estar como estaba." -ForegroundColor Green
  exit 0
}

# El respaldo se hace UNA sola vez: si se corre el script dos veces, la segunda
# no debe pisar el original bueno con la version ya modificada.
Write-Host "`n1/4 Respaldando el Caddyfile actual..." -ForegroundColor Cyan
& $SSH $Destino "test -f $Respaldo || cp /etc/caddy/Caddyfile $Respaldo; ls -la $Respaldo"
if ($LASTEXITCODE -ne 0) { Write-Host "No se pudo respaldar; no se toca nada." -ForegroundColor Red; exit 1 }

Write-Host "2/4 Subiendo la configuracion sin HTTP/3..." -ForegroundColor Cyan
& $SCP "deploy\Caddyfile" "${Destino}:/etc/caddy/Caddyfile"
if ($LASTEXITCODE -ne 0) { Write-Host "Fallo la copia; el servidor sigue como estaba." -ForegroundColor Red; exit 1 }

# Validar ANTES de recargar: un Caddyfile invalido con reload deja el sitio
# servido por la config vieja, pero si alguien reinicia despues, se cae.
Write-Host "3/4 Validando y recargando Caddy..." -ForegroundColor Cyan
& $SSH $Destino "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy"
if ($LASTEXITCODE -ne 0) {
  Write-Host "La configuracion no valida o no recargo. Restaurando el respaldo..." -ForegroundColor Red
  & $SSH $Destino "cp $Respaldo /etc/caddy/Caddyfile && systemctl reload caddy"
  exit 1
}

# La prueba de que quedo: ya nadie escucha en UDP 443 y la respuesta ya no
# trae la cabecera alt-svc que pedia QUIC.
Write-Host "4/4 Comprobando..." -ForegroundColor Cyan
$udp = & $SSH $Destino "ss -ulnp 2>/dev/null | grep -c ':443 ' || true"
$alt = & $SSH $Destino "curl -sSI https://subastas.entropy.com.mx/ | grep -ci alt-svc || true"
Write-Host ""
if ("$udp".Trim() -eq "0" -and "$alt".Trim() -eq "0") {
  Write-Host "LISTO: HTTP/3 apagado. Nadie escucha en UDP 443 y ya no se anuncia alt-svc." -ForegroundColor Green
  Write-Host "Los navegadores que traian la cabecera vieja se pasan a TCP en cuanto reintentan." -ForegroundColor DarkGray
} else {
  Write-Host "OJO: quedo a medias (escuchas UDP 443: $udp, cabeceras alt-svc: $alt)." -ForegroundColor Yellow
  Write-Host "Revisa /etc/caddy/Caddyfile en el servidor." -ForegroundColor Yellow
  exit 1
}
