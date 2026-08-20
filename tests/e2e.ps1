# E2E de la app de subastas por API. Requiere:
#  - servidor corriendo en http://127.0.0.1:8090 con BASE LIMPIA (o de pruebas)
#  - config.dev_mode = true (default de la migracion)
#  - fotos de prueba: correr .\gen-fotos.ps1 primero
# Cubre: registro OTP, envio/aprobacion, pujas + anti-snipe, cierre por cron,
# carton->pago->codigo->entrega->payout, 2a oportunidad, impago + garantia,
# prorroga, re-listado, reglas de acceso, pausa y webhook de soporte. ~10 min.

$ErrorActionPreference = "Stop"
# Se puede apuntar a otra instancia (util para correr la suite sin tumbar el
# servidor de 8090 que este ocupado en otra cosa):
#   $env:SUBASTAS_E2E_BASE = "http://127.0.0.1:8091"
$B = if ($env:SUBASTAS_E2E_BASE) { $env:SUBASTAS_E2E_BASE } else { "http://127.0.0.1:8090" }
$SP = $PSScriptRoot
$fallos = 0

function Check($nombre, $cond) {
  if ($cond) { Write-Host "  OK  $nombre" -ForegroundColor Green }
  else { Write-Host "  FALLO $nombre" -ForegroundColor Red; $script:fallos++ }
}
function Req($method, $path, $body, $token) {
  $h = @{}; if ($token) { $h["Authorization"] = $token }
  try {
    if ($null -ne $body) {
      # El cuerpo va en bytes UTF-8 a proposito: con -Body <string> y sin
      # charset, PowerShell 5.1 lo manda en ANSI y cualquier acento o comilla
      # curva llega roto al servidor. Eso hacia fallar una prueba de nombres
      # de cartas por una razon que no tenia nada que ver con la app.
      $json = ConvertTo-Json $body -Depth 10
      return Invoke-RestMethod -Uri "$B$path" -Method $method -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($json)) -Headers $h
    }
    return Invoke-RestMethod -Uri "$B$path" -Method $method -Headers $h
  } catch {
    $r = $_.Exception.Response
    if ($null -eq $r) { return [pscustomobject]@{ __error = $true; status = -1; message = $_.Exception.Message } }
    $msg = ""
    try {
      # Invoke-RestMethod ya leyo el stream del error: sin rebobinarlo,
      # ReadToEnd devuelve vacio y cualquier assert sobre el mensaje miente.
      $st = $r.GetResponseStream()
      if ($st.CanSeek) { $st.Position = 0 }
      $sr = New-Object IO.StreamReader($st, [Text.Encoding]::UTF8)
      $msg = try { (($sr.ReadToEnd()) | ConvertFrom-Json).message } catch { "" }
    } catch { }
    return [pscustomobject]@{ __error = $true; status = [int]$r.StatusCode; message = $msg }
  }
}
function Reg($phone, $alias) {
  $s = Req Post "/api/x/otp/solicitar" @{ phone = $phone }
  return Req Post "/api/x/otp/verificar" @{ phone = $phone; code = $s.dev_code; alias = $alias; acepta = $true }
}
function CrearSubasta($token, $titulo, $inicio, $inc, $zona) {
  $ends = (Get-Date).ToUniversalTime().AddHours(2).ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
  $extra = @()
  if ($zona) { $extra += "-F"; $extra += "zona=$zona" }
  $out = & curl.exe -s -X POST "$B/api/collections/auctions/records" `
    -H "Authorization: $token" `
    -F "titulo=$titulo" -F "ends_at=$ends" -F "monto_inicio=$inicio" -F "incremento=$inc" `
    -F "estado_carta=NM" -F "fotos=@$SP\frente.jpg" -F "fotos=@$SP\reverso.jpg" @extra
  return ($out | ConvertFrom-Json)
}
function EsperarStatus($tabla, $id, $status, $maxSeg, $token) {
  $r = $null
  for ($i = 0; $i -lt [int]($maxSeg / 5); $i++) {
    $r = Req Get "/api/collections/$tabla/records/$id" $null $token
    if ($r.status -eq $status) { return $r }
    Start-Sleep -Seconds 5
  }
  return $r
}

Write-Host "== 0. Choques de nombres entre app.js y las paginas =="
# app.js y el <script> de cada pagina comparten ambito global: dos `let`
# iguales son un SyntaxError y la pagina entera deja de ejecutarse (paso en
# produccion: la portada sin una sola subasta y sin error visible). Validar
# cada archivo por separado no lo detecta nunca; hay que mirarlos juntos.
$gl = & node "$PSScriptRoot\globales.js" 2>&1
Check "ninguna pagina choca con app.js" ($LASTEXITCODE -eq 0)
if ($LASTEXITCODE -ne 0) { $gl | ForEach-Object { Write-Host "     $_" -ForegroundColor DarkGray } }

Write-Host "== 1. Registro OTP (el primer usuario de una base limpia es moderador) =="
$mod = Reg "5550000001" "Francisco"; $vale = Reg "5550000002" "Vale"
$beto = Reg "5550000003" "Beto";     $caro = Reg "5550000004" "Caro"
Check "primer usuario es root (el dueno de la instalacion)" ($mod.record.rol -eq "root")
$s = Req Post "/api/x/otp/solicitar" @{ phone = "5550000009" }
$bad = Req Post "/api/x/otp/verificar" @{ phone = "5550000009"; code = "000000"; acepta = $true }
Check "OTP incorrecto rechazado" ($bad.status -eq 400)
$s = Req Post "/api/x/otp/solicitar" @{ phone = "5550000008" }
$sinAcepta = Req Post "/api/x/otp/verificar" @{ phone = "5550000008"; code = $s.dev_code }
Check "registro sin aceptar reglas rechazado" ($sinAcepta.status -eq 400)
Check "constancia de aceptacion guardada" (-not [string]::IsNullOrEmpty($mod.record.acepto_at) -and $mod.record.acepto_version -ne "")
# El indice unico de alias (LOWER) tronaba el registro con el 400 generico de
# PocketBase; ahora debe decir en cristiano que el alias esta tomado.
$s = Req Post "/api/x/otp/solicitar" @{ phone = "5550000007" }
$aliasDup = Req Post "/api/x/otp/verificar" @{ phone = "5550000007"; code = $s.dev_code; alias = "vale"; acepta = $true }
Check "alias repetido rechazado con mensaje claro (no el 400 generico)" ($aliasDup.status -eq 400 -and $aliasDup.message -match "alias ya lo usa")

Write-Host "== 2. Envio, aprobacion y formato =="
$a1 = CrearSubasta $vale.token "Charizard Base Set Unlimited" 30 5
Check "subasta enviada con campos forzados" ($a1.status -eq "enviada" -and $a1.vendedor -eq $vale.record.id -and $a1.fotos.Count -eq 2)
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 30 } $beto.token
Check "no se puja en subasta no aprobada" ($r.status -eq 400)
$r = Req Post "/api/x/mod/subastas/$($a1.id)/aprobar" @{ valor_referencia = 100 } $beto.token
Check "solo moderacion aprueba" ($r.status -eq 403)
$r = Req Post "/api/x/mod/subastas/$($a1.id)/aprobar" @{ valor_referencia = 100 } $mod.token
Check "aprobada con numero" ($r.numero -gt 0)
Check "formato del anuncio" ($r.texto_formato -match "Monto de Inicio de subasta: 30 pesos")

Write-Host "== 3. Pujas y anti-snipe =="
Req Post "/api/x/dev/vencer" @{ auction = $a1.id; campo = "ends_at"; en_segundos = 150 } $mod.token | Out-Null
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 25 } $beto.token
Check "puja bajo el inicio rechazada" ($r.status -eq 400)
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 33 } $beto.token
Check "puja fuera de la escalera del incremento rechazada" ($r.status -eq 400)
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 30 } $vale.token
Check "el vendedor no puja en lo suyo" ($r.status -eq 403)
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 30 } $beto.token
Check "primera puja valida" ($r.ok -and $r.extendida)
$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 40 } $caro.token
Check "sobrepuja valida" ($r.ok)
$a = Req Get "/api/collections/auctions/records/$($a1.id)"
Check "precio y lider actualizados" ($a.precio_actual -eq 40 -and $a.lider -eq $caro.record.id -and $a.extension_acumulada -gt 0)
$tSup = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'te_superaron'"))" $null $mod.token).items[0]
Check "aviso de sobrepuja al lider desplazado" ($tSup -and $tSup.to_phone -eq "5550000003")
$evPuja = (Req Get "/api/collections/events/records?perPage=1&sort=-created&filter=$([uri]::EscapeDataString("tipo = 'puja'"))" $null $mod.token).items[0]
Check "IP registrada en el evento de puja" ($evPuja -and -not [string]::IsNullOrEmpty($evPuja.data.ip))

Write-Host "== 3b. Incrementos raros: manda la escalera de CADA subasta =="
# inicio 100, incremento 17 -> validas: 100, 117, 134, 151...  (ninguna acaba en 0 o 5)
$ends17 = (Get-Date).ToUniversalTime().AddHours(2).ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$out17 = & curl.exe -s -X POST "$B/api/collections/auctions/records" -H "Authorization: $($vale.token)" `
  -F "titulo=Incremento de 17" -F "ends_at=$ends17" -F "monto_inicio=100" -F "incremento=17" `
  -F "estado_carta=NM" -F "fotos=@$SP\frente.jpg" -F "fotos=@$SP\reverso.jpg"
$a17 = $out17 | ConvertFrom-Json
Req Post "/api/x/mod/subastas/$($a17.id)/aprobar" @{ valor_referencia = 300 } $mod.token | Out-Null
$r = Req Post "/api/x/subastas/$($a17.id)/pujar" @{ monto = 100 } $beto.token
Check "acepta el monto de inicio (100)" ($r.ok)
$r = Req Post "/api/x/subastas/$($a17.id)/pujar" @{ monto = 120 } $caro.token
Check "rechaza 120 (fuera de la escalera de 17)" ($r.status -eq 400)
$r = Req Post "/api/x/subastas/$($a17.id)/pujar" @{ monto = 117 } $caro.token
Check "acepta 117 (100+17, aunque no acabe en 0 ni 5)" ($r.ok -and $r.siguiente_minima -eq 134)
$r = Req Post "/api/x/subastas/$($a17.id)/pujar" @{ monto = 134 } $beto.token
Check "acepta 134 (siguiente de la escalera)" ($r.ok)

Write-Host "== 4. Cierre por cron y flujo feliz completo =="
$a = EsperarStatus "auctions" $a1.id "cerrada" 360
Check "cierre idempotente por cron" ($a.status -eq "cerrada" -and $a.ganador -eq $caro.record.id)
$o = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a1.id)'"))" $null $mod.token).items[0]
Check "orden esperando_carton con desglose" ($o.status -eq "esperando_carton" -and $o.monto_final -eq 40 -and $o.payout_vendedor -eq 36.8)
$oc = Req Get "/api/collections/orders/records/$($o.id)" $null $beto.token
Check "un tercero no ve la orden" ($oc.status -eq 404)
Req Post "/api/x/mod/ordenes/$($o.id)/carton-recibido" @{} $mod.token | Out-Null
$r = Req Post "/api/x/mod/ordenes/$($o.id)/pago-confirmado" @{ metodo = "spei" } $mod.token
Check "pago genera codigo de 6 digitos" ($r.codigo -match "^\d{6}$")
$ent = Req Get "/api/x/mod/entrega/$($r.codigo)" $null $mod.token
Check "entrega agrupada por comprador" ($ent.comprador.alias -eq "Caro" -and $ent.ordenes.Count -ge 1)
Req Post "/api/x/mod/ordenes/$($o.id)/entregado" @{} $mod.token | Out-Null
$p = (Req Get "/api/collections/payouts/records?filter=$([uri]::EscapeDataString("order = '$($o.id)'"))" $null $mod.token).items[0]
Check "payout venta 92% con corte 5/3" ($p.monto -eq 36.8 -and $p.com_moderador -eq 2 -and $p.com_tienda -eq 1.2)
$r = Req Post "/api/x/mod/payouts/$($p.id)/pagado" @{ evidencia = "ref" } $mod.token
Check "payout sin via rechazado" ($r.status -eq 400)
Req Post "/api/x/mod/payouts/$($p.id)/pagado" @{ evidencia = "ref"; via = "spei" } $mod.token | Out-Null
$p = Req Get "/api/collections/payouts/records/$($p.id)" $null $mod.token
Check "payout con via registrada" ($p.status -eq "pagado" -and $p.pagado_via -eq "spei")
# El visor de la caja negra POR ORDEN: nunca funciono en produccion porque el
# filtro llevaba comillas invertidas (sintaxis de SQL, no del parser de
# PocketBase) y el 400 generico no decia nada. La suite solo probaba el visor
# por subasta; este check cierra ese hoyo.
$evOrden = Req Get "/api/x/mod/eventos?order=$($o.id)" $null $mod.token
Check "el historial de una ORDEN responde con sus eventos" ($null -eq $evOrden.__error -and $evOrden.eventos.Count -ge 1)
# La linea de "como entro el dinero y quien lo confirmo" que se pinta en las
# tarjetas de Ordenes. El dato NO esta en la fila (vive en events, que es
# root-only), asi que va por ruta propia; y SI la ve el Red Rabbit, porque es
# quien entrega el carton y necesita saber de donde salio el pago.
$aCob = CrearSubasta $vale.token "Cobro visible" 75 5
Req Post "/api/x/mod/subastas/$($aCob.id)/aprobar" @{ valor_referencia = 200 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aCob.id)/pujar" @{ monto = 75 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aCob.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aCob.id "cerrada" 120 | Out-Null
$oCob = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aCob.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($oCob.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oCob.id)/pago-confirmado" @{ metodo = "efectivo"; monto_recibido = 80 } $mod.token | Out-Null
$cobros = (Req Get "/api/x/mod/cobros" $null $mod.token).cobros
$cob = $cobros.$($oCob.id)
Check "la orden pagada dice como entro el dinero" ($cob.metodo -eq "efectivo" -and -not [string]::IsNullOrEmpty($cob.fecha))
Check "y quien confirmo el pago" ($cob.quien -eq "Francisco" -and -not $cob.sistema)
Check "con el monto real cuando se capturo distinto" ($cob.capturado -and $cob.monto_recibido -eq 80)
Check "un miembro no consulta los cobros" ((Req Get "/api/x/mod/cobros" $null $caro.token).status -eq 403)

$r = Req Post "/api/x/subastas/$($a1.id)/pujar" @{ monto = 100 } $beto.token
Check "no se puja tras el cierre" ($r.status -eq 400)

Write-Host "== 4b. Expediente del dinero (root): quien cobro, como y a donde salio =="
# La evidencia ya existia en events/payouts; lo que faltaba era juntarla. Estos
# checks fijan justo lo que el dueno pidio: de quien a quien, con telefonos,
# efectivo o SPEI, fecha, y QUIEN marco el pago como recibido.
$exp = Req Get "/api/x/mod/expediente?auction=$($a1.id)" $null $mod.token
Check "el expediente sale por subasta" ($exp.subasta.id -eq $a1.id -and $exp.ordenes.Count -ge 1)
$eo = $exp.ordenes[0]
Check "trae al comprador con su telefono" ($eo.comprador.alias -eq "Caro" -and $eo.comprador.phone -eq "5550000004")
Check "y al vendedor con el suyo" ($eo.vendedor.alias -eq "Vale" -and $eo.vendedor.phone -eq "5550000002")
Check "dice QUIEN marco el pago como recibido" ($eo.cobro.quien.alias -eq "Francisco" -and -not $eo.cobro.quien.sistema)
Check "dice si fue efectivo o SPEI, y cuando" ($eo.cobro.metodo -eq "spei" -and -not [string]::IsNullOrEmpty($eo.cobro.fecha))
# Nadie tecleo el monto: el expediente NO debe presumir que se verifico
Check "un monto no capturado no se marca como verificado" ($eo.cobro.monto_capturado -eq $false)
$sal = $eo.salidas | Where-Object { $_.tipo -eq "venta" }
Check "la salida del dinero trae via y quien la marco" (
  $sal.via -eq "spei" -and $sal.status -eq "pagado" -and $sal.quien.alias -eq "Francisco")
Check "y a quien se le pago, con telefono" ($sal.beneficiario.alias -eq "Vale" -and $sal.beneficiario.phone -eq "5550000002")
Check "la cuenta de la tienda viaja en el expediente" ($null -ne $exp.zona -and -not [string]::IsNullOrEmpty($exp.zona.tienda))
Check "la linea de tiempo llega completa y con actor" (
  $eo.linea.Count -ge 4 -and ($eo.linea | Where-Object { $_.tipo -eq "pago_confirmado" }).actor.alias -eq "Francisco")
# El mismo expediente pedido por orden
$exp2 = Req Get "/api/x/mod/expediente?order=$($o.id)" $null $mod.token
Check "el expediente tambien sale por orden" ($exp2.subasta.id -eq $a1.id)
# El @() no es adorno: Where-Object con UN solo resultado devuelve el objeto
# suelto, y .Count sobre un PSCustomObject da vacio en PowerShell 5.1 — la
# prueba fallaba con el endpoint respondiendo bien (verificado a mano).
Check "el buscador del expediente encuentra por alias" (
  @((Req Get "/api/x/mod/expediente/buscar?q=caro" $null $mod.token).resultados | Where-Object { $_.order -eq $o.id }).Count -eq 1)
Check "y por telefono" (
  @((Req Get "/api/x/mod/expediente/buscar?q=5550000004" $null $mod.token).resultados | Where-Object { $_.order -eq $o.id }).Count -eq 1)
Check "un miembro no toca el expediente" ((Req Get "/api/x/mod/expediente?auction=$($a1.id)" $null $caro.token).status -eq 403)

Write-Host "== 5. Segunda oportunidad (regla 13) =="
$a2 = CrearSubasta $vale.token "Blastoise Base Set" 40 5
Req Post "/api/x/mod/subastas/$($a2.id)/aprobar" @{ valor_referencia = 200 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($a2.id)/pujar" @{ monto = 50 } $beto.token | Out-Null
Req Post "/api/x/subastas/$($a2.id)/pujar" @{ monto = 55 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $a2.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $a2.id "cerrada" 120 | Out-Null
$o2 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a2.id)'"))" $null $mod.token).items[0]
$r = Req Post "/api/x/ordenes/$($o2.id)/cancelar-ganador" @{} $caro.token
Check "cancelar mismo dia ofrece al 2o" ($r.resultado -eq "oferta_2do")
$tarea = (Req Get "/api/collections/tasks/records?perPage=5&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'segunda_oportunidad'"))" $null $mod.token).items[0]
$token2 = ([regex]::Match($tarea.texto, "t=([a-z0-9]{24})")).Groups[1].Value
$of = Req Get "/api/x/oferta/$token2"
Check "oferta publica al precio del 2o" ($of.monto -eq 50)
$r = Req Post "/api/x/oferta/$token2/aceptar" @{} $caro.token
Check "solo el 2o postor acepta" ($r.status -eq 403)
$r = Req Post "/api/x/oferta/$token2/aceptar" @{} $beto.token
Check "aceptada crea orden vinculada" ($r.ok -and $r.status -eq "esperando_carton")
$o2b = Req Get "/api/collections/orders/records/$($r.orden)" $null $mod.token
Check "tipo segunda_oportunidad" ($o2b.tipo -eq "segunda_oportunidad" -and $o2b.monto_final -eq 50)

Write-Host "== 6. Impago -> strike/suspension -> garantia (reglas 11 y 12) =="
Req Post "/api/x/mod/ordenes/$($o2b.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/dev/vencer" @{ order = $o2b.id; campo = "pay_deadline"; en_segundos = -60 } $mod.token | Out-Null
$o2b = EsperarStatus "orders" $o2b.id "impago" 120 $mod.token
Check "cron aplica impago" ($o2b.status -eq "impago")
$betoU = Req Get "/api/collections/users/records/$($beto.record.id)" $null $mod.token
Check "strike y suspension al comprador" ($betoU.strikes -eq 1 -and $betoU.estado -eq "suspendido")
$r = Req Post "/api/x/ordenes/$($o2b.id)/elegir-garantia" @{} $vale.token
Check "garantia 92% x min(50, 65% x 200) = 46" ($r.monto -eq 46)
$pg = (Req Get "/api/collections/payouts/records?filter=$([uri]::EscapeDataString("order = '$($o2b.id)'"))" $null $mod.token).items[0]
$r = Req Post "/api/x/mod/payouts/$($pg.id)/pagado" @{ evidencia = "x"; via = "efectivo" } $mod.token
Check "garantia exige registrar pagador" ($r.status -eq 400)
$r = Req Post "/api/x/mod/payouts/$($pg.id)/anular" @{ motivo = "prueba de anulacion" } $mod.token
$o2b = Req Get "/api/collections/orders/records/$($o2b.id)" $null $mod.token
Check "garantia anulada regresa la orden a impago" ($r.ok -and $o2b.status -eq "impago")
$r = Req Post "/api/x/ordenes/$($o2b.id)/elegir-garantia" @{} $mod.token
Check "moderacion re-registra la garantia (impago colgado)" ($r.monto -eq 46)
$pg = (Req Get "/api/collections/payouts/records?filter=$([uri]::EscapeDataString("order = '$($o2b.id)' && status = 'pendiente'"))" $null $mod.token).items[0]
$r = Req Post "/api/x/mod/payouts/$($pg.id)/pagado" @{ pagador = "tienda"; pagador_detalle = "Red Rabbit"; via = "efectivo" } $mod.token
Check "garantia pagada con pagador y via" ($r.ok)

# Esta subasta trae DOS payouts de garantia (uno anulado y su reemplazo
# pagado): sirve para que un payout anulado no herede el "quien lo marco" de su
# reemplazo, porque nunca se marco.
$expDos = Req Get "/api/x/mod/expediente?auction=$($a2.id)" $null $mod.token
Check "una subasta con dos ordenes trae las dos" (@($expDos.ordenes).Count -eq 2)
$oSegunda = $expDos.ordenes | Where-Object { $_.tipo -eq "segunda_oportunidad" }
$gAnulada = $oSegunda.salidas | Where-Object { $_.status -eq "cancelado" }
$gPagada = $oSegunda.salidas | Where-Object { $_.status -eq "pagado" }
Check "el payout anulado no dice que alguien lo marco (nunca se marco)" ($null -eq $gAnulada.quien)
Check "el pagado si, con via y quien lo cubrio" (
  $gPagada.quien.alias -eq "Francisco" -and $gPagada.via -eq "efectivo" -and $gPagada.pagador -eq "tienda")
Check "la evidencia previa sobrevive a la anulacion" ($gAnulada.evidencia -match "anulado")

Write-Host "== 6c. Expediente: dos ordenes de la MISMA subasta no se mezclan =="
# El caso que de verdad rompe: los eventos de las dos ordenes comparten
# `auction`, asi que un filtro "order || auction" le atribuye a la orden
# cancelada el cobro de su hermana. Ojo con probarlo sobre una subasta donde
# NADIE pago: ahi el check pasa por ausencia de datos y certifica justo lo que
# no prueba (asi nacio esta seccion). Aqui la orden de segunda oportunidad SI
# se cobra, en efectivo y con monto capturado.
$g1 = Reg "5550000072" "GanaUno"; $g2 = Reg "5550000073" "GanaDos"
$aMix = CrearSubasta $vale.token "Expediente de dos ordenes" 100 5
Req Post "/api/x/mod/subastas/$($aMix.id)/aprobar" @{ valor_referencia = 300 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aMix.id)/pujar" @{ monto = 100 } $g1.token | Out-Null
Req Post "/api/x/subastas/$($aMix.id)/pujar" @{ monto = 105 } $g2.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aMix.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aMix.id "cerrada" 120 | Out-Null
$oMix1 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aMix.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/ordenes/$($oMix1.id)/cancelar-ganador" @{} $g2.token | Out-Null
$tOf = (Req Get "/api/collections/tasks/records?perPage=5&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'segunda_oportunidad'"))" $null $mod.token).items[0]
$tokMix = ([regex]::Match($tOf.texto, "t=([a-z0-9]{24})")).Groups[1].Value
$rMix = Req Post "/api/x/oferta/$tokMix/aceptar" @{} $g1.token
$oMix2 = Req Get "/api/collections/orders/records/$($rMix.orden)" $null $mod.token
Check "el 2o lugar acepta y nace la orden hermana" ($oMix2.tipo -eq "segunda_oportunidad" -and $oMix2.monto_final -eq 100)
# Solo la HERMANA se cobra, en efectivo y capturando el monto
Req Post "/api/x/mod/ordenes/$($oMix2.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oMix2.id)/pago-confirmado" @{ metodo = "efectivo"; monto_recibido = 100 } $mod.token | Out-Null

$expMix = Req Get "/api/x/mod/expediente?auction=$($aMix.id)" $null $mod.token
$mixCancel = $expMix.ordenes | Where-Object { $_.id -eq $oMix1.id }
$mixSegunda = $expMix.ordenes | Where-Object { $_.id -eq $oMix2.id }
Check "la hermana registra SU cobro (efectivo, con quien lo marco)" (
  $mixSegunda.cobro.metodo -eq "efectivo" -and $mixSegunda.cobro.quien.alias -eq "Francisco" -and $mixSegunda.cobro.monto_capturado)
Check "y la orden cancelada NO se cuelga ese cobro" ($null -eq $mixCancel.cobro)
Check "ni sus eventos aparecen en la linea de la cancelada" (
  @($mixCancel.linea | Where-Object { $_.tipo -eq "pago_confirmado" }).Count -eq 0)
Check "la cancelada si conserva su propia historia" (
  @($mixCancel.linea | Where-Object { $_.tipo -eq "ganador_cancelo_mismo_dia" }).Count -eq 1)
# El monto capturado en EFECTIVO: antes solo se preguntaba en SPEI, justo donde
# no se cuentan billetes.
Check "en efectivo tambien consta que se verifico el monto" ($mixSegunda.cobro.monto_capturado -eq $true)
# La referencia del SPEI no debe caer en orders.notas: la CONTRAPARTE lee esa
# fila por API (la viewRule incluye comprador y vendedor, y enrich solo tapa el
# codigo de recoleccion). Con la clave de rastreo, el monto y la fecha se pide
# el CEP de Banxico, que devuelve nombre y cuenta del ordenante: justo lo que la
# app no reparte entre miembros. Vive solo en el evento, que es root-only.
$aRef = CrearSubasta $vale.token "Clave de rastreo" 60 5
Req Post "/api/x/mod/subastas/$($aRef.id)/aprobar" @{ valor_referencia = 150 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aRef.id)/pujar" @{ monto = 60 } $g1.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aRef.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aRef.id "cerrada" 120 | Out-Null
$oRef = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aRef.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($oRef.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oRef.id)/pago-confirmado" @{ metodo = "spei"; referencia = "CLAVE-RASTREO-XYZ" } $mod.token | Out-Null
$oRefNotas = (Req Get "/api/collections/orders/records/$($oRef.id)" $null $mod.token).notas
Check "la clave de rastreo NO queda en las notas de la orden" ($oRefNotas -notmatch "CLAVE-RASTREO-XYZ")
# Y el vendedor, que lee su propia orden por API, tampoco la ve por ningun lado
$oRefVend = Req Get "/api/collections/orders/records/$($oRef.id)" $null $vale.token
Check "el vendedor no puede leerla desde su orden" (
  ($oRefVend | ConvertTo-Json -Depth 6) -notmatch "CLAVE-RASTREO-XYZ")
$expRef = Req Get "/api/x/mod/expediente?order=$($oRef.id)" $null $mod.token
Check "pero si esta en el expediente del root" ($expRef.ordenes[0].cobro.referencia -eq "CLAVE-RASTREO-XYZ")

Write-Host "== 6b. Carton que no llega: el cron cancela y avisa CON PLANTILLA =="
# Este camino lo dispara el cron de plazos, no una persona: sus dos avisos
# salian como texto libre y morian con 131047 fuera de la ventana de 24 h
# (visto en produccion el 11/ago/2026). Ahora viajan con sus params, listos
# para la plantilla en cuanto este mapeada. La suite nunca habia ejercitado
# este camino: por eso el hueco sobrevivio tanto.
$strikesAntes = (Req Get "/api/collections/users/records/$($vale.record.id)" $null $mod.token).strikes_vendedor
$a6b = CrearSubasta $vale.token "Auras sin carton" 10 5
Req Post "/api/x/mod/subastas/$($a6b.id)/aprobar" @{ valor_referencia = 30 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($a6b.id)/pujar" @{ monto = 10 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $a6b.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $a6b.id "cerrada" 120 $mod.token | Out-Null
$o6b = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a6b.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/dev/vencer" @{ order = $o6b.id; campo = "carton_deadline"; en_segundos = -60 } $mod.token | Out-Null
$o6b = EsperarStatus "orders" $o6b.id "cancelada_por_vendedor" 120 $mod.token
Check "sin carton en el plazo, el cron cancela la orden" ($o6b.status -eq "cancelada_por_vendedor")
$valeU = Req Get "/api/collections/users/records/$($vale.record.id)" $null $mod.token
Check "y el vendedor recibe su strike" ($valeU.strikes_vendedor -eq ($strikesAntes + 1))
$tCan = (Req Get "/api/collections/tasks/records?perPage=5&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'cancelacion_vendedor'"))" $null $mod.token).items[0]
$tStr = (Req Get "/api/collections/tasks/records?perPage=5&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'strike_vendedor'"))" $null $mod.token).items[0]
Check "el aviso al comprador viaja con parametros de plantilla" ($null -ne $tCan -and $tCan.payload.params.Count -eq 2)
Check "y el strike al vendedor tambien" ($null -ne $tStr -and $tStr.payload.params.Count -eq 2)

Write-Host "== 7. Prorroga (regla 9) =="
$a4 = CrearSubasta $vale.token "Pikachu Jungle" 20 5
Req Post "/api/x/mod/subastas/$($a4.id)/aprobar" @{ valor_referencia = 60 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($a4.id)/pujar" @{ monto = 20 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $a4.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $a4.id "cerrada" 120 | Out-Null
$o4 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a4.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($o4.id)/carton-recibido" @{} $mod.token | Out-Null
$r = Req Post "/api/x/ordenes/$($o4.id)/necesito-tiempo" @{} $caro.token
Check "aviso previo del comprador" ($r.ok)
Req Post "/api/x/ordenes/$($o4.id)/necesito-tiempo" @{} $caro.token | Out-Null
$sops = (Req Get "/api/collections/soporte/records?perPage=20&filter=$([uri]::EscapeDataString("texto ~ 'Pikachu'"))" $null $mod.token).items
Check "necesito-tiempo es idempotente (1 solo aviso)" ($sops.Count -eq 1)
$r = Req Post "/api/x/mod/ordenes/$($o4.id)/prorroga" @{} $mod.token
Check "prorroga +7 dias" ($r.ok)
$r = Req Post "/api/x/mod/ordenes/$($o4.id)/prorroga" @{} $mod.token
Check "segunda prorroga rechazada" ($r.status -eq 400)

Write-Host "== 7b. Auto-prorroga: el cron respeta el aviso previo (regla 9) =="
$a6 = CrearSubasta $vale.token "Eevee Promo" 15 5
Req Post "/api/x/mod/subastas/$($a6.id)/aprobar" @{ valor_referencia = 50 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($a6.id)/pujar" @{ monto = 15 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $a6.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $a6.id "cerrada" 120 | Out-Null
$o6 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a6.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($o6.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/ordenes/$($o6.id)/necesito-tiempo" @{} $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ order = $o6.id; campo = "pay_deadline"; en_segundos = -60 } $mod.token | Out-Null
$o6 = $null
for ($i = 0; $i -lt 20; $i++) {
  $o6 = Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($a6.id)'"))" $null $mod.token
  $o6 = $o6.items[0]
  if ($o6.prorroga) { break }
  Start-Sleep -Seconds 5
}
Check "cron otorga prorroga en vez de impago" ($o6.status -eq "pendiente_pago" -and $o6.prorroga -and -not $o6.prorroga_solicitada)
$tarea = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'prorroga_otorgada'"))" $null $mod.token).items[0]
Check "aviso de prorroga con params de plantilla" ($tarea -and $tarea.payload.params.Count -eq 2)

Write-Host "== 7c. Recordatorio manual: el boton del panel =="
# El cron avisa una vez por marca; el boton es para insistir a mano. Reusa las
# plantillas del cron y NO debe comerse las marcas del recordatorio automatico.
$aRec = CrearSubasta $vale.token "Sol Ring recordable" 30 5
Req Post "/api/x/mod/subastas/$($aRec.id)/aprobar" @{ valor_referencia = 90 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aRec.id)/pujar" @{ monto = 30 } $caro.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aRec.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aRec.id "cerrada" 120 | Out-Null
$oRec = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aRec.id)'"))" $null $mod.token).items[0]

$r = Req Post "/api/x/mod/ordenes/$($oRec.id)/recordatorio" @{ modo = "app" } $mod.token
Check "root recuerda el carton desde el bot" ($r.ok)
$tRec = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'recordatorio_carton' && order = '$($oRec.id)'"))" $null $mod.token).items[0]
Check "la task sale con los params de la plantilla del cron" ($null -ne $tRec -and $tRec.payload.params.Count -eq 2)
$oRecFresca = Req Get "/api/collections/orders/records/$($oRec.id)" $null $mod.token
Check "y NO se come la marca del recordatorio automatico" (-not $oRecFresca.recordatorios.c3)

# Moderador no-root: el bot le queda vedado, pero el modo link le arma el texto
$aRecFull = Req Get "/api/collections/auctions/records/$($aRec.id)" $null $mod.token
$modRec = Reg "5550000071" "ModRecor"
Req Post "/api/x/mod/usuarios/$($modRec.record.id)/actualizar" @{ rol = "moderador" } $mod.token | Out-Null
Req Post "/api/x/mod/usuarios/$($modRec.record.id)/actualizar" @{ zonas_moderadas = @($aRecFull.zona) } $mod.token | Out-Null
Check "el bot es solo del root: mod recibe 403" ((Req Post "/api/x/mod/ordenes/$($oRec.id)/recordatorio" @{ modo = "app" } $modRec.token).status -eq 403)
$r = Req Post "/api/x/mod/ordenes/$($oRec.id)/recordatorio" @{ modo = "link" } $modRec.token
Check "pero el modo link le da el texto canonico y el telefono" ($r.ok -and $r.texto -match "Recordatorio" -and $r.phone)

Check "una orden cancelada no tiene nada que recordar" ((Req Post "/api/x/mod/ordenes/$($o6b.id)/recordatorio" @{ modo = "app" } $mod.token).status -eq 400)

Req Post "/api/x/mod/ordenes/$($oRec.id)/carton-recibido" @{} $mod.token | Out-Null
$r = Req Post "/api/x/mod/ordenes/$($oRec.id)/recordatorio" @{ modo = "app" } $mod.token
Check "root recuerda el pago desde el bot" ($r.ok)
$tPag = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'recordatorio_pago' && order = '$($oRec.id)'"))" $null $mod.token).items[0]
Check "el recordatorio de pago viaja con sus 3 params" ($null -ne $tPag -and $tPag.payload.params.Count -eq 3)
$evs = (Req Get "/api/collections/events/records?perPage=10&filter=$([uri]::EscapeDataString("tipo = 'recordatorio_manual' && order = '$($oRec.id)'"))" $null $mod.token).items
Check "cada recordatorio queda en la caja negra" ($evs.Count -eq 3)

Write-Host "== 8. Re-listado y reglas de acceso =="
$a3 = CrearSubasta $vale.token "Mewtwo Fossil" 25 5
Req Post "/api/x/mod/subastas/$($a3.id)/aprobar" @{ valor_referencia = 80 } $mod.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $a3.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $a3.id "cerrada" 120 | Out-Null
$ends5 = (Get-Date).ToUniversalTime().AddHours(3).ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$r = Req Post "/api/x/subastas/$($a3.id)/relistar" @{ ends_at = $ends5 } $vale.token
$a5 = Req Get "/api/collections/auctions/records/$($r.id)" $null $vale.token
Check "re-listado copia fotos" ($a5.status -eq "enviada" -and $a5.fotos.Count -eq 2)
# Un carton, una subasta viva: la original ya re-listada no se re-lista otra
# vez (el boton quedaba vivo en cada cierre sin venta y se podian publicar
# varias copias del mismo carton). Solo una re-lista CANCELADA la libera.
$rDup = Req Post "/api/x/subastas/$($a3.id)/relistar" @{ ends_at = $ends5 } $vale.token
Check "la original ya re-listada no se re-lista de nuevo" ($rDup.status -eq 400 -and $rDup.message -match "re-list")
Req Post "/api/x/mod/subastas/$($a5.id)/rechazar" @{ nota = "prueba" } $mod.token | Out-Null
$rDup2 = Req Post "/api/x/subastas/$($a3.id)/relistar" @{ ends_at = $ends5 } $vale.token
Check "una re-lista RECHAZADA (aun editable) sigue bloqueando" ($rDup2.status -eq 400)
# "Retirar" borra la re-lista (DELETE del vendedor sobre enviada/rechazada):
# muerta la re-lista, el original queda libre otra vez.
Req Delete "/api/collections/auctions/records/$($a5.id)" $null $vale.token | Out-Null
$rDup3 = Req Post "/api/x/subastas/$($a3.id)/relistar" @{ ends_at = $ends5 } $vale.token
Check "muerta la re-lista, el original se puede re-listar otra vez" ($null -ne $rDup3.id)
# se deja el arbol limpio para las secciones que siguen
if ($rDup3.id) { Req Delete "/api/collections/auctions/records/$($rDup3.id)" $null $vale.token | Out-Null }
$r = Req Patch "/api/collections/users/records/$($beto.record.id)" @{ strikes = 0 } $beto.token
Check "usuario no puede tocar sus strikes" ($r.status -ge 400)
$r = Req Get "/api/x/mod/libro"
Check "libro exige sesion de moderacion" ($r.status -eq 401)

Write-Host "== 9. Pausa (modo vacaciones) =="
$antes = (Req Get "/api/collections/orders/records/$($o4.id)" $null $mod.token).pay_deadline
Req Post "/api/x/mod/pausa" @{ activar = $true; aviso = "prueba" } $mod.token | Out-Null
$out = CrearSubasta $vale.token "EnPausa" 10 5
Check "no se reciben subastas en pausa" ($null -eq $out.id -or $out.id -eq "")
Start-Sleep -Seconds 6
Req Post "/api/x/mod/pausa" @{ activar = $false } $mod.token | Out-Null
$despues = (Req Get "/api/collections/orders/records/$($o4.id)" $null $mod.token).pay_deadline
$d1 = [datetime]::Parse($antes.Replace(" ", "T")); $d2 = [datetime]::Parse($despues.Replace(" ", "T"))
Check "los plazos se recorren al reanudar" (($d2 - $d1).TotalSeconds -ge 5)

Write-Host "== 10. Webhook de soporte =="
# El webhook exige firma o clave SIEMPRE que el login invertido este encendido:
# sin eso, cualquiera confirma el acceso de cualquiera fingiendo el mensaje
# entrante. La suite habla con clave, como Meta.
$WK = "clave-de-prueba-123"
Req Patch "/api/x/mod/config" @{ wa_verify_token = $WK } $mod.token | Out-Null
$json = '{"entry":[{"changes":[{"value":{"contacts":[{"wa_id":"525550000004","profile":{"name":"Caro W"}}],"messages":[{"from":"525550000004","type":"text","text":{"body":"duda de pago"}}]}}]}]}'
Invoke-RestMethod "$B/api/x/wa/webhook?k=$WK" -Method Post -ContentType "application/json" -Body $json | Out-Null
$sop = (Req Get "/api/collections/soporte/records?sort=-created&perPage=1" $null $mod.token).items[0]
Check "entrante cae en bandeja con numero local" ($sop.de_phone -eq "5550000004" -and $sop.texto -eq "duda de pago")

Write-Host "== 10a. Webhook: quien puede hablarle en modo API =="
# Sin App Secret (el dialogo de Meta no siempre deja llegar a el) la puerta se
# abre con la clave en la URL. Sin ninguna de las dos, en modo API no entra.
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "api"; wa_app_secret = ""; wa_verify_token = "clave-de-prueba-123" } $mod.token | Out-Null
$cuerpo = '{"entry":[]}'
function Hook($qs) {
  try {
    $r = Invoke-WebRequest "$B/api/x/wa/webhook$qs" -Method Post -ContentType "application/json" -Body $cuerpo -UseBasicParsing -TimeoutSec 10
    return [int]$r.StatusCode
  } catch { return [int]$_.Exception.Response.StatusCode }
}
Check "en modo API, sin firma ni clave, rechaza" ((Hook "") -eq 403)
Check "una clave equivocada tampoco entra" ((Hook "?k=clave-que-no-es") -eq 403)
Check "con la clave correcta en la URL, entra" ((Hook "?k=clave-de-prueba-123") -eq 200)
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "manual" } $mod.token | Out-Null
# El modo de envio decide como SALEN los mensajes; nunca debio decidir a quien
# se le cree lo que ENTRA. El RUNBOOK manda a modo manual justo cuando se
# pierde la SIM, que es el peor momento para abrir esa puerta.
Check "en modo manual tampoco entra sin clave (login invertido)" ((Hook "") -eq 403)
Check "y con la clave correcta si entra" ((Hook "?k=clave-de-prueba-123") -eq 200)
# Con el login invertido apagado, el webhook es solo bandeja de soporte y no
# hay acceso que robar: ahi el modo manual si puede quedar abierto.
Req Patch "/api/x/mod/config" @{ login_invertido = $false } $mod.token | Out-Null
Check "sin login invertido, el modo manual queda abierto" ((Hook "") -eq 200)
Req Patch "/api/x/mod/config" @{ login_invertido = $true } $mod.token | Out-Null

Write-Host "== 10b. Login invertido (el usuario manda el codigo) =="
# Se apaga dev_mode a proposito: con dev_mode + localhost el flujo cae al
# clasico (para no dejar fuera al primer moderador de una instalacion nueva),
# asi que sin apagarlo esta ruta no se ejercitaria nunca.
Req Patch "/api/x/mod/config" @{ soporte_phone = "5559990000"; dev_mode = $false; login_invertido = $true } $mod.token | Out-Null
$otpFiltro = "/api/collections/tasks/records?perPage=1&filter=$([uri]::EscapeDataString("plantilla = 'otp'"))"
$antesOtp = (Req Get $otpFiltro $null $mod.token).totalItems
$li = Req Post "/api/x/otp/solicitar" @{ phone = "5550000010" }
Check "solicitar responde en modo invertido" ($li.modo -eq "invertido" -and $li.otp_id -and $li.code -match '^\d{6}$')
Check "el enlace apunta al soporte con el codigo dentro" ($li.wa_link -like "https://wa.me/525559990000?text=*" -and $li.wa_link -like "*$($li.code)*")
# Sin plantilla de autenticacion aprobada el saliente rebotaria; encolarlo
# solo llenaria de errores la bandeja del panel.
Check "no se encola ningun WhatsApp saliente" ((Req Get $otpFiltro $null $mod.token).totalItems -eq $antesOtp)

$est = Req Get "/api/x/otp/estado?id=$($li.otp_id)"
Check "sin mensaje, el codigo no esta confirmado" ($est.existe -and -not $est.confirmado)
# Antes de confirmar, estado NO dice si el numero tiene cuenta: si lo dijera,
# cualquiera podria teclear numeros ajenos para enumerar quien esta registrado.
Check "antes de confirmar no revela si hay cuenta" ($est.PSObject.Properties.Name -notcontains "registrado")
$sinConf = Req Post "/api/x/otp/verificar" @{ phone = "5550000010"; code = $li.code; alias = "Diez"; acepta = $true }
Check "codigo correcto pero sin confirmar no entra" ($sinConf.status -eq 400)

function Entrante($de, $texto) {
  $j = @{ entry = @(@{ changes = @(@{ value = @{ messages = @(@{ from = $de; type = "text"; text = @{ body = $texto } }) } }) }) } | ConvertTo-Json -Depth 12 -Compress
  Invoke-RestMethod "$B/api/x/wa/webhook?k=$WK" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($j)) | Out-Null
}
# Igual que Entrante pero SIN autenticar: es el ataque, no el uso normal.
function EntranteSinClave($de, $texto) {
  $j = @{ entry = @(@{ changes = @(@{ value = @{ messages = @(@{ from = $de; type = "text"; text = @{ body = $texto } }) } }) }) } | ConvertTo-Json -Depth 12 -Compress
  try { Invoke-RestMethod "$B/api/x/wa/webhook" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($j)) | Out-Null } catch { }
}
Entrante "525550000010" "hola, una duda"
Check "mensaje sin codigo no confirma nada" (-not (Req Get "/api/x/otp/estado?id=$($li.otp_id)").confirmado)
# El codigo correcto pero desde OTRO numero: es justo lo que el flujo impide,
# reenviarle a la app un codigo que no es tuyo.
Entrante "525550000011" (" Mi codigo de acceso a Subastas de Carton es " + $li.code)
Check "codigo mandado desde otro numero no confirma" (-not (Req Get "/api/x/otp/estado?id=$($li.otp_id)").confirmado)

# El ataque completo: pedir el OTP de alguien (la respuesta lo trae, es el
# diseno del modo invertido) y fingir tu mismo el mensaje entrante que lo
# confirma. Sin autenticar, el webhook no puede abrirle la sesion a nadie.
EntranteSinClave "525550000010" ("Mi codigo de acceso a Subastas de Carton es " + $li.code)
Check "un webhook sin autenticar no confirma un acceso" (-not (Req Get "/api/x/otp/estado?id=$($li.otp_id)").confirmado)
# Y aunque venga firmado por Meta: recortar a los ultimos 10 digitos hacia que
# un numero extranjero que coincidiera de final confirmara el OTP de un
# mexicano. Se exige la lada del pais.
Entrante "445550000010" ("Mi codigo de acceso a Subastas de Carton es " + $li.code)
Check "un numero extranjero con el mismo final no confirma" (-not (Req Get "/api/x/otp/estado?id=$($li.otp_id)").confirmado)

Entrante "525550000010" ("Mi telefono es 5550000010 y mi codigo de acceso a Subastas de Carton es " + $li.code)
$estC = Req Get "/api/x/otp/estado?id=$($li.otp_id)"
Check "codigo desde el numero correcto confirma" ($estC.confirmado)
Check "confirmado y sin cuenta: registrado=false (pide alias y casilla)" ($estC.registrado -eq $false)
$sopLogin = (Req Get "/api/collections/soporte/records?sort=-created&perPage=1" $null $mod.token).items[0]
Check "el mensaje de acceso no ensucia la bandeja" ($sopLogin.de_phone -eq "5550000010" -and $sopLogin.atendido)

$diez = Req Post "/api/x/otp/verificar" @{ phone = "5550000010"; code = $li.code; alias = "Diez"; acepta = $true }
Check "confirmado, ya entra" ($diez.token -and $diez.record.alias -eq "Diez")
Check "al entrar el codigo desaparece" (-not (Req Get "/api/x/otp/estado?id=$($li.otp_id)").existe)

# Segunda entrada del mismo numero: la cuenta ya existe, asi que la pantalla
# no debe pedir ni alias ni casilla — y el servidor debe aceptar sin ellos.
$li2 = Req Post "/api/x/otp/solicitar" @{ phone = "5550000010" }
Entrante "525550000010" ("mi codigo es " + $li2.code)
$est2 = Req Get "/api/x/otp/estado?id=$($li2.otp_id)"
Check "segunda entrada: estado dice registrado" ($est2.confirmado -and $est2.registrado -and -not $est2.falta_aceptar)
$otra = Req Post "/api/x/otp/verificar" @{ phone = "5550000010"; code = $li2.code }
Check "usuario existente entra sin alias ni casilla" ($otra.token -and $otra.record.alias -eq "Diez")
Req Patch "/api/x/mod/config" @{ dev_mode = $true } $mod.token | Out-Null

Write-Host "== 10d. Contrasena opcional (el WhatsApp queda para registro y recuperacion) =="
$r = Req Post "/api/x/mi/password" @{ password = "SuperClave123" }
Check "sin sesion no se define contrasena" ($r.status -eq 401)
$r = Req Post "/api/x/mi/password" @{ password = "corta" } $vale.token
Check "contrasena corta rechazada" ($r.status -eq 400)
$r = Req Post "/api/x/mi/password" @{ password = "SuperClave123" } $vale.token
Check "definir contrasena devuelve token fresco y marca password_propia" ($r.token -and $r.record.password_propia)
# La rotacion de llave mato el token viejo de Vale: de aqui en adelante va el nuevo
$vale = @{ token = $r.token; record = $r.record }
$r = Req Post "/api/collections/users/auth-with-password" @{ identity = "u5550000002@subastas.local"; password = "SuperClave123" }
Check "entrar con telefono + contrasena" ($r.token -and $r.record.alias -eq "Vale")
$r = Req Post "/api/collections/users/auth-with-password" @{ identity = "u5550000002@subastas.local"; password = "NoEsEsta999" }
Check "contrasena equivocada rechazada" ($r.status -ge 400)
$cain = Reg "5550000031" "Cain"
Req Post "/api/x/mi/password" @{ password = "ClaveDeCain1" } $cain.token | Out-Null
Req Post "/api/x/mod/usuarios/$($cain.record.id)/actualizar" @{ estado = "ban" } $mod.token | Out-Null
$r = Req Post "/api/collections/users/auth-with-password" @{ identity = "u5550000031@subastas.local"; password = "ClaveDeCain1" }
Check "baneado no entra ni con contrasena correcta" ($r.status -eq 403)

Write-Host "== 10e. Responder desde el numero oficial + precio de referencia =="
$r = Req Post "/api/x/mod/soporte/$($sop.id)/responder" @{ texto = "hola" } $vale.token
Check "responder soporte es solo de moderacion" ($r.status -eq 403)
$r = Req Post "/api/x/mod/soporte/$($sop.id)/responder" @{ texto = "" } $mod.token
Check "respuesta vacia rechazada" ($r.status -eq 400)
# En modo manual no hay API por la que salir: debe explicarlo, no tronar
$r = Req Post "/api/x/mod/soporte/$($sop.id)/responder" @{ texto = "hola" } $mod.token
Check "sin modo Cloud API lo explica" ($r.status -eq 400 -and $r.message -match "Cloud API")

$r = Req Get "/api/x/mod/precio?q=Black+Lotus" $null $vale.token
Check "precio es solo de moderacion" ($r.status -eq 403)
$r = Req Get "/api/x/mod/precio?q=" $null $mod.token
Check "precio sin nombre rechazado" ($r.status -eq 400)
$r = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('zzzz-carta-que-no-existe-9999'))" $null $mod.token
Check "carta inexistente: encontrado=false sin tronar" ($r.PSObject.Properties.Name -contains "encontrado" -and -not $r.encontrado)
# El caso feliz depende de internet (Scryfall); si responde, valida la conversion
$r = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Lightning Bolt NM'))" $null $mod.token
if ($r.encontrado) {
  $esperado = $r.usd * $r.tipo_cambio
  Check "poda la condicion del titulo y convierte a MXN" ($r.nombre -eq "Lightning Bolt" -and
    $r.mxn -ge [math]::Floor($esperado) -and $r.mxn -le [math]::Ceiling($esperado))
  # El tipo de cambio se refresco solo en esa llamada (open.er-api.com) y
  # dejo sellada la fecha. Como el DISENO tolera una fuente caida (se sigue
  # con el ultimo valor), la prueba tolera lo mismo: sin sello no falla, avisa.
  $cfgTc0 = Req Get "/api/x/mod/config" $null $mod.token
  if (-not [string]::IsNullOrEmpty($cfgTc0.tipo_cambio_at)) {
    Check "tipo de cambio auto-refrescado en rango" ($cfgTc0.tipo_cambio_usd -gt 10 -and $cfgTc0.tipo_cambio_usd -lt 30)
  } else {
    Write-Host "  (la fuente de cambio no respondio en esta corrida; el diseno sigue con el ultimo valor)" -ForegroundColor DarkGray
  }
  # La edicion entre parentesis manda: el mismo nombre vale distinto segun
  # la impresion. Y un parentesis que NO es edicion no debe dejar sin precio.
  $rEd = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Sol Ring (C21)'))" $null $mod.token
  Check "el titulo con edicion cotiza ESA impresion" ($rEd.encontrado -and $rEd.set_code -eq "C21")
  $rFb = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Sol Ring (ZZZZZ) LP'))" $null $mod.token
  Check "un parentesis que no es edicion no rompe el precio" ($rFb.encontrado -and $rFb.nombre -eq "Sol Ring")
  # La condicion suele ir ANTES que la edicion en los titulos reales: si se
  # tomara el primer parentesis, la edicion verdadera se perderia en silencio.
  $rCond = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Sol Ring [NM] (C21)'))" $null $mod.token
  Check "la condicion entre corchetes no se confunde con la edicion" ($rCond.encontrado -and $rCond.set_code -eq "C21")
  # "no foil" dice lo contrario que "foil": no debe cotizar el foil
  $rNoFoil = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Rhystic Study no foil'))" $null $mod.token
  $rFoil = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Rhystic Study FOIL'))" $null $mod.token
  Check "'no foil' no cotiza como foil" (-not $rNoFoil.es_foil -and $rFoil.es_foil)

  # LOTES: el 💎 de una carta no sirve para "Lote de 24 auras". Se pega la
  # lista y la suma sale sola, con lo no reconocido a la vista.
  $listaLote = "Contenido:`n- Sol Ring`n2 Ethereal Armor`nArmadillo Cloak NM`nCarta Que No Existe"
  $rl = Req Post "/api/x/mod/precio-lote" @{ lista = $listaLote } $mod.token
  if ($rl.encontrado) {
    Check "el lote suma sus cartas" ($rl.cartas.Count -eq 3 -and $rl.total_usd -gt 0 -and
      $rl.total_mxn -eq [math]::Round($rl.total_usd * $rl.tipo_cambio))
    $ea = $rl.cartas | Where-Object { $_.nombre -eq "Ethereal Armor" }
    Check "respeta la cantidad de cada carta" ($ea.cantidad -eq 2 -and
      [math]::Abs($ea.subtotal_usd - ($ea.usd * 2)) -lt 0.01)
    Check "avisa de las que no reconocio" ($rl.no_encontradas -contains "Carta Que No Existe" -and
      -not ($rl.no_encontradas -contains "Contenido"))
    # La edicion tambien manda en los lotes
    $rl2 = Req Post "/api/x/mod/precio-lote" @{ lista = "Sol Ring (C21) 263" } $mod.token
    Check "en el lote la edicion tambien manda" ($rl2.cartas[0].set_code -eq "C21")
  } else {
    Write-Host "  (Scryfall no respondio para el lote en esta corrida)" -ForegroundColor DarkGray
  }
  Check "cotizar lotes es solo de moderacion" ((Req Post "/api/x/mod/precio-lote" @{ lista = "Sol Ring" } $vale.token).status -eq 403)
  Check "un lote vacio se rechaza" ((Req Post "/api/x/mod/precio-lote" @{ lista = "   " } $mod.token).status -eq 400)
} else {
  Write-Host "  (sin internet a Scryfall; se omite el caso feliz)" -ForegroundColor DarkGray
}
Req Patch "/api/x/mod/config" @{ tipo_cambio_usd = 20 } $mod.token | Out-Null
Check "tipo de cambio configurable persistido" ((Req Get "/api/x/mod/config" $null $mod.token).tipo_cambio_usd -eq 20)
Req Patch "/api/x/mod/config" @{ tipo_cambio_usd = 18.5 } $mod.token | Out-Null

Write-Host "== 10c. Avisos que se mandan a mano aunque el modo sea API =="
# El del codigo de recoleccion autoriza una entrega: la moderacion lo revisa
# antes de que salga. Se comprueba que el worker lo deje pendiente y que los
# demas sigan su curso.
Req Patch "/api/x/mod/config" @{ wa_manual = "pago_confirmado_codigo,sin_venta" } $mod.token | Out-Null
$cfgM = Req Get "/api/x/mod/config" $null $mod.token
Check "lista de avisos manuales persistida" ($cfgM.wa_manual -eq "pago_confirmado_codigo,sin_venta")
$aMano = ($cfgM.wa_manual -split ",").Trim()
Check "el aviso del codigo esta en la lista" ($aMano -contains "pago_confirmado_codigo")
# El nombre configurado tiene que existir TAL CUAL en la cola: si no coincide,
# el worker no lo excluye y el aviso saldria solo sin que nadie se entere.
$enCola = @((Req Get "/api/collections/tasks/records?perPage=200" $null $mod.token).items | ForEach-Object { $_.plantilla } | Sort-Object -Unique)
Check "el nombre configurado existe tal cual en la cola" ($enCola -contains "pago_confirmado_codigo")
Req Patch "/api/x/mod/config" @{ wa_manual = "pago_confirmado_codigo" } $mod.token | Out-Null

Write-Host "== 11. Estadisticas publicas (Fase 2) =="
$st = Req Get "/api/x/stats"
Check "totales de entregas" ($st.total_entregadas -ge 1 -and $st.total_monto -ge 40)
Check "promedio por condicion" ($st.por_condicion.NM.n -ge 1 -and $st.por_condicion.NM.promedio -gt 0)
# El contador de la portada (activas + cerradas) y lo vendido SOLO al root.
# El detalle importante: el cache de 60 s es uno para todos — si guardara la
# respuesta del dueno, el siguiente anonimo la recibiria tal cual. Por eso lo
# del root se pega por peticion, y aqui se pide dos veces seguidas (misma
# ventana de cache) para probar que no se contamina.
Check "contador de subastas realizadas" ($st.total_subastas -ge 1)
Check "un anonimo NO recibe lo vendido" ($null -eq $st.ventas_total)
$stR = Req Get "/api/x/stats" $null $mod.token
Check "el root si recibe lo vendido" ($stR.ventas_total -ge 40 -and $stR.ventas_n -ge 1)
$st2 = Req Get "/api/x/stats"
Check "y el cache no se lo pega al siguiente anonimo" ($null -eq $st2.ventas_total)
$hv = Req Get "/api/x/vendedor/$($vale.record.id)"
Check "historial del vendedor" ($hv.alias -eq "Vale" -and $hv.entregadas -ge 1 -and $hv.garantias -ge 1)
$hx = Req Get "/api/x/vendedor/no-existe"
Check "vendedor inexistente 404" ($hx.status -eq 404)

# El desplegable de vendedores del filtro de la portada. Existe porque filtrar
# por `vendedor.alias` desde el cliente devuelve CERO a un anonimo (la regla de
# users es del root) y ademas falla en silencio: aqui se resuelve alias -> id y
# el cliente filtra por `vendedor = <id>`, que si es campo de la subasta.
$vend = Req Get "/api/x/vendedores"
Check "un anonimo obtiene los vendedores del filtro" (@($vend.vendedores).Count -ge 1)
$vVale = @($vend.vendedores) | Where-Object { $_.alias -eq "Vale" }
Check "vienen con alias, id y cuantas subastas publicas tiene" (
  $null -ne $vVale -and $vVale.n -ge 1 -and -not [string]::IsNullOrEmpty($vVale.id))
# Lo que NO debe traer: es un filtro, no un directorio de la comunidad
Check "no viaja ningun telefono en la lista" (
  ($vend | ConvertTo-Json -Depth 5) -notmatch "555000")
# Solo quien tiene subastas PUBLICAS: un comprador puro no aparece
Check "un comprador que nunca vendio no sale en la lista" (
  $null -eq (@($vend.vendedores) | Where-Object { $_.id -eq $beto.record.id -and $_.n -eq 0 }))
# Y el filtro que de verdad usa la portada: por id de vendedor sobre cerradas
$fVend = [uri]::EscapeDataString("status = 'cerrada' && vendedor = '$($vale.record.id)'")
$cerrVale = Req Get "/api/collections/auctions/records?perPage=50&filter=$fVend"
Check "un anonimo filtra el historial por vendedor" ($cerrVale.totalItems -ge 1)
# El apostrofo de "Gaea's Cradle" reventaba la busqueda con un 400 seco si el
# texto se concatenaba; el cliente lo manda por pb.filter, que lo escapa.
$fApos = [uri]::EscapeDataString("status = 'cerrada' && titulo ~ 'Gaea\'s'")
$rApos = Req Get "/api/collections/auctions/records?perPage=5&filter=$fApos"
Check "un apostrofo escapado no rompe la busqueda" ($null -eq $rApos.status -or $rApos.status -ne 400)

Write-Host "== 12. Config nueva (B5): tope OTP y plantillas =="
$r = Req Patch "/api/x/mod/config" @{ otp_global_10min = 100; wa_templates = '{"otp":{"name":"otp_login","lang":"es_MX","tipo":"auth"}}' } $mod.token
Check "config acepta tope OTP y plantillas" ($r.ok)
$cfg = Req Get "/api/x/mod/config" $null $mod.token
Check "tope OTP configurable persistido" ($cfg.otp_global_10min -eq 100)
$tarea = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'pago_confirmado_codigo'"))" $null $mod.token).items[0]
# 3 params desde el 15/ago/2026: el aviso dice COMO se pago. Este numero tiene
# que cuadrar con el cuerpo de la plantilla en Meta (deploy\plantillas-whatsapp.ps1)
# o el envio rebota por numero de parametros, como paso con el 131047.
Check "task de codigo lleva params de plantilla" ($tarea -and $tarea.payload.params.Count -eq 3)
Check "y el segundo param dice como se pago" ($tarea.payload.params[1] -match "efectivo|SPEI|recibido")
Check "el texto del aviso tambien lo dice" ($tarea.texto -match "en efectivo|por transferencia")

Write-Host "== 13. Backlog Pronto: abuso, avisos, deshacer, salud =="
$s = Req Post "/api/x/otp/solicitar" @{ phone = "5550000007" }
$r = Req Post "/api/x/otp/verificar" @{ phone = "5550000007"; code = $s.dev_code; alias = "Moderacion"; acepta = $true }
Check "alias reservado rechazado" ($r.status -eq 400)

$toph = Reg "5550000006" "Toph"
$ids = @()
for ($i = 1; $i -le 5; $i++) { $ids += (CrearSubasta $toph.token "Draft $i" 10 5).id }
$sexta = CrearSubasta $toph.token "Draft 6" 10 5
Check "tope de 5 subastas pendientes" ($null -eq $sexta.id -or $sexta.id -eq "")

$r = Req Post "/api/x/mod/subastas/$($ids[0])/rechazar" @{ nota = "fotos borrosas" } $mod.token
$tReg = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'subasta_regresada'"))" $null $mod.token).items[0]
Check "rechazo avisa al vendedor" ($tReg -and $tReg.to_phone -eq "5550000006")
Req Post "/api/x/mod/subastas/$($ids[1])/aprobar" @{ valor_referencia = 40 } $mod.token | Out-Null
$tApr = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'subasta_aprobada'"))" $null $mod.token).items[0]
Check "aprobacion avisa al vendedor" ($tApr -and $tApr.to_phone -eq "5550000006")
Req Post "/api/x/subastas/$($ids[1])/pujar" @{ monto = 10 } $caro.token | Out-Null
$r = Req Post "/api/x/mod/subastas/$($ids[1])/cancelar" @{ motivo = "prueba de emergencia" } $mod.token
$tCanc = (Req Get "/api/collections/tasks/records?perPage=5&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'subasta_cancelada'"))" $null $mod.token).items
Check "cancelar activa avisa a vendedor y postores" ($r.ok -and (@($tCanc | Where-Object { $_.to_phone -eq "5550000006" })).Count -ge 1 -and (@($tCanc | Where-Object { $_.to_phone -eq "5550000004" })).Count -ge 1)

$r = Req Post "/api/x/mod/ordenes/$($o4.id)/pago-confirmado" @{ metodo = "spei"; monto_recibido = 19; nota = "diferencia por soporte" } $mod.token
$o4 = Req Get "/api/collections/orders/records/$($o4.id)" $null $mod.token
Check "monto SPEI distinto queda registrado" ($o4.status -eq "pagada" -and $o4.notas -match "recibido")
$r = Req Post "/api/x/mod/ordenes/$($o4.id)/deshacer-pago" @{ motivo = "boton equivocado" } $mod.token
$o4 = Req Get "/api/collections/orders/records/$($o4.id)" $null $mod.token
$tAnul = (Req Get "/api/collections/tasks/records?perPage=3&sort=-created&filter=$([uri]::EscapeDataString("plantilla = 'codigo_anulado'"))" $null $mod.token).items[0]
Check "deshacer pago revierte y anula el codigo" ($r.ok -and $o4.status -eq "pendiente_pago" -and [string]::IsNullOrEmpty($o4.codigo_recoleccion) -and $null -ne $tAnul)

$salud = Invoke-RestMethod "$B/api/x/salud"
Check "pagina de salud en verde" ($salud -match "salud-ok")

Write-Host "== 13c. Zonas: los cimientos de multi-tienda (fase 1) =="
# Fase 1 = invisible: existe UNA zona, todo cuelga de ella, y los avisos dicen
# el nombre de esa tienda en vez de "Red Rabbit" a secas.
# Vendedores propios: el tope de 5 pendientes por usuario es real y $vale ya
# arrastra las suyas de las secciones anteriores.
$vendZ = Reg "5550000050" "VendeZonas"
$vendZ2 = Reg "5550000051" "VendeZonasDos"
# La coleccion de tiendas guarda CLABE, cuenta, banco y titular: se lee con
# la sesion del dueno. Lo publico (tienda, horario, reglamento) sale por
# /api/x/zonas, que se comprueba mas abajo.
$zonas = (Req Get "/api/collections/zonas/records" $null $mod.token).items
$zonaCasa = $zonas | Where-Object { $_.tienda -eq "Red Rabbit" } | Select-Object -First 1
Check "la zona de casa existe" ($null -ne $zonaCasa)
Check "la zona trae el horario que estaba en Config" (-not [string]::IsNullOrEmpty($zonaCasa.horario))

# Toda subasta nace con zona, aunque el vendedor no la mande
$aZ = CrearSubasta $vendZ.token "Con zona de casa" 20 5
Check "la subasta nace con la zona de casa" ($aZ.zona -eq $zonaCasa.id)

# Las zonas son la base del dinero y de las entregas: solo el root las toca
Check "un miembro no crea zonas" ((Req Post "/api/collections/zonas/records" @{ nombre = "Pirata"; tienda = "X" } $vale.token).status -ge 400)
Check "un miembro no edita la zona" ((Req Patch "/api/collections/zonas/records/$($zonaCasa.id)" @{ tienda = "Mia" } $vale.token).status -ge 400)

# La prueba de fuego: una subasta de OTRA zona debe avisar con SU tienda
$zona2 = Req Post "/api/collections/zonas/records" @{ nombre = "Prueba"; tienda = "Tienda Dos"; horario = "Mar-Dom 12-20"; activa = $true; orden = 9 } $mod.token
Check "el root crea una zona nueva" (-not [string]::IsNullOrEmpty($zona2.id))
Check "subastar en zona nueva pide aceptar su reglamento" ((CrearSubasta $vendZ.token "Sin aceptar" 20 5 $zona2.id).status -eq 428)
Req Post "/api/x/zonas/$($zona2.id)/aceptar" @{} $vendZ.token | Out-Null
$aZ2 = CrearSubasta $vendZ.token "Subasta de la otra tienda" 20 5 $zona2.id
if (-not $aZ2.id) { Write-Host "    (no se creo: $($aZ2 | ConvertTo-Json -Compress -Depth 3))" -ForegroundColor DarkGray }
Check "el vendedor puede mandar su subasta a otra zona" ($aZ2.zona -eq $zona2.id)
$apZ2 = Req Post "/api/x/mod/subastas/$($aZ2.id)/aprobar" @{ valor_referencia = 100 } $mod.token
if (-not $apZ2.ok) { Write-Host "    (no se aprobo: $($apZ2 | ConvertTo-Json -Compress -Depth 3))" -ForegroundColor DarkGray }
Check "la subasta de la otra zona se aprueba" ($apZ2.ok)
Check "una zona inventada se rechaza" ((CrearSubasta $vale.token "Zona falsa" 20 5 "noexisteesta1").status -ge 400)
$zonero = Reg "5550000047" "Zonero"
Check "pujar sin aceptar la zona rebota" ((Req Post "/api/x/subastas/$($aZ2.id)/pujar" @{ monto = 20 } $zonero.token).status -eq 428)
Req Post "/api/x/zonas/$($zona2.id)/aceptar" @{} $zonero.token | Out-Null
$r = Req Post "/api/x/subastas/$($aZ2.id)/pujar" @{ monto = 20 } $zonero.token
Check "y tras aceptar, puja normal" ($null -eq $r.status -or $r.status -lt 400)
Req Post "/api/x/dev/vencer" @{ auction = $aZ2.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aZ2.id "cerrada" 120 | Out-Null
$oZ2 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aZ2.id)'"))" $null $mod.token).items[0]
Check "la orden hereda la zona de su subasta" ($oZ2.zona -eq $zona2.id)
$tareas = (Req Get "/api/collections/tasks/records?perPage=30&filter=$([uri]::EscapeDataString("order = '$($oZ2.id)'"))" $null $mod.token).items
Check "los avisos nombran la tienda de ESA zona" ($null -ne ($tareas | Where-Object { $_.texto -match "Tienda Dos" }))
Check "y ya no dicen Red Rabbit cuando no toca" ($null -eq ($tareas | Where-Object { $_.texto -match "Red Rabbit" }))

Write-Host "== 13b. Dos niveles: root (dueno) vs moderador Red Rabbit =="
$rr = Reg "5550000041" "Rudy"
Req Post "/api/x/mod/usuarios/$($rr.record.id)/actualizar" @{ rol = "moderador" } $mod.token | Out-Null
Check "root asciende a Red Rabbit" ((Req Get "/api/collections/users/records/$($rr.record.id)" $null $mod.token).rol -eq "moderador")
# Con varias tiendas dadas de alta, cual administra NO se adivina: se asigna.
Req Post "/api/x/mod/usuarios/$($rr.record.id)/actualizar" @{ zonas_moderadas = @($zonaCasa.id) } $mod.token | Out-Null

# El Red Rabbit OPERA (es el proposito del rol)...
$aRR = CrearSubasta $vale.token "Aprobada por Red Rabbit" 10 5
$r = Req Post "/api/x/mod/subastas/$($aRR.id)/aprobar" @{ valor_referencia = 40 } $rr.token
Check "Red Rabbit aprueba subastas" ($r.ok)
$sancho = Reg "5550000042" "Sancho"
# Antes el RR aplicaba suspensiones (lo operativo era de ambos). El 11/ago/2026
# el dueno centralizo TODA la edicion de usuarios en el root: el RR ve la
# pagina completa, pero castigar, banear y corregir strikes es del dueno.
$r = Req Post "/api/x/mod/usuarios/$($sancho.record.id)/actualizar" @{ estado = "suspendido"; suspendido_hasta = "2026-12-31 00:00:00.000Z" } $rr.token
Check "RR ya no edita usuarios (la ficha la edita solo el root)" ($r.status -eq 403)
$r = Req Post "/api/x/mod/usuarios/$($sancho.record.id)/actualizar" @{ estado = "suspendido"; suspendido_hasta = "2026-12-31 00:00:00.000Z" } $mod.token
Check "el root si suspende" ($r.ok)
# El ocultamiento del corte interno 5/3 (enrich) reconoce a AMBOS niveles de
# moderacion y sigue tapando al beneficiario. Aqui vivio un bug real: el hook
# comparaba rol === "moderador" literal y el root no veia los cortes.
$filtroV = "/api/collections/payouts/records?perPage=1&filter=$([uri]::EscapeDataString("tipo = 'venta'"))"
Check "Red Rabbit ve el corte interno 5/3" ($null -ne (Req Get $filtroV $null $rr.token).items[0].com_moderador)
Check "root ve el corte interno 5/3" ($null -ne (Req Get $filtroV $null $mod.token).items[0].com_moderador)
Check "el beneficiario NO ve el corte interno" ($null -eq (Req Get $filtroV $null $vale.token).items[0].com_moderador)

# ...pero NO se mete con la app: identidad, config, pausa y borrados son root
Check "RR no cambia roles" ((Req Post "/api/x/mod/usuarios/$($sancho.record.id)/actualizar" @{ rol = "moderador" } $rr.token).status -eq 403)
Check "RR no cambia telefonos (seria robo de cuenta)" ((Req Post "/api/x/mod/usuarios/$($sancho.record.id)/actualizar" @{ phone = "5550009999" } $rr.token).status -eq 403)
Check "RR no lee la Config (ahi viven los tokens)" ((Req Get "/api/x/mod/config" $null $rr.token).status -eq 403)
# El expediente es root PURO, no un recorte de campos: arma la respuesta a mano
# (sin pasar por onRecordEnrich), asi que un solo candado mal puesto filtraria
# telefonos, CLABEs y cortes 5/3 de TODAS las zonas de golpe.
Check "RR no abre el expediente del dinero" ((Req Get "/api/x/mod/expediente?auction=$($aRR.id)" $null $rr.token).status -eq 403)
Check "RR tampoco usa su buscador" ((Req Get "/api/x/mod/expediente/buscar?q=vale" $null $rr.token).status -eq 403)
Check "RR no escribe la Config" ((Req Patch "/api/x/mod/config" @{ nombre_app = "hackeada" } $rr.token).status -eq 403)
Check "RR no pausa la plataforma" ((Req Post "/api/x/mod/pausa" @{ activar = $true } $rr.token).status -eq 403)
Check "RR no borra subastas" ((Req Post "/api/x/mod/subastas/$($aRR.id)/eliminar" @{} $rr.token).status -eq 403)
Check "RR no resetea la app" ((Req Post "/api/x/mod/reset-lanzamiento" @{ confirmar = "BORRAR TODO" } $rr.token).status -eq 403)
Check "RR no anonimiza" ((Req Post "/api/x/mod/usuarios/$($sancho.record.id)/anonimizar" @{} $rr.token).status -eq 403)
# Nadie crea otro root por la API: el valor ni siquiera es asignable
Req Post "/api/x/mod/usuarios/$($sancho.record.id)/actualizar" @{ rol = "root" } $mod.token | Out-Null
Check "ni el root puede fabricar otro root por la API" ((Req Get "/api/collections/users/records/$($sancho.record.id)" $null $mod.token).rol -ne "root")
Req Post "/api/x/mod/usuarios/$($rr.record.id)/actualizar" @{ rol = "miembro" } $mod.token | Out-Null
Check "root degrada de vuelta a miembro" ((Req Get "/api/collections/users/records/$($rr.record.id)" $null $mod.token).rol -eq "miembro")

Write-Host "== 13d. Aislamiento entre zonas (fase 2): cada mod, en su tienda =="
# El moderador de la Zona Dos NO debe ver ni tocar NADA de Cuernavaca. Esta es
# la seccion que no puede fallar: es la promesa que le hacemos a cada tienda.
$modZ2 = Reg "5550000048" "ModDos"
Req Post "/api/x/mod/usuarios/$($modZ2.record.id)/actualizar" @{ rol = "moderador" } $mod.token | Out-Null
Req Post "/api/x/mod/usuarios/$($modZ2.record.id)/actualizar" @{ zonas_moderadas = @($zona2.id) } $mod.token | Out-Null
$modZ2u = Req Get "/api/collections/users/records/$($modZ2.record.id)" $null $mod.token
Check "el root asigna zonas a un moderador" ($modZ2u.zonas_moderadas.Count -eq 1 -and $modZ2u.zonas_moderadas[0] -eq $zona2.id)
Check "un Red Rabbit no se asigna zonas a si mismo" ((Req Post "/api/x/mod/usuarios/$($modZ2.record.id)/actualizar" @{ zonas_moderadas = @($zonaCasa.id, $zona2.id) } $modZ2.token).status -eq 403)

# La bandeja de WhatsApp es del dueño: ahí se ven teléfonos y conversaciones de
# TODAS las zonas, y un mensaje entrante no dice de qué tienda viene.
Check "un Red Rabbit no lee la bandeja de soporte" ((Req Get "/api/collections/soporte/records" $null $modZ2.token).totalItems -eq 0)
Check "un Red Rabbit no lee la cola de mensajes" ((Req Get "/api/collections/tasks/records" $null $modZ2.token).totalItems -eq 0)
$sopId = (Req Get "/api/collections/soporte/records?perPage=1" $null $mod.token).items[0]
if ($sopId) {
  Check "ni responde soporte" ((Req Post "/api/x/mod/soporte/$($sopId.id)/responder" @{ texto = "hola" } $modZ2.token).status -eq 403)
}
Check "el root si lee su bandeja" ((Req Get "/api/collections/tasks/records" $null $mod.token).totalItems -ge 0)

# Una subasta de Cuernavaca, en cola, y una orden viva de Cuernavaca
$aCasa = CrearSubasta $vendZ2.token "Cartón de Cuernavaca" 30 5
$oCasa = (Req Get "/api/collections/orders/records?perPage=1&sort=-created&filter=$([uri]::EscapeDataString("zona='$($zonaCasa.id)'"))" $null $mod.token).items[0]

# 1) No la ve ni por la API estandar (las reglas son el candado real)
$visibles = (Req Get "/api/collections/auctions/records?perPage=200&filter=$([uri]::EscapeDataString("status='enviada'"))" $null $modZ2.token).items
Check "no ve en la cola las subastas de otra zona" ($null -eq ($visibles | Where-Object { $_.id -eq $aCasa.id }))
Check "no ve la subasta de otra zona ni directo" ((Req Get "/api/collections/auctions/records/$($aCasa.id)" $null $modZ2.token).status -eq 404)
if ($oCasa) {
  Check "no ve la orden de otra zona" ((Req Get "/api/collections/orders/records/$($oCasa.id)" $null $modZ2.token).status -eq 404)
}

# 2) Ni operandola por las rutas de moderacion
Check "no aprueba subastas de otra zona" ((Req Post "/api/x/mod/subastas/$($aCasa.id)/aprobar" @{ valor_referencia = 100 } $modZ2.token).status -eq 403)
Check "no regresa subastas de otra zona" ((Req Post "/api/x/mod/subastas/$($aCasa.id)/rechazar" @{ nota = "no" } $modZ2.token).status -eq 403)
if ($oCasa) {
  Check "no marca carton recibido de otra zona" ((Req Post "/api/x/mod/ordenes/$($oCasa.id)/carton-recibido" @{} $modZ2.token).status -eq 403)
  Check "no confirma pagos de otra zona" ((Req Post "/api/x/mod/ordenes/$($oCasa.id)/pago-confirmado" @{ metodo = "spei" } $modZ2.token).status -eq 403)
  Check "no entrega ordenes de otra zona" ((Req Post "/api/x/mod/ordenes/$($oCasa.id)/entregado" @{} $modZ2.token).status -eq 403)
}

# 3) Ni con el codigo de recoleccion en la mano
$oPagada = (Req Get "/api/collections/orders/records?perPage=50&filter=$([uri]::EscapeDataString("status='pagada'"))" $null $mod.token).items | Select-Object -First 1
if ($oPagada -and $oPagada.codigo_recoleccion) {
  Check "el codigo de otra zona no le abre la entrega" ((Req Get "/api/x/mod/entrega/$($oPagada.codigo_recoleccion)" $null $modZ2.token).status -ge 400)
}

# 4) El dinero: su libro es SOLO el de su tienda
$libroCasa = Req Get "/api/x/mod/libro" $null $mod.token
$libroZ2 = Req Get "/api/x/mod/libro" $null $modZ2.token
Check "el libro del root suma todo" ($null -ne $libroCasa.dinero_retenido)
Check "el libro del otro mod no incluye lo de Cuernavaca" ($libroZ2.dinero_retenido -lt $libroCasa.dinero_retenido -or $libroCasa.dinero_retenido -eq 0)

# 5) Y SI opera lo suyo (el encierro no debe volverlo inutil)
$aZ2b = CrearSubasta $vendZ.token "Otra de la Zona Dos" 20 5 $zona2.id
$r = Req Post "/api/x/mod/subastas/$($aZ2b.id)/aprobar" @{ valor_referencia = 80 } $modZ2.token
if (-not $r.ok) { Write-Host "    (motivo: $($r.status) $($r.message))" -ForegroundColor DarkGray }
Check "SI aprueba lo de su propia zona" ($r.ok)

Write-Host "== 13d2. Las fugas que encontro la revision adversarial =="
# Cada uno de estos fue un agujero REAL, reproducido en vivo. Si alguno vuelve,
# aqui se entera antes de llegar a produccion.

# 1) Un miembro NO se hace moderador de una zona por la API estandar
$colado = Reg "5550000052" "Colado"
$r = Req Patch "/api/collections/users/records/$($colado.record.id)" @{ zonas_moderadas = @($zonaCasa.id) } $colado.token
$colR = Req Get "/api/collections/users/records/$($colado.record.id)" $null $mod.token
Check "un miembro no se auto-asigna zonas" (@($colR.zonas_moderadas).Count -eq 0)
Check "y por tanto sigue sin ver ordenes ajenas" ((Req Get "/api/collections/orders/records" $null $colado.token).totalItems -eq 0)

# 2) El vendedor NO muda su subasta de tienda editandola
$aMud = CrearSubasta $vendZ2.token "No me mudes" 20 5
Req Patch "/api/collections/auctions/records/$($aMud.id)" @{ zona = $zona2.id } $vendZ2.token | Out-Null
$aMudR = Req Get "/api/collections/auctions/records/$($aMud.id)" $null $mod.token
Check "editar no mueve la subasta de zona" ($aMudR.zona -eq $zonaCasa.id)

# 3) La agenda de la comunidad no se lista desde otra tienda
Check "un Red Rabbit no lista a toda la comunidad" ((Req Get "/api/collections/users/records?perPage=200" $null $modZ2.token).totalItems -le 1)
Check "ni lee la caja negra completa" ((Req Get "/api/collections/events/records?perPage=200" $null $modZ2.token).totalItems -eq 0)
# pero SI ve el historial de lo suyo, por la ruta que valida zona
$evOk = Req Get "/api/x/mod/eventos?auction=$($aZ2.id)" $null $modZ2.token
Check "y si ve los eventos de SU subasta" ($null -ne $evOk.eventos)
Check "pero no los de otra zona" ((Req Get "/api/x/mod/eventos?auction=$($aMud.id)" $null $modZ2.token).status -eq 403)

# 4) Las salidas del impago son del vendedor o de SU moderacion
$oImp = (Req Get "/api/collections/orders/records?perPage=1&filter=$([uri]::EscapeDataString("status='impago'"))" $null $mod.token).items[0]
if ($oImp) {
  Check "un mod de otra zona no fuerza la garantia" ((Req Post "/api/x/ordenes/$($oImp.id)/elegir-garantia" @{} $modZ2.token).status -eq 403)
}

# 5) El re-listado se queda en su tienda
$aRel = CrearSubasta $vendZ.token "Para relistar" 20 5 $zona2.id
Req Post "/api/x/mod/subastas/$($aRel.id)/aprobar" @{ valor_referencia = 60 } $mod.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aRel.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aRel.id "cerrada" 120 | Out-Null
$rel = Req Post "/api/x/subastas/$($aRel.id)/relistar" @{} $vendZ.token
if ($rel.id -or $rel.subasta) {
  $nuevaId = if ($rel.id) { $rel.id } else { $rel.subasta }
  $relR = Req Get "/api/collections/auctions/records/$nuevaId" $null $mod.token
  Check "el re-listado conserva su tienda" ($relR.zona -eq $zona2.id)
}

# 6) La comision anunciada es la que se cobra. Dar de alta una tienda a medias
# ya ni siquiera se puede (13d3), asi que lo que se comprueba aqui es lo que si
# existe: la Tienda Dos todavia no tiene corte propio y debe anunciar el 8 %
# general, no uno inventado a partir de medio dato.
$zonasPub = (Invoke-RestMethod "$B/api/x/zonas").zonas
$zsPub = $zonasPub | Where-Object { $_.id -eq $zona2.id }
Check "una tienda sin corte propio anuncia el 8 % general" ($zsPub.comision_pct -eq 8)

Write-Host "== 13d3. Alta y baja de tiendas desde el panel (root) =="
# Cada campo de una tienda decide dinero, plazos y donde acaba el carton de
# alguien: el servidor no deja guardarla a medias.
$rMedia = Req Post "/api/collections/zonas/records" @{ nombre = "Media2"; tienda = "T"; activa = $true; com_moderador_pct = 6 } $mod.token
Check "media comision se rechaza, y dice por que" ($rMedia.status -eq 400 -and $rMedia.message -match "completo")
$rCara = Req Post "/api/collections/zonas/records" @{ nombre = "Cara"; tienda = "T"; activa = $true; com_moderador_pct = 40; com_tienda_pct = 30 } $mod.token
Check "un corte absurdo se rechaza, y dice por que" ($rCara.status -eq 400 -and $rCara.message -match "50")
$zOk = Req Post "/api/collections/zonas/records" @{ nombre = "Toluca"; tienda = "Tienda Tres"; activa = $true; orden = 30; com_moderador_pct = 6; com_tienda_pct = 4 } $mod.token
Check "una tienda completa si se da de alta" ($zOk.id -and $zOk.com_moderador_pct -eq 6)
Check "y su serie empieza en su #001" ($zOk.next_numero -eq 1)
Check "el contador no se edita a mano" ((Req Patch "/api/collections/zonas/records/$($zOk.id)" @{ next_numero = 99 } $mod.token).next_numero -eq 1)
Check "un Red Rabbit no da de alta tiendas" ((Req Post "/api/collections/zonas/records" @{ nombre = "Pirata2"; tienda = "X"; activa = $true } $modZ2.token).status -ge 400)
# Apagar se puede; quedarse sin ninguna encendida, no
Check "se apaga una tienda que no es la ultima" ((Req Patch "/api/collections/zonas/records/$($zOk.id)" @{ activa = $false } $mod.token).activa -eq $false)
Req Patch "/api/collections/zonas/records/$($zona2.id)" @{ activa = $false } $mod.token | Out-Null
$r = Req Patch "/api/collections/zonas/records/$($zonaCasa.id)" @{ activa = $false } $mod.token
Check "no se puede apagar la ultima tienda encendida" ($r.status -eq 400 -and $r.message -match "unica tienda|única tienda")
Req Patch "/api/collections/zonas/records/$($zona2.id)" @{ activa = $true } $mod.token | Out-Null
$rDel = Req Delete "/api/collections/zonas/records/$($zona2.id)" $null $mod.token
Check "una tienda con subastas no se borra (se apaga)" ($rDel.status -eq 400 -and $rDel.message -match "desactiva")

Write-Host "== 13e. Reglamento por zona y numeracion/dinero propios (fases 3 y 4) =="
# La zona nueva tiene SUS reglas: la primera vez que alguien puja ahi, la app
# corta con un 428 y le ensena el reglamento en vez de dejarlo pasar de largo.
$zonas3 = (Invoke-RestMethod "$B/api/x/zonas").zonas
Check "la ruta publica de zonas lista las activas" ($zonas3.Count -ge 2)
$zInfo = $zonas3 | Where-Object { $_.id -eq $zona2.id }
Check "cada zona publica su tienda, horario y version" ($zInfo.tienda -eq "Tienda Dos" -and -not [string]::IsNullOrEmpty($zInfo.version))

# Alguien que nunca ha operado en la Zona Dos
$novato = Reg "5550000049" "Novato"
$aZ3 = CrearSubasta $vendZ.token "Para el novato" 20 5 $zona2.id   # ya acepto esa zona arriba
Check "la subasta de prueba se creo" (-not [string]::IsNullOrEmpty($aZ3.id))
Req Post "/api/x/mod/subastas/$($aZ3.id)/aprobar" @{ valor_referencia = 90 } $mod.token | Out-Null
$r = Req Post "/api/x/subastas/$($aZ3.id)/pujar" @{ monto = 20 } $novato.token
Check "pujar en zona nueva pide aceptar su reglamento" ($r.status -eq 428)
Check "y el mensaje nombra la tienda" ($r.message -match "Prueba")
$r = Req Post "/api/x/zonas/$($zona2.id)/aceptar" @{} $novato.token
Check "se acepta el reglamento de esa zona" ($r.ok)
$r = Req Post "/api/x/subastas/$($aZ3.id)/pujar" @{ monto = 20 } $novato.token
Check "y ya puede pujar ahi" ($r.ok -or $r.monto -eq 20)
$mis = Req Get "/api/x/mis-reglamentos" $null $novato.token
Check "la constancia queda en su perfil" (@($mis.reglamentos | Where-Object { $_.zona -eq $zona2.id }).Count -eq 1)
# En SU zona de casa no se le vuelve a pedir (ya acepto al registrarse)
$r = Req Post "/api/x/zonas/$($zonaCasa.id)/aceptar" @{} $novato.token
Check "aceptar dos veces no duplica constancia" ($r.ok -and @((Req Get "/api/x/mis-reglamentos" $null $novato.token).reglamentos | Where-Object { $_.zona -eq $zonaCasa.id }).Count -eq 1)

# FASE 4: cada tienda con su serie. La Zona Dos empezo en #001 aunque
# Cuernavaca lleve varias decenas.
$aZ3r = Req Get "/api/collections/auctions/records/$($aZ3.id)" $null $mod.token
$deCasa = (Req Get "/api/collections/auctions/records?perPage=200&filter=$([uri]::EscapeDataString("zona='$($zonaCasa.id)' && numero>0"))" $null $mod.token).items
$maxCasa = ($deCasa | Measure-Object -Property numero -Maximum).Maximum
Check "la zona nueva lleva su propia numeracion" ($aZ3r.numero -lt $maxCasa -and $aZ3r.numero -ge 1)

# Y su propio corte: se le pone 10+5 y la siguiente venta lo usa
Req Patch "/api/collections/zonas/records/$($zona2.id)" @{ com_moderador_pct = 10; com_tienda_pct = 5 } $mod.token | Out-Null
$aZ4 = CrearSubasta $vendZ.token "Con corte propio" 100 10 $zona2.id
Req Post "/api/x/mod/subastas/$($aZ4.id)/aprobar" @{ valor_referencia = 400 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aZ4.id)/pujar" @{ monto = 100 } $novato.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aZ4.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aZ4.id "cerrada" 120 | Out-Null
$oZ4 = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aZ4.id)'"))" $null $mod.token).items[0]
Check "la comision sale del corte de SU tienda (15%, no 8%)" ($oZ4.comision -eq 15 -and $oZ4.payout_vendedor -eq 85)
Check "y el corte interno se parte 10/5" ($oZ4.com_moderador -eq 10 -and $oZ4.com_tienda -eq 5)
# Y a una tienda que ya opera no se le vacia medio corte de un PATCH: el hook
# de edicion valida igual que el de alta.
$rVacia = Req Patch "/api/collections/zonas/records/$($zona2.id)" @{ com_tienda_pct = 0 } $mod.token
Check "ni se le vacia medio corte a una tienda que ya opera" ($rVacia.status -eq 400 -and $rVacia.message -match "completo")
Check "y el corte que ya tenia sigue intacto" ((Req Get "/api/collections/zonas/records/$($zona2.id)" $null $mod.token).com_tienda_pct -eq 5)

Write-Host "== 13f. Nombres torcidos y valor de referencia editable =="
# Lo que la gente escribe no es lo que tiene el catalogo: falta la coma, falta
# el acento, viene en espanol o trae la edicion pegada en palabras. El endpoint
# de coleccion de Scryfall exige el nombre EXACTO, asi que todo eso caia en "no
# encontrada": el lote se cotizaba de menos y la carta suelta se quedaba sin
# precio. Estas pruebas dependen de internet; sin red se saltan, no fallan.
$rJace = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Jace the Mind Sculptor'))" $null $mod.token
if ($rJace.encontrado -or ($rJace.motivo -notmatch "conexion|conexi")) {
  Check "el nombre sin la coma se reconoce" ($rJace.encontrado -and $rJace.nombre -eq "Jace, the Mind Sculptor")
  $rEsp = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Anillo Solar'))" $null $mod.token
  Check "el nombre en espanol se reconoce" ($rEsp.encontrado -and $rEsp.nombre -eq "Sol Ring")
  $rRuido = Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Tarmogoyf MODERN HORIZONS 2'))" $null $mod.token
  Check "el titulo con la edicion en palabras se reconoce" ($rRuido.encontrado -and $rRuido.nombre -eq "Tarmogoyf")
  Check "y avisa que lo dedujo, con que busco" ($rRuido.interpretado -and $rRuido.consulta -eq "Tarmogoyf")
  # El candado que hace que esto sea seguro: podar palabras NO puede inventar
  # una carta a partir de basura. Sin el, "Lote de" contesta "Depala, Pilot
  # Exemplar" con toda la cara y se aprueba una referencia inventada.
  Check "un lote no resuelve a una carta inventada" (-not (Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Lote de 24 auras'))" $null $mod.token).encontrado)
  Check "ni una carpeta de comunes" (-not (Req Get "/api/x/mod/precio?q=$([uri]::EscapeDataString('Carpeta con 300 comunes'))" $null $mod.token).encontrado)

  $comilla = [char]0x2019
  $lista = "Llanowar Elves x4`nThassa${comilla}s Oracle`nJace the Mind Sculptor`nAncient Tomb (Ultimate Masters)"
  # Esta suite le pega a Scryfall MUCHO mas seguido que un humano y a veces nos
  # frena por ritmo. Eso no es lo que esta prueba vigila: la app lo dice con
  # todas sus letras y pide reintentar, asi que se reintenta —como haria quien
  # lee ese mensaje— y si aun asi nos frena se omite, igual que se hace con la
  # fuente del tipo de cambio. Lo que NUNCA se omite es un nombre que la fuente
  # si contesto y la app no supo leer.
  $frenada = "freno|fren|no respondi|sin conexion|conexi"
  $rLote = Req Post "/api/x/mod/precio-lote" @{ lista = $lista } $mod.token
  for ($i = 1; $i -le 2 -and (($rLote.no_encontradas -join " ") -match $frenada); $i++) {
    Write-Host "     (la fuente nos freno; espera $($i * 15)s y reintenta)" -ForegroundColor DarkGray
    Start-Sleep -Seconds ($i * 15)
    $rLote = Req Post "/api/x/mod/precio-lote" @{ lista = $lista } $mod.token
  }
  if (($rLote.no_encontradas -join " ") -match $frenada) {
    Write-Host "  (Scryfall nos freno toda la corrida; se omiten los 3 checks del lote)" -ForegroundColor DarkGray
  } else {
    if (-not ($rLote.encontrado -and @($rLote.cartas).Count -eq 4)) {
      Write-Host "     (recibido: $(@($rLote.cartas).Count) carta(s); sin cotizar: $($rLote.no_encontradas -join ' | '))" -ForegroundColor DarkGray
    }
    Check "el lote reconoce los cuatro nombres torcidos" ($rLote.encontrado -and @($rLote.cartas).Count -eq 4)
    $elves = @($rLote.cartas | Where-Object { $_.nombre -eq "Llanowar Elves" })[0]
    # La cantidad al final se perdia en silencio: el lote salia cotizado por una
    # sola pieza en vez de cuatro.
    Check "la cantidad escrita al final no se pierde" ($null -ne $elves -and $elves.cantidad -eq 4)
    # El parser arregla la comilla curva, la cantidad al final y la edicion en
    # palabras ANTES del difuso; lo que llega al difuso (la coma que falta) es lo
    # que se marca como deducido, con lo escrito y lo entendido.
    $ded = @($rLote.interpretadas | Where-Object { $_.entendido -eq "Jace, the Mind Sculptor" })
    Check "ensena lo que dedujo, con lo escrito y lo entendido" ($ded.Count -eq 1 -and $ded[0].escrito -eq "Jace the Mind Sculptor")
  }
} else {
  Write-Host "  (Scryfall no respondio en esta corrida; se omiten los checks de nombres)" -ForegroundColor DarkGray
}

