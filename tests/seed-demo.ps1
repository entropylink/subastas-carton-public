# Siembra una demo navegable: moderador + compradores + subastas activas con
# pujas + una en cola por aprobar + config con datos de muestra.
$ErrorActionPreference = "Stop"
$B = "http://127.0.0.1:8090"
$SP = $PSScriptRoot

function PostJson($path, $body, $token) {
  $h = @{}; if ($token) { $h["Authorization"] = $token }
  Invoke-RestMethod -Uri "$B$path" -Method Post -ContentType "application/json" -Body (ConvertTo-Json $body -Depth 8) -Headers $h
}
function Reg($phone, $alias) {
  $s = PostJson "/api/x/otp/solicitar" @{ phone = $phone }
  return PostJson "/api/x/otp/verificar" @{ phone = $phone; code = $s.dev_code; alias = $alias; acepta = $true }
}
function Subasta($token, $titulo, $inicio, $inc, $estado, $horas) {
  $ends = (Get-Date).ToUniversalTime().AddHours($horas).ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
  $out = & curl.exe -s -X POST "$B/api/collections/auctions/records" -H "Authorization: $token" `
    -F "titulo=$titulo" -F "ends_at=$ends" -F "monto_inicio=$inicio" -F "incremento=$inc" `
    -F "estado_carta=$estado" -F "fotos=@$SP\frente.jpg" -F "fotos=@$SP\reverso.jpg"
  return ($out | ConvertFrom-Json)
}

Write-Host "Sembrando demo..." -ForegroundColor Cyan
$mod   = Reg "5550000001" "Francisco"
$diego = Reg "5550000002" "Diego"
$sofia = Reg "5550000003" "Sofia"
$marco = Reg "5550000004" "Marco"

# Config con datos de muestra para que las pantallas se vean completas
PostJson "/api/x/mod/config" @{
  horario_red_rabbit = "Lun-Sab 12:00-20:00"
  soporte_phone = "5551234567"
  clabe_pago = "012180001234567895"
  banco_pago = "BBVA"
  titular_pago = "Entropy"
  canal_url = "https://whatsapp.com/channel/demo"
  base_url = "http://127.0.0.1:8090"
} $mod.token | Out-Null

# Subasta 1: RENIDA (6 pujas -> badge hot) y cierra en ~2h
$a1 = Subasta $mod.token "Charizard Base Set Unlimited" 30 5 "NM" 2
PostJson "/api/x/mod/subastas/$($a1.id)/aprobar" @{ valor_referencia = 620 } $mod.token | Out-Null
foreach ($p in @(@($diego,35),@($sofia,40),@($marco,45),@($diego,50),@($sofia,55),@($marco,60))) {
  PostJson "/api/x/subastas/$($a1.id)/pujar" @{ monto = $p[1] } $p[0].token | Out-Null
}

# Subasta 2: CIERRA PRONTO (~50 min) con 2 pujas
$a2 = Subasta $mod.token "Blastoise Holo 1st Edition" 80 10 "LP" 0.8
PostJson "/api/x/mod/subastas/$($a2.id)/aprobar" @{ valor_referencia = 400 } $mod.token | Out-Null
PostJson "/api/x/subastas/$($a2.id)/pujar" @{ monto = 80 } $diego.token | Out-Null
PostJson "/api/x/subastas/$($a2.id)/pujar" @{ monto = 100 } $marco.token | Out-Null

# Subasta 3: cierra hoy (~6h), 1 puja
$a3 = Subasta $mod.token "Pikachu Illustrator (reprint)" 150 25 "NM" 6
PostJson "/api/x/mod/subastas/$($a3.id)/aprobar" @{ valor_referencia = 900 } $mod.token | Out-Null
PostJson "/api/x/subastas/$($a3.id)/pujar" @{ monto = 150 } $sofia.token | Out-Null

# Subasta 4: sin pujas, cierra en 2 dias
$a4 = Subasta $mod.token "Mewtwo Fossil Holo" 40 5 "MP" 48
PostJson "/api/x/mod/subastas/$($a4.id)/aprobar" @{ valor_referencia = 120 } $mod.token | Out-Null

# Subasta 5: EN COLA (enviada, sin aprobar) -> para ver el panel de moderacion
Subasta $diego.token "Umbreon Gold Star" 200 20 "NM" 24 | Out-Null

Write-Host "Demo lista." -ForegroundColor Green
Write-Host "Moderador (ve el Panel): telefono 5550000001" -ForegroundColor Yellow
Write-Host "Compradores: 5550000002 / 5550000003 / 5550000004" -ForegroundColor Yellow
Write-Host "El codigo OTP aparece en la pantalla de login (modo desarrollo)." -ForegroundColor Yellow