# El valor de referencia deja de ser requisito para publicar: no vale la pena
# tener una subasta parada en la cola porque la app no supo leer el nombre.
$vendVR = Reg "5550000060" "VendVR"
$aSinVR = CrearSubasta $vendVR.token "Sol Ring sin referencia" 20 5
$rAp = Req Post "/api/x/mod/subastas/$($aSinVR.id)/aprobar" @{} $mod.token
Check "se publica sin valor de referencia" ($rAp.ok -and $rAp.numero -gt 0)
$aVR = Req Get "/api/collections/auctions/records/$($aSinVR.id)" $null $mod.token
Check "y queda activa con la referencia en cero" ($aVR.valor_referencia -eq 0 -and $aVR.status -eq "activa")
# Omitirlo es una decision; mandar un numero invalido es un dedazo y si se ataja
$aDedazo = CrearSubasta $vendVR.token "Con dedazo" 20 5
Check "un valor negativo se rechaza" ((Req Post "/api/x/mod/subastas/$($aDedazo.id)/aprobar" @{ valor_referencia = -5 } $mod.token).status -eq 400)

# Y se corrige con la subasta ya corriendo
Check "cambiar la referencia es solo de moderacion" ((Req Post "/api/x/mod/subastas/$($aSinVR.id)/valor-referencia" @{ valor_referencia = 500 } $vendVR.token).status -eq 403)
Check "un mod de otra tienda no la toca" ((Req Post "/api/x/mod/subastas/$($aSinVR.id)/valor-referencia" @{ valor_referencia = 900 } $modZ2.token).status -eq 403)
Check "un cero no pasa" ((Req Post "/api/x/mod/subastas/$($aSinVR.id)/valor-referencia" @{ valor_referencia = 0 } $mod.token).status -eq 400)
$rVR = Req Post "/api/x/mod/subastas/$($aSinVR.id)/valor-referencia" @{ valor_referencia = 500; motivo = "el diamante se equivoco de impresion" } $mod.token
Check "la moderacion la fija con la subasta corriendo" ($rVR.ok -and $rVR.valor_referencia -eq 500 -and $rVR.anterior -eq 0)
Check "y queda guardada" ((Req Get "/api/collections/auctions/records/$($aSinVR.id)" $null $mod.token).valor_referencia -eq 500)
Check "el cambio queda en la caja negra" (@((Req Get "/api/collections/events/records?perPage=5&filter=$([uri]::EscapeDataString("tipo = 'valor_referencia_cambiado' && auction = '$($aSinVR.id)'"))" $null $mod.token).items).Count -eq 1)
# En cola todavia no: ahi la referencia se fija al aprobar
$aEnCola = CrearSubasta $vendVR.token "Todavia en cola" 20 5
Check "en cola no se corrige (se fija al aprobar)" ((Req Post "/api/x/mod/subastas/$($aEnCola.id)/valor-referencia" @{ valor_referencia = 100 } $mod.token).status -eq 400)

# Al cerrar sin referencia la fija el remate. Sin esto min(remate, 65% de CERO)
# daba una garantia de CERO: el vendedor entregaba su carton a cambio de nada.
$aCierreVR = CrearSubasta $vendVR.token "Cierra sin referencia" 30 5
Req Post "/api/x/mod/subastas/$($aCierreVR.id)/aprobar" @{} $mod.token | Out-Null
Req Post "/api/x/subastas/$($aCierreVR.id)/pujar" @{ monto = 30 } $novato.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aCierreVR.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aCierreVR.id "cerrada" 120 | Out-Null
$aCierreR = Req Get "/api/collections/auctions/records/$($aCierreVR.id)" $null $mod.token
Check "al cerrar sin referencia, la fija el remate" ($aCierreR.valor_referencia -eq 30)
$rVR2 = Req Post "/api/x/mod/subastas/$($aCierreVR.id)/valor-referencia" @{ valor_referencia = 250 } $mod.token
Check "ya cerrada tambien se corrige" ($rVR2.ok -and $rVR2.valor_referencia -eq 250)

Write-Host "== 13g. Lo que encontro la auditoria (regresiones) =="

# 1) Deshacer un pago dejaba el plazo VENCIDO. Como el pago se confirma con el
# plazo vivo y el problema con el banco aparece dias despues, la orden volvia a
# pendiente_pago con la fecha ya pasada y el cron le aplicaba impago al minuto:
# strike y suspension de un mes a quien SI pago.
$vendD = Reg "5550000052" "VendD"; $compD = Reg "5550000053" "CompD"
$aD = CrearSubasta $vendD.token "Deshacer pago" 40 5
Req Post "/api/x/mod/subastas/$($aD.id)/aprobar" @{ valor_referencia = 100 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aD.id)/pujar" @{ monto = 40 } $compD.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aD.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aD.id "cerrada" 120 | Out-Null
$oD = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aD.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($oD.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oD.id)/pago-confirmado" @{ metodo = "spei" } $mod.token | Out-Null
# pasan los dias mientras la orden esta 'pagada': el plazo vence ahi
Req Post "/api/x/dev/vencer" @{ order = $oD.id; campo = "pay_deadline"; en_segundos = -60 } $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oD.id)/deshacer-pago" @{ motivo = "el banco revirtio el SPEI" } $mod.token | Out-Null
$oDr = Req Get "/api/collections/orders/records/$($oD.id)" $null $mod.token
Check "deshacer pago devuelve la orden a pendiente_pago" ($oDr.status -eq "pendiente_pago")
$pd = [datetime]::Parse($oDr.pay_deadline.Replace(" ", "T"))
Check "y repone el plazo, no lo deja vencido" ($pd -gt (Get-Date).ToUniversalTime().AddDays(1))
# Deshacer BORRA metodo y pagada_at de la fila: es la unica operacion que
# destruye la constancia de como se cobro. El expediente lo lee del EVENTO, asi
# que un pago revertido tiene que seguir contando su historia (con quien lo
# deshizo y por que) — si no, el dinero que si entro y luego se devolvio
# desaparece del papel que se enseña en un reclamo.
$expD = Req Get "/api/x/mod/expediente?order=$($oD.id)" $null $mod.token
$eoD = $expD.ordenes[0]
Check "un pago deshecho sigue constando en el expediente" (
  $eoD.cobro.metodo -eq "spei" -and -not [string]::IsNullOrEmpty($eoD.cobro.fecha) -and $eoD.cobro.deshecho_despues)
Check "y consta quien lo deshizo y por que" (
  @($eoD.deshacer).Count -ge 1 -and @($eoD.deshacer)[0].quien.alias -eq "Francisco" -and @($eoD.deshacer)[0].motivo -match "banco")

# 2) La segunda oportunidad recaia en pujas ANULADAS, y por su monto anulado:
# se le ofrecia a alguien quedarse el carton por una cifra que la moderacion ya
# habia declarado invalida.
$vendS = Reg "5550000054" "VendS"; $bajo = Reg "5550000055" "Bajo"
$medio = Reg "5550000056" "Medio"; $dedazo = Reg "5550000057" "Dedazo"
$aS = CrearSubasta $vendS.token "Segunda con anulada" 40 5
Req Post "/api/x/mod/subastas/$($aS.id)/aprobar" @{ valor_referencia = 300 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aS.id)/pujar" @{ monto = 50 } $bajo.token | Out-Null
Req Post "/api/x/subastas/$($aS.id)/pujar" @{ monto = 100 } $medio.token | Out-Null
Req Post "/api/x/subastas/$($aS.id)/pujar" @{ monto = 3000 } $dedazo.token | Out-Null
$bDedazo = (Req Get "/api/collections/bids/records?perPage=1&sort=-monto&filter=$([uri]::EscapeDataString("auction = '$($aS.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/pujas/$($bDedazo.id)/anular" @{ motivo = "dedazo: 3000 en vez de 300" } $mod.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aS.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aS.id "cerrada" 120 | Out-Null
$oS = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aS.id)'"))" $null $mod.token).items[0]
Check "gana el segundo real, no la puja anulada" ($oS.monto_final -eq 100)
Req Post "/api/x/ordenes/$($oS.id)/cancelar-ganador" @{} $medio.token | Out-Null
$oS2 = Req Get "/api/collections/orders/records/$($oS.id)" $null $mod.token
Check "la 2a oportunidad NO va a la puja anulada" ($oS2.oferta_user -ne $dedazo.record.id -and $oS2.oferta_monto -ne 3000)
Check "va al siguiente postor de verdad" ($oS2.oferta_user -eq $bajo.record.id -and $oS2.oferta_monto -eq 50)

# 3) El WhatsApp y la CLABE de la comunidad se leian con un expand, desde
# cualquier tienda. Cerrar el LISTADO no bastaba: faltaba tapar el campo.
$vAjeno = Req Get "/api/collections/users/records/$($vale.record.id)" $null $modZ2.token
Check "un mod de otra tienda no lee el telefono de un miembro ajeno" ([string]::IsNullOrEmpty($vAjeno.phone))
$vRoot = Req Get "/api/collections/users/records/$($vale.record.id)" $null $mod.token
Check "el dueno si lo lee" ($vRoot.phone -eq "5550000002")
$exp = Req Get "/api/collections/auctions/records?perPage=5&expand=vendedor&filter=$([uri]::EscapeDataString("zona = '$($zonaCasa.id)'"))" $null $modZ2.token
$conTel = @($exp.items | Where-Object { $_.expand -and $_.expand.vendedor -and $_.expand.vendedor.phone })
Check "ni por expand se le cuela un telefono de otra zona" ($conTel.Count -eq 0)
$yo = Req Get "/api/collections/users/records/$($vale.record.id)" $null $vale.token
Check "uno mismo si ve su propio telefono" ($yo.phone -eq "5550000002")

# 4) La coleccion de tiendas era de lectura ANONIMA y ahi viven las cuentas
# bancarias de cada una: CLABE, cuenta, banco y nombre del titular.
$zAnon = Req Get "/api/collections/zonas/records?perPage=5"
Check "las tiendas ya no se listan sin sesion" ($zAnon.status -ge 400 -or @($zAnon.items).Count -eq 0)
Check "un moderador tampoco las lista crudas" (@((Req Get "/api/collections/zonas/records?perPage=5" $null $modZ2.token).items).Count -eq 0)
$pubAnon = (Invoke-RestMethod "$B/api/x/zonas").zonas | Select-Object -First 1
Check "lo publico sigue publico (tienda y horario)" (-not [string]::IsNullOrEmpty($pubAnon.tienda))
Check "pero los datos bancarios no salen sin sesion" ($null -eq $pubAnon.pago)
$pubAuth = (Req Get "/api/x/zonas" $null $vale.token).zonas | Where-Object { $_.id -eq $zonaCasa.id }
Check "con sesion si vienen, para poder pagar" ($null -ne $pubAuth.pago)

# 5) posiciones barria las tres tablas sin filtrar por zona: con un id sacado
# de cualquier subasta publica se veia lo que otra tienda esta por publicar.
$posAjeno = Req Get "/api/x/mod/usuarios/$($vale.record.id)/posiciones" $null $modZ2.token
Check "posiciones no cruza tiendas" (@($posAjeno.vendiendo).Count -eq 0 -and @($posAjeno.ordenes_abiertas).Count -eq 0)
$posRoot = Req Get "/api/x/mod/usuarios/$($vale.record.id)/posiciones" $null $mod.token
Check "y el dueno si ve todo" ($posRoot.PSObject.Properties.Name -contains "vendiendo")

# 6) ARCO no miraba subastas vivas: la subasta cerraba a nombre de un fantasma
# sin telefono y el comprador se comia la cancelacion.
$vendAno = Reg "5550000061" "VendAno"
CrearSubasta $vendAno.token "Viva al anonimizar" 20 5 | Out-Null
$rAno = Req Post "/api/x/mod/usuarios/$($vendAno.record.id)/anonimizar" @{} $mod.token
Check "no se anonimiza a quien tiene subastas vivas" ($rAno.status -eq 400 -and $rAno.message -match "subastas vivas")

# 7) El enlace del anuncio ya no puede ser el numero: cada tienda tiene su
# propia serie y /s/001 apuntaba a la #001 de la tienda de casa.
function Corto($ruta) {
  $r = $null
  try {
    $r = Invoke-WebRequest "$B$ruta" -Method Get -MaximumRedirection 0 -UseBasicParsing -TimeoutSec 10 -ErrorAction SilentlyContinue
  } catch {
    $resp = $_.Exception.Response
    if ($null -ne $resp) { return @{ code = [int]$resp.StatusCode; loc = [string]$resp.Headers["Location"] } }
  }
  if ($null -ne $r) { return @{ code = [int]$r.StatusCode; loc = [string]$r.Headers.Location } }
  return @{ code = 0; loc = "" }
}
$c1 = Corto "/s/$($aD.id)"
Check "el enlace corto por id manda a esa subasta" ($c1.code -eq 302 -and $c1.loc -like "*id=$($aD.id)*")
$c2 = Corto "/s/001"
Check "y los enlaces viejos por numero siguen sirviendo" ($c2.code -eq 302 -and $c2.loc -like "*n=1*")
# El anuncio ya NO usa el atajo /s/: es un salto de mas en el mensaje que mas
# se copia y pega, y WhatsApp puede tropezar armando la vista previa de un
# link que redirige (se ve "roto" aunque el servidor si conteste bien). El
# atajo /s/{id} se queda vivo arriba solo para los links ya pegados en grupos
# viejos.
$aprobada = Req Get "/api/collections/auctions/records/$($aD.id)" $null $mod.token
Check "el anuncio publica el enlace directo, sin pasar por /s/" ($aprobada.texto_formato -match [regex]::Escape("/subasta.html?id=$($aD.id)") -and $aprobada.texto_formato -notmatch [regex]::Escape("/s/$($aD.id)"))

# 8) El deposito previo por 2 strikes se congelaba al enviar: lo que ya estaba
# en la cola se publicaba sin carton aunque el vendedor ya tuviera los strikes.
$vendStr = Reg "5550000058" "VendStrikes"
$aStr = CrearSubasta $vendStr.token "Enviada antes del strike" 20 5
Req Post "/api/x/mod/usuarios/$($vendStr.record.id)/actualizar" @{ strikes_vendedor = 2 } $mod.token | Out-Null
$rStr = Req Post "/api/x/mod/subastas/$($aStr.id)/aprobar" @{ valor_referencia = 100 } $mod.token
Check "el strike nuevo alcanza a lo que ya estaba en cola" ($rStr.status -eq 400 -and $rStr.message -match "deposit")
Req Post "/api/x/mod/subastas/$($aStr.id)/deposito" @{} $mod.token | Out-Null
Check "y con el carton depositado si se publica" ((Req Post "/api/x/mod/subastas/$($aStr.id)/aprobar" @{ valor_referencia = 100 } $mod.token).ok)

Write-Host "== 13h. Cortes del dueno, adjuntos de WhatsApp y acuses de entrega =="

# El numero al que la gente le manda el comprobante NO es el de la Cloud API:
# ese no tiene una app de WhatsApp del otro lado. Son dos telefonos distintos y
# hacen cosas distintas.
Req Patch "/api/x/mod/config" @{ contacto_phone = "5551230000" } $mod.token | Out-Null

# Telefonos NUEVOS: registrar un numero ya usado INICIA SESION con la cuenta
# vieja y se queda con su alias — los checks de 13i buscaban por alias a dos
# usuarios que por esto nunca existieron.
$vendC = Reg "5550000065" "VendCorte"; $compC = Reg "5550000066" "CompCorte"
$aC = CrearSubasta $vendC.token "Corte en efectivo" 100 10
Req Post "/api/x/mod/subastas/$($aC.id)/aprobar" @{ valor_referencia = 400 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aC.id)/pujar" @{ monto = 100 } $compC.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aC.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aC.id "cerrada" 120 | Out-Null
$oC = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aC.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($oC.id)/carton-recibido" @{} $mod.token | Out-Null

# El mensaje de "ya llego tu carton, paga" tiene que decir a donde mandar el
# comprobante. Sin esta linea la gente se lo mandaba al numero de Meta, que es
# el unico que conoce porque es del que recibe los avisos.
$msgPago = (Req Get "/api/collections/tasks/records?perPage=1&sort=-created&filter=$([uri]::EscapeDataString("order = '$($oC.id)' && plantilla = 'carton_recibido_paga'"))" $null $mod.token).items[0]
Check "las instrucciones de pago dicen a donde mandar el comprobante" ($msgPago.texto -match "wa\.me/525551230000")

Req Post "/api/x/mod/ordenes/$($oC.id)/pago-confirmado" @{ metodo = "efectivo" } $mod.token | Out-Null
$antes = (Req Get "/api/x/mod/libro" $null $mod.token).cortes
Req Post "/api/x/mod/ordenes/$($oC.id)/entregado" @{} $mod.token | Out-Null
$conPayout = (Req Get "/api/x/mod/libro" $null $mod.token).cortes
# Un remate de 100 en EFECTIVO deja 5 de moderacion y 3 de tienda, y hasta que
# no se le paga al vendedor son "por liberar", no dinero cobrado.
Check "el corte de una venta en efectivo entra por efectivo, no por SPEI" (
  [math]::Round($conPayout.dueno.por_liberar.efectivo - $antes.dueno.por_liberar.efectivo, 2) -eq 5 -and
  [math]::Round($conPayout.dueno.por_liberar.spei - $antes.dueno.por_liberar.spei, 2) -eq 0 -and
  [math]::Round($conPayout.tienda.por_liberar.efectivo - $antes.tienda.por_liberar.efectivo, 2) -eq 3)

$payC = (Req Get "/api/collections/payouts/records?perPage=1&filter=$([uri]::EscapeDataString("order = '$($oC.id)' && tipo = 'venta'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/payouts/$($payC.id)/pagado" @{ via = "spei" } $mod.token | Out-Null
$cobrado = (Req Get "/api/x/mod/libro" $null $mod.token).cortes
Check "al liquidar al vendedor, el corte pasa de 'por liberar' a cobrado" (
  [math]::Round($cobrado.dueno.cobrado.efectivo - $conPayout.dueno.cobrado.efectivo, 2) -eq 5 -and
  [math]::Round($cobrado.dueno.por_liberar.efectivo - $conPayout.dueno.por_liberar.efectivo, 2) -eq -5)

# --- El libro de movimientos a mano ---
$zC = (Req Get "/api/x/mod/cortes" $null $mod.token).zonas[0].id
$saldo0 = (Req Get "/api/x/mod/cortes" $null $mod.token).resumen
# Una venta de mostrador se reparte con los MISMOS porcentajes que una de la
# app: 5 % y 3 % de 400 son 20 y 12. Eso es el punto de capturarla aqui y no
# en una servilleta.
$mv1 = Req Post "/api/x/mod/cortes" @{ tipo = "venta_externa"; zona = $zC; fecha = "2026-08-08"; concepto = "Venta en mostrador"; base = 400; metodo = "efectivo" } $mod.token
Check "una venta de fuera reparte con los porcentajes de esa tienda" ($mv1.movimiento.com_tienda -eq 12 -and $mv1.movimiento.com_moderador -eq 20)
Req Post "/api/x/mod/cortes" @{ tipo = "liquidacion_tienda"; zona = $zC; fecha = "2026-08-08"; concepto = "Liquidacion del viernes"; monto = 30 } $mod.token | Out-Null
Req Post "/api/x/mod/cortes" @{ tipo = "liquidacion_dueno"; zona = $zC; fecha = "2026-08-08"; concepto = "Lo mio"; monto = 7 } $mod.token | Out-Null
$saldo1 = (Req Get "/api/x/mod/cortes" $null $mod.token).resumen
Check "el saldo suma lo de fuera y resta lo ya liquidado" (
  [math]::Round($saldo1.tienda.saldo - $saldo0.tienda.saldo, 2) -eq -18 -and
  [math]::Round($saldo1.dueno.saldo - $saldo0.dueno.saldo, 2) -eq 13)

# Lo que NO se acepta, porque un renglon mal capturado descuadra el saldo sin
# dejar rastro de por que.
Check "una venta de fuera sin metodo de pago se rechaza" ((Req Post "/api/x/mod/cortes" @{ tipo = "venta_externa"; zona = $zC; concepto = "sin metodo"; base = 100 } $mod.token).status -eq 400)
Check "un ajuste a mano sin motivo se rechaza" ((Req Post "/api/x/mod/cortes" @{ tipo = "ajuste"; zona = $zC; concepto = "mudo"; com_tienda = 5 } $mod.token).status -eq 400)
Check "un ajuste de cero se rechaza" ((Req Post "/api/x/mod/cortes" @{ tipo = "ajuste"; zona = $zC; concepto = "nada"; com_tienda = 0; com_moderador = 0; nota = "x" } $mod.token).status -eq 400)

# Borrar un movimiento devuelve el saldo a donde estaba
$mvs = (Req Get "/api/x/mod/cortes" $null $mod.token).movimientos
$delId = ($mvs | Where-Object { $_.concepto -eq "Venta en mostrador" })[0].id
Invoke-RestMethod -Uri "$B/api/x/mod/cortes/$delId" -Method Delete -Headers @{ Authorization = $mod.token } | Out-Null
$saldo2 = (Req Get "/api/x/mod/cortes" $null $mod.token).resumen
Check "al borrar un movimiento el saldo se recalcula" (
  [math]::Round($saldo2.tienda.saldo - $saldo1.tienda.saldo, 2) -eq -12 -and
  [math]::Round($saldo2.dueno.saldo - $saldo1.dueno.saldo, 2) -eq -20)

# --- El corte es del dueno, no de quien opera la tienda ---
$rr2 = Reg "5550000062" "Nico"
Req Post "/api/x/mod/usuarios/$($rr2.record.id)/actualizar" @{ rol = "moderador"; zonas_moderadas = @($zonaCasa.id) } $mod.token | Out-Null
$rr2 = Req Post "/api/x/otp/verificar" @{ phone = "5550000062"; code = (Req Post "/api/x/otp/solicitar" @{ phone = "5550000062" }).dev_code }
Check "el Red Rabbit no entra al panel de cortes" ((Req Get "/api/x/mod/cortes" $null $rr2.token).status -eq 403)
Check "el Red Rabbit no anota movimientos" ((Req Post "/api/x/mod/cortes" @{ tipo = "ajuste"; concepto = "intento"; com_tienda = 99; nota = "x" } $rr2.token).status -eq 403)
Check "el Red Rabbit no pide el corte del dia" ((Req Post "/api/x/mod/resumen?solo_ver=1" @{} $rr2.token).status -eq 403)
Check "el Red Rabbit no lista el libro de movimientos" ((Req Get "/api/collections/cortes_mov/records" $null $rr2.token).totalItems -eq 0)
# Cuadrar su caja de efectivo SI es su trabajo; saber cuanto se reparte cada
# quien, no. Se recorta en la respuesta, no escondiendo el boton: un moderador
# con curiosidad abre la misma direccion.
$libroRR = Req Get "/api/x/mod/libro" $null $rr2.token
Check "el Red Rabbit ve su corte por metodo pero no el saldo del reparto" (
  $null -ne $libroRR.cortes.tienda.cobrado -and
  $null -eq $libroRR.cortes.tienda.saldo -and $null -eq $libroRR.cortes.dueno.liquidado)

# El resumen NUNCA se encola al numero de la Cloud API: mandarse a si mismo es
# error #100 de Meta, siempre. Una cuenta root usa justo ese numero y la
# primera noche del resumen en produccion se estrello contra esto.
$cfgAntes = (Req Get "/api/x/mod/config" $null $mod.token).soporte_phone
Req Patch "/api/x/mod/config" @{ soporte_phone = "5550000001" } $mod.token | Out-Null
$resPropio = Req Post "/api/x/mod/resumen" @{} $mod.token
Check "el resumen no se manda al propio numero del negocio" ($resPropio.enviados -eq 0)
Req Patch "/api/x/mod/config" @{ soporte_phone = $cfgAntes } $mod.token | Out-Null

# Una reaccion (el pulgar a un aviso) no es una consulta: entra ya atendida,
# si no la bandeja se llena de "[reaction]" que hay que palomear a mano.
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "api"; wa_verify_token = $WK; wa_app_secret = "" } $mod.token | Out-Null
$jReac = @{ entry = @(@{ changes = @(@{ value = @{
  messages = @(@{ from = "525550000064"; id = "wamid.E2E.REAC"; type = "reaction"; reaction = @{ emoji = [char]::ConvertFromUtf32(0x1F44D); message_id = "wamid.X" } })
} }) }) } | ConvertTo-Json -Depth 12 -Compress
Invoke-RestMethod "$B/api/x/wa/webhook?k=$WK" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($jReac)) | Out-Null
$sopReac = (Req Get "/api/collections/soporte/records?perPage=1&sort=-created" $null $mod.token).items[0]
Check "una reaccion entra ya atendida, sin ensuciar la bandeja" ($sopReac.de_phone -eq "5550000064" -and $sopReac.atendido -eq $true)
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "manual" } $mod.token | Out-Null

# --- El corte del dia ---
$res = Req Post "/api/x/mod/resumen?solo_ver=1" @{} $mod.token
Check "el corte del dia trae lo cobrado y los saldos" (
  $res.texto -match "Corte del" -and $res.texto -match "Cobrado hoy" -and
  $res.texto -match "Corte de la tienda sin liquidar" -and $res.enviados -eq 0)
$antesCola = (Req Get "/api/collections/tasks/records?perPage=1&filter=$([uri]::EscapeDataString("plantilla = 'resumen_diario'"))" $null $mod.token).totalItems
Req Post "/api/x/mod/resumen" @{} $mod.token | Out-Null
$despuesCola = (Req Get "/api/collections/tasks/records?perPage=1&filter=$([uri]::EscapeDataString("plantilla = 'resumen_diario'"))" $null $mod.token).totalItems
Check "y se puede mandar al WhatsApp del dueno" ($despuesCola -gt $antesCola)

# --- Lo que llega por WhatsApp con foto ---
# Antes la bandeja decia "[image no textual]" y el archivo se quedaba en Meta,
# que lo borra a los 30 dias: llegaba el aviso de que habia un comprobante y
# nunca el comprobante.
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "api"; wa_verify_token = $WK; wa_app_secret = "" } $mod.token | Out-Null
$jFoto = @{ entry = @(@{ changes = @(@{ value = @{
  messages = @(@{ from = "525550000063"; id = "wamid.E2E.FOTO"; type = "image"; image = @{ id = "MEDIA-E2E"; mime_type = "image/jpeg"; caption = "ya pague" } })
} }) }) } | ConvertTo-Json -Depth 12 -Compress
Invoke-RestMethod "$B/api/x/wa/webhook?k=$WK" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($jFoto)) | Out-Null
$sopFoto = (Req Get "/api/collections/soporte/records?perPage=1&sort=-created" $null $mod.token).items[0]
Check "un comprobante con foto queda marcado para bajarse" ($sopFoto.de_phone -eq "5550000063" -and $sopFoto.media_status -eq "pendiente" -and $sopFoto.texto -match "ya pague")

# --- Acuses de entrega de Meta ---
# "Enviado" solo dice que Meta lo acepto. Si despues avisa que no lo entrego
# —estrangula la entrega a quien no le escribe seguido— la task tiene que
# volver a la bandeja con el motivo, no quedarse como si hubiera llegado.
$jAcuse = @{ entry = @(@{ changes = @(@{ value = @{
  statuses = @(@{ id = "wamid.QUE.NO.EXISTE"; status = "failed"; errors = @(@{ code = 131049; title = "not delivered" }) })
} }) }) } | ConvertTo-Json -Depth 12 -Compress
$rAcuse = Invoke-RestMethod "$B/api/x/wa/webhook?k=$WK" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($jAcuse))
Check "un acuse de un mensaje que no es nuestro no rompe el webhook" ($rAcuse.ok -eq $true)
$sinClave = -1
try { Invoke-RestMethod "$B/api/x/wa/webhook" -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($jAcuse)) | Out-Null }
catch { $sinClave = [int]$_.Exception.Response.StatusCode }
Check "y un acuse sin autenticar ni se mira" ($sinClave -eq 403)
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "manual" } $mod.token | Out-Null

Write-Host "== 13i. La lista de usuarios con sus numeros =="
# La pestana Usuarios agrega compras, ventas, pendientes y liderazgos en UNA
# pasada. A estas alturas de la suite ya hay historia real que verificar.
$lista = Req Get "/api/x/mod/usuarios/lista" $null $mod.token
$uCorte = $lista.usuarios | Where-Object { $_.alias -eq "CompCorte" }
Check "la lista agrega las compras de cada quien" ($uCorte -and $uCorte.compras_n -ge 1 -and $uCorte.compras_monto -ge 100)
$vCorte = $lista.usuarios | Where-Object { $_.alias -eq "VendCorte" }
Check "y sus ventas" ($vCorte -and $vCorte.ventas_n -ge 1)
# Lo que "debe": una orden pendiente de pago y una subasta que va ganando
$deudor = Reg "5550000070" "Deudor"
$aDeuda = CrearSubasta $vale.token "Deuda viva" 60 5
Req Post "/api/x/mod/subastas/$($aDeuda.id)/aprobar" @{ valor_referencia = 200 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aDeuda.id)/pujar" @{ monto = 60 } $deudor.token | Out-Null
$lista2 = Req Get "/api/x/mod/usuarios/lista" $null $mod.token
$uD = $lista2.usuarios | Where-Object { $_.alias -eq "Deudor" }
Check "una subasta que va ganando sale con su monto (para la calculadora)" ($uD.liderando.Count -eq 1 -and $uD.liderando[0].monto -eq 60 -and $uD.liderando[0].numero -gt 0)
Check "un miembro normal no ve la lista" ((Req Get "/api/x/mod/usuarios/lista" $null $deudor.token).status -eq 403)
# La pagina del usuario es "TODA la info": la constancia de reglas viaja en la
# lista (la CLABE tambien, pero nadie de la suite ha registrado una).
Check "la lista trae la constancia de reglas para la ficha" ($uD.acepto_at -and $uD.acepto_version)

Write-Host "== 13j. Lo que el buscador de ordenes da por hecho de PocketBase =="
# Reparto de trabajo: quien arma los filtros (filtroOrdenes en mod.html) se
# prueba en testsiltros.js, contra la funcion de verdad. Aqui se prueba lo
# OTRO: que PocketBase se comporte como esa funcion supone. Si algun dia una
# actualizacion cambia como compara fechas o como trata un select vacio, el
# armador seguiria "correcto" y el panel devolveria cero en silencio.
function OrdFiltro($f, $token) {
  $r = Req Get "/api/collections/orders/records?perPage=500&filter=$([uri]::EscapeDataString($f))" $null $token
  # Un 400 devuelve el objeto de error, no una lista: sin esto, @($r.items) da
  # @($null) y un Where-Object sobre eso no saca nada -> el Check pasaba verde
  # justo cuando el filtro estaba roto.
  if ($r.__error) { return $null }
  # La coma NO sobra: una funcion de PowerShell que devuelve @() vacio entrega
  # $null al llamador (desenvuelve el arreglo). Sin ella, "no hubo resultados" y
  # "la peticion revento" se veian identicos, y el guardia de arriba tumbaba una
  # prueba cuyo codigo estaba perfecto. Con la coma, el vacio llega como vacio.
  return ,@($r.items)
}
$todasOrd = @((Req Get "/api/collections/orders/records?perPage=500" $null $mod.token).items)
Check "hay ordenes que filtrar a estas alturas de la suite" ($todasOrd.Count -ge 5)

# 1) Los dos grupos del desplegable. El parentesis alrededor del OR no es
# cosmetico: sin el, un && posterior se come la mitad de la lista.
$abiertos = @("esperando_carton","pendiente_pago","pagada","en_disputa","impago","oferta_2do_lugar","reembolso_pendiente")
$fAb = "(" + (($abiertos | ForEach-Object { "status = '$_'" }) -join " || ") + ")"
$rAb = OrdFiltro $fAb $mod.token
$cerrados = @("entregada","entregada_por_resguardo","reembolsada","cancelada","cancelada_por_vendedor","cerrada_sin_venta","impago_garantia")
$fCe = "(" + (($cerrados | ForEach-Object { "status = '$_'" }) -join " || ") + ")"
$rCe = OrdFiltro $fCe $mod.token
Check "el filtro de 'abiertas' no revienta y trae filas" ($null -ne $rAb -and $rAb.Count -ge 1)
Check "el de 'cerradas' tambien" ($null -ne $rCe -and $rCe.Count -ge 1)
Check "ninguna cerrada se cuela entre las abiertas" (($rAb | Where-Object { $abiertos -notcontains $_.status }).Count -eq 0)
Check "ni al reves" (($rCe | Where-Object { $cerrados -notcontains $_.status }).Count -eq 0)
Check "entre los dos grupos sale toda la lista (ninguna orden es inalcanzable)" (($rAb.Count + $rCe.Count) -eq $todasOrd.Count)

# 2) Forma de cobro. Lo que se comprueba de PocketBase es que un select sin
# valor se filtre con "= ''" (asi es como el buscador ofrece "sin cobrar").
$rEf = OrdFiltro "metodo = 'efectivo'" $mod.token
$rSp = OrdFiltro "metodo = 'spei'" $mod.token
$rSin = OrdFiltro "metodo = ''" $mod.token
Check "la suite ya cobro de las dos formas (el filtro se prueba con datos, no en el vacio)" ($rEf.Count -ge 1 -and $rSp.Count -ge 1)
Check "efectivo devuelve solo efectivo" (($rEf | Where-Object { $_.metodo -ne "efectivo" }).Count -eq 0)
Check "SPEI devuelve solo SPEI" (($rSp | Where-Object { $_.metodo -ne "spei" }).Count -eq 0)
Check "un select vacio SI se puede filtrar con = '' (asi funciona 'sin cobrar')" ($null -ne $rSin -and $rSin.Count -ge 1)
Check "y ahi no hay ninguna cobrada" (($rSin | Where-Object { $_.metodo -ne "" }).Count -eq 0)
Check "cobradas + sin cobrar = todas" (($rEf.Count + $rSp.Count + $rSin.Count) -eq $todasOrd.Count)

# 3) Fechas. LA trampa de HANDOFF §5: se guardan con ESPACIO y se comparan como
# TEXTO. Con "T" el filtro no truena — devuelve vacio, que es peor. El corte de
# dia en hora de Cuernavaca lo prueba testsiltros.js; aqui solo se fija que
# el formato con espacio siga siendo el que entiende el servidor.
$hoy = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd")
$ayer = (Get-Date).ToUniversalTime().AddDays(-1).ToString("yyyy-MM-dd")
$manana = (Get-Date).ToUniversalTime().AddDays(1).ToString("yyyy-MM-dd")
$rVentana = OrdFiltro "created >= '$ayer 00:00:00.000Z' && created <= '$manana 23:59:59.999Z'" $mod.token
Check "una ventana de fechas con ESPACIO encuentra las ordenes" ($rVentana.Count -eq $todasOrd.Count)
Check "y un rango que empieza manana no devuelve nada" ((OrdFiltro "created >= '$manana 23:59:59.999Z'" $mod.token).Count -eq 0)

# El 'T' solo delata la trampa cuando el DIA es el mismo. Con una ventana de
# ayer a manana, los digitos del dia deciden la comparacion ANTES de llegar al
# caracter 11, el filtro con 'T' devuelve filas y la prueba falla sin que el
# codigo tenga nada malo (paso: media hora de perseguir un fantasma). El dia se
# saca de una orden REAL y no del reloj, para que la corrida pueda cruzar la
# medianoche UTC sin que la prueba deje de discriminar.
$diaOrden = ([string]$todasOrd[0].created).Substring(0, 10)
$rDiaEspacio = OrdFiltro "created >= '$diaOrden 00:00:00.000Z'" $mod.token
$rDiaConT = OrdFiltro "created >= '${diaOrden}T00:00:00.000Z'" $mod.token
Check "con ESPACIO, el corte del mismo dia SI trae las ordenes de ese dia" ($rDiaEspacio.Count -ge 1)
Check "con 'T' el MISMO corte devuelve VACIO (compara texto: ' '=32 < 'T'=84)" ($null -ne $rDiaConT -and $rDiaConT.Count -eq 0)

# 4) Tipo. `tipo` es required desde la migracion inicial, asi que la particion
# tiene que ser exacta: si no lo fuera, el desplegable esconderia ordenes.
$rNorm = OrdFiltro "tipo = 'normal'" $mod.token
$r2da = OrdFiltro "tipo = 'segunda_oportunidad'" $mod.token
Check "la suite tiene ordenes de los dos tipos" ($rNorm.Count -ge 1 -and $r2da.Count -ge 1)
Check "normales + 2a oportunidad = todas (el campo nunca esta vacio)" (($rNorm.Count + $r2da.Count) -eq $todasOrd.Count)

# 5) Monto: se corta por la mediana real, no por un numero inventado.
$montos = @($todasOrd | ForEach-Object { $_.monto_final } | Sort-Object)
$corte = $montos[[int]($montos.Count / 2)]
$rMin = OrdFiltro "monto_final >= $corte" $mod.token
$rMax = OrdFiltro "monto_final <= $corte" $mod.token
Check "la cota minima corta donde debe y deja filas" ($rMin.Count -ge 1 -and ($rMin | Where-Object { $_.monto_final -lt $corte }).Count -eq 0)
Check "la cota maxima tambien" ($rMax.Count -ge 1 -and ($rMax | Where-Object { $_.monto_final -gt $corte }).Count -eq 0)

# 6) Combinado, que es como se usa de verdad. El Check exige filas: si el
# armado se rompiera y devolviera 0, aqui se cae (antes pasaba en verde).
$minCombo = $montos[0]
$rComb = OrdFiltro "$fCe && created >= '$ayer 00:00:00.000Z' && monto_final >= $minCombo" $mod.token
Check "los filtros combinados devuelven filas (no cero por un parentesis mal puesto)" ($null -ne $rComb -and $rComb.Count -ge 1)
Check "y todas cumplen las TRES condiciones a la vez" (
  ($rComb | Where-Object { $cerrados -notcontains $_.status -or $_.monto_final -lt $minCombo }).Count -eq 0)
Check "el combinado no trae mas que el grupo de cerradas por si solo" ($rComb.Count -le $rCe.Count)

# 7) Un miembro normal NO ve ordenes ajenas por mas que arme el filtro a mano
$rAjeno = OrdFiltro $fCe $deudor.token
Check "un miembro no ve ordenes ajenas ni tecleando el filtro" (
  ($rAjeno | Where-Object { $_.comprador -ne $deudor.record.id -and $_.vendedor -ne $deudor.record.id }).Count -eq 0)

Write-Host "== 14. Backlog Despues: anti-snipe congelado, anular puja, retirar =="
# Dos compradores ACTIVOS (beto/caro pueden estar suspendidos por etapas previas)
$ana = Reg "5550000021" "Ana"; $leo = Reg "5550000022" "Leo"
$a7 = CrearSubasta $vale.token "Squirtle Promo" 10 5
$r = Req Post "/api/x/mod/subastas/$($a7.id)/aprobar" @{ valor_referencia = 40 } $mod.token
$a7f = Req Get "/api/collections/auctions/records/$($a7.id)" $null $mod.token
Check "parametros anti-snipe congelados al aprobar" ($a7f.as_ventana -eq 180 -and $a7f.as_tope -eq 1800)
Req Post "/api/x/subastas/$($a7.id)/pujar" @{ monto = 10 } $ana.token | Out-Null
Req Post "/api/x/subastas/$($a7.id)/pujar" @{ monto = 20 } $leo.token | Out-Null
$bTop = (Req Get "/api/collections/bids/records?perPage=1&sort=-monto&filter=$([uri]::EscapeDataString("auction = '$($a7.id)'"))" $null $mod.token).items[0]
$r = Req Post "/api/x/mod/pujas/$($bTop.id)/anular" @{ motivo = "dedazo: 20 en vez de 12" } $mod.token
$a7f = Req Get "/api/collections/auctions/records/$($a7.id)" $null $mod.token
Check "anular puja recalcula precio y lider" ($r.ok -and $a7f.precio_actual -eq 10 -and $a7f.lider -eq $ana.record.id -and $a7f.num_pujas -eq 1)
$bAnul = Req Get "/api/collections/bids/records/$($bTop.id)"
Check "puja anulada queda tachada (publica)" ($bAnul.anulada -eq $true)

$aRetiro = CrearSubasta $caro.token "Retirable" 10 5
$del = try { Invoke-RestMethod "$B/api/collections/auctions/records/$($aRetiro.id)" -Method Delete -Headers @{Authorization=$caro.token}; $true } catch { $false }
$existe = Req Get "/api/collections/auctions/records/$($aRetiro.id)" $null $mod.token
Check "vendedor retira su subasta enviada" ($del -and $existe.status -eq 404)

# Toph se pone contrasena ANTES de ser anonimizado: al anonimizar debe morir
# con la cuenta, o el "eliminado" seguiria pudiendo entrar al cascaron.
Req Post "/api/x/mi/password" @{ password = "ClaveDeToph1" } $toph.token | Out-Null
# Anonimizar con subastas vivas ya se bloquea (la subasta cerraria a nombre de
# un fantasma sin telefono): se sacan de en medio primero, que es justo la
# palanca que el mensaje de error le pide al root.
$vivasToph = (Req Get "/api/collections/auctions/records?perPage=50&filter=$([uri]::EscapeDataString("(vendedor = '$($toph.record.id)' || lider = '$($toph.record.id)') && (status = 'activa' || status = 'enviada')"))" $null $mod.token).items
foreach ($av in $vivasToph) {
  if ($av.status -eq "activa") { Req Post "/api/x/mod/subastas/$($av.id)/cancelar" @{ motivo = "limpieza previa a ARCO" } $mod.token | Out-Null }
  else { Req Post "/api/x/mod/subastas/$($av.id)/rechazar" @{ nota = "limpieza previa a ARCO" } $mod.token | Out-Null }
}
Req Post "/api/x/mod/usuarios/$($toph.record.id)/anonimizar" @{} $mod.token | Out-Null
$tophU = Req Get "/api/collections/users/records/$($toph.record.id)" $null $mod.token
Check "anonimizacion ARCO borra datos personales" ($tophU.alias -match "eliminado" -and [string]::IsNullOrEmpty($tophU.phone))
$r = Req Post "/api/collections/users/auth-with-password" @{ identity = "anon-$($toph.record.id)@subastas.local"; password = "ClaveDeToph1" }
Check "la contrasena murio con la cuenta anonimizada" ($r.status -ge 400)

# La CLABE que el expediente CONGELA al marcar un payout pagado tambien es dato
# personal: events no se purga NUNCA, asi que sin limpiarla aqui sobreviviria
# para siempre, y el aviso de privacidad promete borrar "alias, CLABE,
# telefono". El importe y la via se quedan: eso es el registro minimo de la
# operacion, sin datos de nadie.
$vendCl = Reg "5550000074" "VendClabe"
Req Patch "/api/collections/users/records/$($vendCl.record.id)" @{ clabe = "032180000118359719" } $vendCl.token | Out-Null
$aCl = CrearSubasta $vendCl.token "Carton con CLABE" 70 5
Req Post "/api/x/mod/subastas/$($aCl.id)/aprobar" @{ valor_referencia = 200 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aCl.id)/pujar" @{ monto = 70 } $g1.token | Out-Null
Req Post "/api/x/dev/vencer" @{ auction = $aCl.id; campo = "ends_at"; en_segundos = 5 } $mod.token | Out-Null
EsperarStatus "auctions" $aCl.id "cerrada" 120 | Out-Null
$oCl = (Req Get "/api/collections/orders/records?filter=$([uri]::EscapeDataString("auction = '$($aCl.id)'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/ordenes/$($oCl.id)/carton-recibido" @{} $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oCl.id)/pago-confirmado" @{ metodo = "efectivo" } $mod.token | Out-Null
Req Post "/api/x/mod/ordenes/$($oCl.id)/entregado" @{} $mod.token | Out-Null
$pCl = (Req Get "/api/collections/payouts/records?filter=$([uri]::EscapeDataString("order = '$($oCl.id)' && tipo = 'venta'"))" $null $mod.token).items[0]
Req Post "/api/x/mod/payouts/$($pCl.id)/pagado" @{ evidencia = "SPEI 7788"; via = "spei" } $mod.token | Out-Null
$expCl = Req Get "/api/x/mod/expediente?order=$($oCl.id)" $null $mod.token
Check "el expediente congela la CLABE del dia del pago" (
  (@($expCl.ordenes[0].salidas) | Where-Object { $_.tipo -eq "venta" }).clabe_destino -eq "032180000118359719")
Req Post "/api/x/mod/usuarios/$($vendCl.record.id)/anonimizar" @{} $mod.token | Out-Null
$expCl2 = Req Get "/api/x/mod/expediente?order=$($oCl.id)" $null $mod.token
$salCl = @($expCl2.ordenes[0].salidas) | Where-Object { $_.tipo -eq "venta" }
Check "y al anonimizar, esa CLABE tambien se borra" ([string]::IsNullOrEmpty($salCl.clabe_destino))
Check "pero el importe y la via de la operacion se conservan" ($salCl.monto -gt 0 -and $salCl.via -eq "spei")

Write-Host "== 14b. Borrar subastas (sacar las pruebas antes del lanzamiento) =="
$aBorrar = CrearSubasta $vale.token "Basura de prueba" 10 5
Req Post "/api/x/mod/subastas/$($aBorrar.id)/aprobar" @{ valor_referencia = 40 } $mod.token | Out-Null
Req Post "/api/x/subastas/$($aBorrar.id)/pujar" @{ monto = 10 } $ana.token | Out-Null
$r = Req Post "/api/x/mod/subastas/$($aBorrar.id)/eliminar" @{} $mod.token
Check "una subasta ACTIVA no se borra de golpe" ($r.status -eq 400)
Req Post "/api/x/mod/subastas/$($aBorrar.id)/cancelar" @{ motivo = "prueba" } $mod.token | Out-Null
$r = Req Post "/api/x/mod/subastas/$($aBorrar.id)/eliminar" @{} $mod.token
Check "cancelada si se borra, con su rastro" ($r.ok -and $r.pujas -eq 1)
Check "la subasta ya no existe" ((Req Get "/api/collections/auctions/records/$($aBorrar.id)" $null $mod.token).status -eq 404)
Check "sus pujas tampoco" (
  (Req Get "/api/collections/bids/records?filter=$([uri]::EscapeDataString("auction = '$($aBorrar.id)'"))" $null $mod.token).totalItems -eq 0)
# La constancia de que existió sobrevive: es lo unico que queda de la subasta.
$ev = Req Get "/api/collections/events/records?perPage=1&sort=-created&filter=$([uri]::EscapeDataString("tipo = 'subasta_eliminada'"))" $null $mod.token
Check "queda el evento de quien la borro" ($ev.items[0].data.titulo -eq "Basura de prueba" -and $ev.items[0].actor -eq $mod.record.id)
$r = Req Post "/api/x/mod/subastas/$($a7.id)/eliminar" @{} $vale.token
Check "un vendedor no puede borrar subastas" ($r.status -eq 403)

Write-Host "== 15. El worker de verdad respeta la lista manual =="
# Va al final a proposito: enciende el modo API con credenciales falsas, asi
# que el worker intenta enviar y marca errores en la cola. Es la unica forma
# de comprobar que los avisos manuales quedan intactos y no solo que la config
# se guardo. Meta responde 401 a un token inventado y ahi acaba todo.
$codigoAntes = @((Req Get "/api/collections/tasks/records?perPage=200&filter=$([uri]::EscapeDataString("plantilla = 'pago_confirmado_codigo'"))" $null $mod.token).items)
Check "hay avisos de codigo en la cola para observar" ($codigoAntes.Count -ge 1)
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "api"; wa_phone_id = "000000000000000"; wa_token = "token-invalido-de-prueba" } $mod.token | Out-Null
Write-Host "   (esperando un tick del worker, ~70 s)" -ForegroundColor DarkGray
Start-Sleep -Seconds 70
Req Patch "/api/x/mod/config" @{ whatsapp_mode = "manual"; wa_token = "" } $mod.token | Out-Null

$codigoDespues = @((Req Get "/api/collections/tasks/records?perPage=200&filter=$([uri]::EscapeDataString("plantilla = 'pago_confirmado_codigo'"))" $null $mod.token).items)
$intactos = @($codigoDespues | Where-Object { $_.status -eq "pendiente" -and $_.intentos -eq 0 })
Check "el aviso manual quedo intacto" ($intactos.Count -eq $codigoDespues.Count -and $codigoDespues.Count -ge 1)
# Contraparte: si NADA se movio, la prueba anterior no demuestra nada porque
# el worker pudo no haber corrido siquiera.
$tocados = @((Req Get "/api/collections/tasks/records?perPage=200" $null $mod.token).items |
  Where-Object { $_.plantilla -ne "pago_confirmado_codigo" -and ($_.intentos -gt 0 -or $_.status -eq "error") })
Check "los demas avisos si los intento el worker" ($tocados.Count -ge 1)

Write-Host "== 16. Reset de lanzamiento (va al final: borra todo lo anterior) =="
$r = Req Post "/api/x/mod/reset-lanzamiento" @{ confirmar = "borrar todo" } $mod.token
Check "sin la frase exacta no borra nada" ($r.status -eq 400)
$r = Req Post "/api/x/mod/reset-lanzamiento" @{ confirmar = "BORRAR TODO" } $vale.token
Check "un vendedor no puede resetear" ($r.status -eq 403)
$r = Req Post "/api/x/mod/reset-lanzamiento" @{ confirmar = "BORRAR TODO" } $mod.token
Check "reset borra subastas, ordenes y payouts" ($r.ok -and $r.subastas -ge 5 -and $r.ordenes -ge 3)
foreach ($col in @("auctions", "bids", "orders", "payouts", "tasks", "soporte")) {
  Check "$col quedo vacia" ((Req Get "/api/collections/$col/records?perPage=1" $null $mod.token).totalItems -eq 0)
}
# Lo que NO debe tocar: sin esto, el moderador se quedaria fuera de su propia app.
$cfgR = Req Get "/api/x/mod/config" $null $mod.token
Check "la numeracion vuelve a #001" ($cfgR.next_numero -eq 1)
Check "config intacta" ($cfgR.soporte_phone -eq "5559990000" -and $cfgR.wa_manual -eq "pago_confirmado_codigo")
$yo = Req Get "/api/collections/users/records/$($mod.record.id)" $null $mod.token
Check "los usuarios siguen ahi" ($yo.rol -eq "root")
$a8 = CrearSubasta $vale.token "La primera de verdad" 50 10
Req Post "/api/x/mod/subastas/$($a8.id)/aprobar" @{ valor_referencia = 200 } $mod.token | Out-Null
$a8f = Req Get "/api/collections/auctions/records/$($a8.id)" $null $mod.token
Check "la siguiente subasta real es la #001" ($a8f.numero -eq 1)

Write-Host "== 17. Asesor de subastas (modulo privado del root) =="
$carta = Req Post "/api/collections/asesor_cartas/records" @{ nombre = "Lightning Bolt"; cantidad = 1; condicion = "NM"; estado = "en_coleccion" } $mod.token
Check "el root crea cartas en su inventario" (-not [string]::IsNullOrEmpty($carta.id))
# Aislamiento: ni miembros ni Red Rabbit ven NADA (regla de coleccion, no solo UI)
Check "un miembro no lista el inventario" ((Req Get "/api/collections/asesor_cartas/records" $null $vale.token).totalItems -eq 0)
Check "un miembro no ve una carta directa" ((Req Get "/api/collections/asesor_cartas/records/$($carta.id)" $null $vale.token).status -eq 404)
Check "un miembro no crea cartas" ((Req Post "/api/collections/asesor_cartas/records" @{ nombre = "Robada" } $vale.token).status -ge 400)
$rr2 = Reg "5550000044" "RudyDos"
Req Post "/api/x/mod/usuarios/$($rr2.record.id)/actualizar" @{ rol = "moderador" } $mod.token | Out-Null
Check "ni un Red Rabbit lo lista" ((Req Get "/api/collections/asesor_cartas/records" $null $rr2.token).totalItems -eq 0)
Check "refrescar es solo root" ((Req Post "/api/x/asesor/refrescar" @{} $rr2.token).status -eq 403)
Req Post "/api/x/mod/usuarios/$($rr2.record.id)/actualizar" @{ rol = "miembro" } $mod.token | Out-Null
# El refresco real depende de internet (Scryfall); tolerante como el diseno
$r = Req Post "/api/x/asesor/refrescar" @{} $mod.token
Check "refrescar responde con conteos" ($r.PSObject.Properties.Name -contains "actualizadas" -and $r.total -eq 1)
if ($r.actualizadas -ge 1) {
  $cartaR = Req Get "/api/collections/asesor_cartas/records/$($carta.id)" $null $mod.token
  Check "precio de mercado guardado" ($cartaR.precio_usd -gt 0 -and -not [string]::IsNullOrEmpty($cartaR.precio_at))
  Check "historial con su primer punto" ((Req Get "/api/collections/asesor_precios/records?filter=$([uri]::EscapeDataString("carta = '$($carta.id)'"))" $null $mod.token).totalItems -ge 1)
  Check "historial invisible para miembros" ((Req Get "/api/collections/asesor_precios/records" $null $vale.token).totalItems -eq 0)
  Check "el refresco deja ver con que impresion cotiza" (-not [string]::IsNullOrEmpty($cartaR.set_code) -and $cartaR.imagen -match "^https://")
  # Demanda real (el puesto de la carta en mazos de Commander) y legalidad en
  # Standard: con eso el asesor arma tier y orden. Se compara contra lo que
  # Scryfall dice AHORA, no contra un rango a mano: EDHREC recalcula sus
  # posiciones cada tanto y un numero clavado aqui envejeceria mal.
  $lbScry = $null
  try {
    $lbScry = Invoke-RestMethod -TimeoutSec 20 -Headers @{ "User-Agent" = "SubastasCarton-Test/1.0"; Accept = "application/json" } `
      -Uri "https://api.scryfall.com/cards/named?exact=$([uri]::EscapeDataString('Lightning Bolt'))"
  } catch { }
  if ($lbScry) {
    Check "el refresco guarda la demanda (edhrec) y la legalidad" ($cartaR.edhrec_rank -eq $lbScry.edhrec_rank -and
      $cartaR.edhrec_rank -gt 0 -and $cartaR.legal_standard -eq ($lbScry.legalities.standard -eq "legal"))
  }
} else {
  Write-Host "  (Scryfall no respondio en esta corrida; el diseno sigue con precios viejos)" -ForegroundColor DarkGray
}

# Ediciones: una carta FIJADA sigue el precio de ESA impresion (y su foil el
# del foil). Se piden las impresiones reales para no clavar un id a mano.
#
# Lo que se comprueba es la IDENTIDAD de la impresion que quedo cotizando, no
# el numero exacto: Scryfall mueve sus precios durante el dia (visto en una
# corrida: 1.36 y 1.26 para el mismo carton con minutos de diferencia), asi
# que comparar contra un precio pedido aparte hace la prueba mentirosa.
$prints = $null; $repre = $null
try {
  $prints = Invoke-RestMethod -TimeoutSec 20 -Headers @{ "User-Agent" = "SubastasCarton-Test/1.0"; Accept = "application/json" } `
    -Uri "https://api.scryfall.com/cards/search?q=$([uri]::EscapeDataString('!"Sol Ring" game:paper'))&unique=prints&order=usd&dir=desc"
  # la impresion "representativa": la que Scryfall elige cuando se pide por nombre
  $repre = Invoke-RestMethod -TimeoutSec 20 -Headers @{ "User-Agent" = "SubastasCarton-Test/1.0"; Accept = "application/json" } `
    -Uri "https://api.scryfall.com/cards/named?exact=$([uri]::EscapeDataString('Sol Ring'))"
} catch { }
# Se fija a una impresion que NO sea la representativa: si no, el pisado que
# se quiere detectar seria indistinguible del comportamiento correcto.
$imp = if ($prints -and $repre) {
  @($prints.data | Where-Object { $_.prices.usd -and $_.prices.usd_foil -and
    $_.prices.usd -ne $_.prices.usd_foil -and $_.id -ne $repre.id })[0]
} else { $null }
if ($imp) {
  $base = @{ nombre = $imp.name; scryfall_nombre = $imp.name; scryfall_id = $imp.id
             set_code = ([string]$imp.set).ToUpper(); set_nombre = $imp.set_name
             numero = [string]$imp.collector_number; cantidad = 1; condicion = "NM"; estado = "en_coleccion" }
  $fija = Req Post "/api/collections/asesor_cartas/records" $base $mod.token
  $fijaF = Req Post "/api/collections/asesor_cartas/records" ($base + @{ foil = $true }) $mod.token
  Check "el root fija una carta a una edicion" ($fija.scryfall_id -eq $imp.id -and $fijaF.foil)
  $r2 = Req Post "/api/x/asesor/refrescar" @{} $mod.token
  if ($r2.actualizadas -ge 2) {
    $fijaR = Req Get "/api/collections/asesor_cartas/records/$($fija.id)" $null $mod.token
    $fijaFR = Req Get "/api/collections/asesor_cartas/records/$($fijaF.id)" $null $mod.token
    # Cotiza la impresion elegida (su set y su numero), no la del nombre
    Check "sigue el precio de ESA edicion, no el del nombre" ($fijaR.precio_usd -gt 0 -and
      $fijaR.set_code -eq ([string]$imp.set).ToUpper() -and $fijaR.numero -eq [string]$imp.collector_number -and
      -not ($fijaR.set_code -eq ([string]$repre.set).ToUpper() -and $fijaR.numero -eq [string]$repre.collector_number))
    # Los dos precios salen del MISMO refresco, asi que compararlos entre si
    # es estable aunque Scryfall mueva el mercado
    Check "la misma impresion en foil cotiza distinto" ($fijaFR.precio_usd -gt 0 -and $fijaFR.precio_usd -ne $fijaR.precio_usd)
    # Una fijada y una SUELTA de la misma carta caen en el mismo lote de 75:
    # la fijada no debe robarle la clave del nombre a la suelta (la suelta
    # cotiza la impresion representativa, no la que se eligio a mano).
    $suelta = Req Post "/api/collections/asesor_cartas/records" @{ nombre = $imp.name; cantidad = 1; condicion = "NM"; estado = "en_coleccion" } $mod.token
    $r3 = Req Post "/api/x/asesor/refrescar" @{} $mod.token
    if ($r3.actualizadas -ge 3) {
      $sueltaR = Req Get "/api/collections/asesor_cartas/records/$($suelta.id)" $null $mod.token
      Check "la fijada no le pisa el precio a la suelta" ($sueltaR.precio_usd -gt 0 -and
        [string]::IsNullOrEmpty($sueltaR.scryfall_id) -and
        $sueltaR.set_code -eq ([string]$repre.set).ToUpper() -and $sueltaR.numero -eq [string]$repre.collector_number)
    }
  } else {
    Write-Host "  (Scryfall no respondio al refrescar las fijadas)" -ForegroundColor DarkGray
  }
} else {
  Write-Host "  (sin internet a Scryfall; se omiten las pruebas de edicion fijada)" -ForegroundColor DarkGray
}

Write-Host ""
if ($fallos -eq 0) { Write-Host "TODO EN VERDE" -ForegroundColor Green }
else { Write-Host "$fallos PRUEBA(S) FALLARON" -ForegroundColor Red; exit 1 }
