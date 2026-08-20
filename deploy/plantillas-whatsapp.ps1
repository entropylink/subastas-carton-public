<#
  Crea en Meta las 19 plantillas que usa la app (WhatsApp Cloud API).

  Uso:
      .\deploy\plantillas-whatsapp.ps1
  (pide el token y el WABA ID; también se pueden pasar como parámetros)

      .\deploy\plantillas-whatsapp.ps1 -Listar                  # estado + JSON de mapeo
      .\deploy\plantillas-whatsapp.ps1 -Diagnostico             # ¿por qué no llegan webhooks?
      .\deploy\plantillas-whatsapp.ps1 -Solo otp_login,sin_venta  # solo esas
      .\deploy\plantillas-whatsapp.ps1 -Solo sin_venta -Rehacer   # borra y recrea
                                                                  # (para las REJECTED)

  Dónde salen los datos:
    - Token   : el permanente del System User (business.facebook.com ->
                Usuarios del sistema -> Generar token, caducidad "Nunca", con
                whatsapp_business_messaging y whatsapp_business_management).
    - WabaId  : developers.facebook.com -> tu app -> WhatsApp -> API Setup ->
                "WhatsApp Business Account ID" (NO es el Phone Number ID).

  Ojo: el ORDEN y NÚMERO de las variables {{1}}, {{2}}… debe coincidir con
  L.tparams de pb_hooks/lib.js. Si cambias un cuerpo aquí, revisa allá.

  Este archivo va guardado en UTF-8 con BOM: sin él, PowerShell 5.1 lee los
  acentos como basura y Meta aprueba las plantillas con el texto roto.
#>
param(
  [string]$Token = "",
  [Parameter(Mandatory = $true)][string]$WabaId,
  [string[]]$Solo = @(),
  [switch]$Listar,
  [switch]$Diagnostico,
  [switch]$Rehacer,
  [switch]$Si,
  [string]$ApiVersion = "v21.0",
  [string]$Idioma = "es_MX"
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Lanzado con "powershell -File", los argumentos llegan literales: -Solo a,b,c
# entra como UN nombre con comas dentro y no coincide con ninguna plantilla
# (el script decía "0 creadas" sin explicar nada). Se separa aquí para que dé
# igual cómo se invoque.
$Solo = @($Solo | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

# Pedido enmascarado: el token es válido para siempre y sin -AsSecureString
# se queda escrito en la pantalla (y en cualquier captura que se comparta).
if (-not $Token) {
  $seguro = Read-Host "Token permanente (no se muestra)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)
  try { $Token = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if (-not $Token) { Write-Host "Sin token no hay nada que hacer." -ForegroundColor Red; exit 1 }

$base = "https://graph.facebook.com/$ApiVersion/$WabaId/message_templates"
$headers = @{ Authorization = "Bearer $Token" }

function Invoke-Meta {
  param([string]$Url, [string]$Metodo = "Get", $Cuerpo = $null)
  $req = @{ Uri = $Url; Method = $Metodo; Headers = $headers }
  if ($null -ne $Cuerpo) {
    $json = $Cuerpo | ConvertTo-Json -Depth 12 -Compress
    # PowerShell 5.1 manda el body en ANSI y destroza los acentos: bytes UTF-8 a mano.
    $req.Body = [System.Text.Encoding]::UTF8.GetBytes($json)
    $req.ContentType = "application/json; charset=utf-8"
  }
  try {
    return @{ ok = $true; data = (Invoke-RestMethod @req) }
  } catch {
    # El cuerpo del error de Meta (que es lo único útil) a veces viene en
    # ErrorDetails y a veces solo en el stream de la respuesta; sin el
    # segundo camino queda un "(400) Solicitud incorrecta" que no dice nada.
    $crudo = $null
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
      $crudo = $_.ErrorDetails.Message
    } elseif ($_.Exception.Response) {
      try {
        $sr = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
        $crudo = $sr.ReadToEnd()
        $sr.Close()
      } catch { }
    }
    $msg = $_.Exception.Message
    if ($crudo) {
      $msg = $crudo
      try {
        $e = ($crudo | ConvertFrom-Json).error
        $partes = @()
        if ($e.error_user_msg) { $partes += $e.error_user_msg }
        if ($e.message -and $e.message -ne $e.error_user_msg) { $partes += $e.message }
        if ($e.error_data -and $e.error_data.details) { $partes += $e.error_data.details }
        if ($e.error_subcode) { $partes += "subcode $($e.error_subcode)" }
        if ($partes.Count) { $msg = ($partes -join " | ") }
      } catch { }
    }
    return @{ ok = $false; error = $msg }
  }
}

# ---- Catálogo. El cuerpo NO puede empezar ni terminar en variable (Meta lo rechaza). ----
# Comillas simples a propósito: en dobles, "$450" se interpolaría como la
# variable $450 (vacía) y Meta recibiría un ejemplo en blanco.
$plantillas = @(
  @{ name = 'ganaste_subasta'; ejemplos = @('#001 — Charizard Base Set', '$450')
     texto = '¡Ganaste la subasta {{1}} por {{2}}! El reloj de pago inicia cuando el cartón llegue al Red Rabbit; te avisamos por aquí.' },

  @{ name = 'carton_vendido'; ejemplos = @('#001 — Charizard Base Set', '$450', '26 de julio de 2026', '$414')
     texto = 'Tu subasta {{1}} se vendió en {{2}}. Lleva el cartón al Red Rabbit antes del {{3}}; recibirás {{4}} cuando se entregue.' },

  @{ name = 'carton_recibido_paga'; ejemplos = @('#001 — Charizard Base Set', '$450', '26 de julio de 2026')
     texto = 'El cartón de tu compra {{1}} ya está en el Red Rabbit. Paga {{2}} antes del {{3}} (SPEI o efectivo en tienda; las instrucciones están en tu cuenta).' },

  @{ name = 'recordatorio_pago'; ejemplos = @('$450', '#001 — Charizard Base Set', 'mañana')
     texto = 'Recordatorio: tu pago de {{1}} por {{2}} vence {{3}}. Si vienes retrasado, avisa ANTES de que venza desde tu cuenta para tu prórroga.' },

  @{ name = 'recordatorio_carton'; ejemplos = @('#001 — Charizard Base Set', '26 de julio de 2026')
     texto = 'Recordatorio: falta llevar el cartón de {{1}} al Red Rabbit. Tienes hasta el {{2}}; si no llega, la venta se cancela con strike de vendedor.' },

  # Meta rechaza en automático las plantillas de UTILITY que huelen a código
  # de verificación ("tu código es {{2}}") — eso solo va en AUTHENTICATION.
  # De ahí que aquí se hable de "referencia" de una compra ya pagada.
  # El {{2}} del método (15/ago/2026): este mensaje es el comprobante que le
  # queda al comprador en su chat, y sin decir si pagó en efectivo o por SPEI
  # no sirve para aclarar nada después. OJO: la que está en Meta trae el texto
  # viejo de 2 parámetros; recrearla con -Solo pago_confirmado_codigo -Rehacer
  # ANTES de mapearla, o el envío rebota por número de parámetros.
  @{ name = 'pago_confirmado_codigo'; ejemplos = @('#001 — Charizard Base Set', 'en efectivo', 'K7M2Q9')
     texto = '¡Pago confirmado! Recibimos tu pago {{2}} de la compra {{1}}, que ya está lista en el Red Rabbit. Presenta la referencia {{3}} para que te entreguen tu cartón.' },

  @{ name = 'prorroga_otorgada'; ejemplos = @('#001 — Charizard Base Set', '2 de agosto de 2026')
     texto = 'Prórroga registrada para {{1}}: tu nuevo límite de pago es el {{2}}. Gracias por avisar a tiempo.' },

  @{ name = 'impago_comprador'; ejemplos = @('#001 — Charizard Base Set')
     texto = 'Tu plazo de pago por {{1}} venció sin pago ni aviso. Conforme al reglamento: suspensión de 1 mes y 1 strike (al tercero es definitivo).' },

  # v2 de la regla 12: la garantía se acuerda y la cubre un voluntario, no es
  # un derecho automático. La plantilla ya aprobada en Meta conserva el texto
  # viejo hasta que alguien la recree (-Solo aviso_impago_elige -Rehacer).
  @{ name = 'aviso_impago_elige'; ejemplos = @('#001 — Charizard Base Set', '$414')
     texto = 'El ganador de tu subasta {{1}} no pagó. Entra a tu cuenta para acordar la salida: pedir la garantía de {{2}} (la cubre un voluntario), o cancelar y re-subastar el cartón.' },

  @{ name = 'segunda_oportunidad'; ejemplos = @('#001 — Charizard Base Set', '$420', 'https://subastas.entropy.com.mx/o/abc123')
     texto = 'Actualización de la subasta {{1}}: el lote te corresponde por {{2}} (tu última puja). Confirma en 24 horas aquí: {{3}} y si no, el lote se libera.' },

  # Meta reclasificó este a MARKETING por el "contraoferta antes del cierre":
  # sonaba a promoción. Las de marketing cuestan más y el usuario puede darse
  # de baja de ellas — y este es el aviso más frecuente de la app. Redactado
  # como puro estado de una puja que el usuario ya hizo, cae en UTILITY.
  @{ name = 'te_superaron'; ejemplos = @('#001 — Charizard Base Set', '$470')
     texto = 'Actualización de tu puja en la subasta {{1}}: otro participante ofreció {{2}} y tu puja dejó de ser la más alta.' },

  @{ name = 'subasta_aprobada'; ejemplos = @('#001 — Charizard Base Set', '26 de julio de 2026')
     texto = 'Tu subasta quedó publicada como {{1}}. Cierra el {{2}} y puedes seguirla desde la app.' },

  @{ name = 'subasta_regresada'; ejemplos = @('Charizard Base Set', 'faltan fotos del reverso')
     texto = 'Tu subasta {{1}} fue regresada por moderación para corregir: {{2}}. Edítala y reenvíala desde tu cuenta.' },

  @{ name = 'payout_liberado'; ejemplos = @('#001 — Charizard Base Set', '$414')
     texto = 'Entrega completada. Tu pago por {{1}} está liberado: {{2}}. Se transfiere a tu CLABE registrada o lo recoges en efectivo en el Red Rabbit.' },

  @{ name = 'sin_venta'; ejemplos = @('#001 — Charizard Base Set', 'cerró sin pujas')
     texto = 'Actualización de tu subasta {{1}}: {{2}}. Puedes re-listarla desde tu cuenta cuando quieras.' },

  # Estos dos los dispara el CRON cuando el cartón no llega en el plazo — no
  # son "avisos de moderación poco frecuentes" como se creyó al inicio: salen
  # solos y a cualquier hora, así que como texto libre morían con 131047 para
  # quien no tuviera la ventana de 24 h abierta (visto en producción el
  # 11/ago/2026). La tienda va como {{2}} por el multi-tienda.
  @{ name = 'cancelacion_vendedor'; ejemplos = @('#002 — Auras', 'Red Rabbit')
     texto = 'La compra {{1}} se canceló porque el cartón no llegó a {{2}} en el plazo. No recibes ningún strike. Disculpa las molestias.' },

  @{ name = 'strike_vendedor'; ejemplos = @('#002 — Auras', 'Red Rabbit')
     texto = 'Tu venta {{1}} se canceló porque el cartón no llegó a {{2}} en el plazo. Recibes un strike de vendedor; al segundo, tus siguientes subastas deberán depositar el cartón antes de publicarse.' },

  # El corte del día al dueño. Como texto libre solo llega si el dueño le
  # escribió al negocio en las últimas 24 h (131047); con plantilla llega
  # siempre. Va comprimido en una línea por parámetro — Meta rechaza saltos de
  # línea dentro de los parámetros — y el detalle vive en el panel.
  @{ name = 'resumen_diario'; ejemplos = @('08/Ago', '$300 en 2 órdenes', '$153.40', '$12', '$21')
     texto = 'Corte del {{1}} en Subastas de Cartón. Cobrado: {{2}}. Por pagar a vendedores: {{3}}. Corte de la tienda sin liquidar: {{4}}. Lo tuyo sin sacar: {{5}}. El detalle está en tu panel.' }
)

# ¿Por qué no llegan webhooks? Las dos causas que la pantalla de Meta no
# enseña juntas: el número ya no está en la Cloud API (alguien lo regresó a la
# app de WhatsApp), o la app nunca quedó suscrita a la WABA — el toggle de
# "messages" suscribe el CAMPO, pero además la app debe suscribirse a la
# cuenta, y esa segunda pata a veces falta. Esta la arregla sola.
if ($Diagnostico) {
  Write-Host ""
  Write-Host "== Números de la WABA $WabaId ==" -ForegroundColor Cyan
  $campos = "display_phone_number,verified_name,status,quality_rating,platform_type"
  $r = Invoke-Meta -Url "https://graph.facebook.com/$ApiVersion/$WabaId/phone_numbers`?fields=$campos"
  if (-not $r.ok) { $r = Invoke-Meta -Url "https://graph.facebook.com/$ApiVersion/$WabaId/phone_numbers" }
  if (-not $r.ok) { Write-Host "  No se pudo leer: $($r.error)" -ForegroundColor Red; exit 1 }
  foreach ($n in $r.data.data) {
    Write-Host ("  {0}   ({1})" -f $n.display_phone_number, $n.verified_name)
    if ($n.status) { Write-Host ("    estado    : {0}" -f $n.status) }
    if ($n.quality_rating) { Write-Host ("    calidad   : {0}" -f $n.quality_rating) }
    if ($n.platform_type) {
      $color = "Red"; if ($n.platform_type -eq "CLOUD_API") { $color = "Green" }
      Write-Host ("    plataforma: {0}" -f $n.platform_type) -ForegroundColor $color
      if ($n.platform_type -ne "CLOUD_API") {
        Write-Host "    ^ El número NO está en la Cloud API (se regresó a la app de" -ForegroundColor Yellow
        Write-Host "      WhatsApp). Sin eso no hay webhooks ni envíos por API: hay que" -ForegroundColor Yellow
        Write-Host "      volver a registrarlo en developers.facebook.com -> WhatsApp." -ForegroundColor Yellow
      }
    }
  }

  Write-Host ""
  Write-Host "== App suscrita a la WABA (sin esto Meta no entrega NADA) ==" -ForegroundColor Cyan
  $s = Invoke-Meta -Url "https://graph.facebook.com/$ApiVersion/$WabaId/subscribed_apps"
  if (-not $s.ok) { Write-Host "  No se pudo leer: $($s.error)" -ForegroundColor Red; exit 1 }
  $apps = @($s.data.data)
  if (-not $apps.Count) {
    Write-Host "  NINGUNA app suscrita — esta es la causa típica del webhook mudo:" -ForegroundColor Red
    Write-Host "  el toggle de 'messages' suscribe el campo, pero la app además debe" -ForegroundColor Red
    Write-Host "  suscribirse a la cuenta. Suscribiendo ahora..." -ForegroundColor Yellow
    $fix = Invoke-Meta -Metodo Post -Url "https://graph.facebook.com/$ApiVersion/$WabaId/subscribed_apps"
    if ($fix.ok) {
      Write-Host "  LISTO: app suscrita. Manda un WhatsApp al número y revisa 'soporte'." -ForegroundColor Green
    } else {
      Write-Host "  Falló: $($fix.error)" -ForegroundColor Red
    }
  } else {
    foreach ($a in $apps) {
      $d = $a.whatsapp_business_api_data
      Write-Host ("  suscrita: {0} (id {1})" -f $d.name, $d.id) -ForegroundColor Green
    }
    Write-Host "  Si aun así no llega nada, lo que queda es el App Mode: debe decir" -ForegroundColor Yellow
    Write-Host "  LIVE arriba en developers.facebook.com (en desarrollo no hay tráfico real)." -ForegroundColor Yellow
  }
  exit 0
}

if ($Listar) {
  $r = Invoke-Meta -Url "$base`?limit=100&fields=name,status,category,language"
  if (-not $r.ok) { Write-Host "No se pudo listar: $($r.error)" -ForegroundColor Red; exit 1 }
  $r.data.data | Sort-Object name | Format-Table name, status, category, language -AutoSize

  # El JSON se arma SOLO con las aprobadas: mapear una PENDING o REJECTED hace
  # rebotar el mensaje, mientras que una sin mapear al menos se intenta como
  # texto libre. Por eso conviene copiar el mapeo desde aquí y no al crear.
  $aprobadas = @($r.data.data | Where-Object { $_.status -eq "APPROVED" } | ForEach-Object { $_.name })
  $mapa = [ordered]@{}
  if ($aprobadas -contains "otp_login") { $mapa["otp"] = @{ name = "otp_login"; lang = $Idioma; tipo = "auth" } }
  foreach ($p in $plantillas) {
    if ($aprobadas -contains $p.name) { $mapa[$p.name] = @{ name = $p.name; lang = $Idioma } }
  }
  Write-Host ("{0} de {1} aprobadas." -f $mapa.Count, ($plantillas.Count + 1)) -ForegroundColor Cyan
  if ($mapa.Count) {
    Write-Host ""
    Write-Host "Pega esto en Panel -> Config -> 'Plantillas de Meta aprobadas (JSON)':" -ForegroundColor Yellow
    Write-Host ""
    $mapa | ConvertTo-Json -Depth 5 -Compress
    Write-Host ""
  }
  exit 0
}

# Un -Solo mal escrito no coincide con nada y el script terminaba diciendo
# "0 creadas, 0 con error", que parece éxito y no lo es.
$conocidas = @("otp_login") + @($plantillas | ForEach-Object { $_.name })
$raras = @($Solo | Where-Object { $conocidas -notcontains $_ })
if ($raras.Count) {
  Write-Host ("No conozco: {0}" -f ($raras -join ", ")) -ForegroundColor Red
  Write-Host ("Las que hay: {0}" -f ($conocidas -join ", ")) -ForegroundColor Yellow
  exit 1
}

# Red de seguridad: Meta exige un ejemplo por cada {{n}}, y si el número no
# cuadra con lo que manda L.tparams los mensajes salen con huecos. Mejor
# reventar aquí que descubrirlo con una plantilla aprobada y rota.
foreach ($p in $plantillas) {
  $vars = ([regex]::Matches($p.texto, '\{\{\d+\}\}')).Count
  if ($vars -ne $p.ejemplos.Count) {
    Write-Host ("{0}: el cuerpo tiene {1} variables y {2} ejemplos." -f $p.name, $vars, $p.ejemplos.Count) -ForegroundColor Red
    exit 1
  }
}

$ok = 0; $ya = 0; $mal = 0

function Crear {
  param([string]$Nombre, $Cuerpo)
  # -Rehacer: una plantilla REJECTED no se puede reenviar tal cual con el
  # mismo nombre; hay que borrarla antes. Meta libera el nombre al instante.
  if ($Rehacer) {
    $d = Invoke-Meta -Url "$base`?name=$Nombre" -Metodo Delete
    if ($d.ok) { Write-Host ("  BORRADA {0}" -f $Nombre) -ForegroundColor DarkGray }
  }
  # El borrado de Meta es diferido: durante ~1 minuto el nombre sigue ocupado
  # y crear otra vez responde "ya existe" (o 2388025 si además cambia la
  # categoría). Sin esperar, -Rehacer parecía funcionar y dejaba la versión
  # vieja intacta — que fue justo lo que pasó con pago_confirmado_codigo.
  # Meta dice "menos de 1 minuto" pero si el borrado viene de una corrida
  # anterior la cola tarda más; 8 intentos cada 30 s dan 4 minutos de margen.
  $r = $null
  for ($i = 1; $i -le 8; $i++) {
    $r = Invoke-Meta -Url $base -Metodo Post -Cuerpo $Cuerpo
    if ($r.ok -or -not $Rehacer) { break }
    if ($r.error -notmatch "2388025|2388023|already exists|ya existe") { break }
    if ($i -eq 8) { break }
    Write-Host ("         Meta aún no libera {0}, reintento {1}/8 en 30 s…" -f $Nombre, $i) -ForegroundColor DarkGray
    Start-Sleep -Seconds 30
  }
  if ($r.ok) {
    Write-Host ("  OK     {0}  ->  {1}" -f $Nombre, $r.data.status) -ForegroundColor Green
    $script:ok++
  } elseif (-not $Rehacer -and $r.error -match "already exists|ya existe|2388023") {
    Write-Host ("  YA     {0}  (ya existía, se deja como está)" -f $Nombre) -ForegroundColor DarkGray
    $script:ya++
  } else {
    Write-Host ("  ERROR  {0}" -f $Nombre) -ForegroundColor Red
    Write-Host ("         {0}" -f $r.error) -ForegroundColor Red
    $script:mal++
  }
}

# Una cuenta de Meta suele tener varias WABA (la de pruebas, la vieja, la
# buena). Enseñar el número colgado de esta antes de crear nada evita acabar
# con 16 plantillas en la cuenta equivocada.
$num = Invoke-Meta -Url "https://graph.facebook.com/$ApiVersion/$WabaId/phone_numbers`?fields=display_phone_number,verified_name,quality_rating"
Write-Host ""
if ($num.ok -and $num.data.data -and $num.data.data.Count) {
  Write-Host "WABA $WabaId — números registrados:" -ForegroundColor Cyan
  foreach ($n in $num.data.data) {
    Write-Host ("  {0}   ({1})" -f $n.display_phone_number, $n.verified_name)
  }
} elseif ($num.ok) {
  Write-Host "WABA $WabaId — NO tiene ningún número registrado." -ForegroundColor Yellow
  Write-Host "Puede que sea la WABA equivocada (la de pruebas, u otra)." -ForegroundColor Yellow
} else {
  Write-Host "No se pudieron leer los números: $($num.error)" -ForegroundColor Red
  Write-Host "Revisa que el token tenga whatsapp_business_management y que el WABA ID sea correcto." -ForegroundColor Red
  exit 1
}
Write-Host ""
if (-not $Si) {
  if ((Read-Host "¿Es esa la cuenta correcta? (s/n)") -notmatch '^[sSyY]') {
    Write-Host "Cancelado, no se creó nada." -ForegroundColor Yellow
    exit 0
  }
  Write-Host ""
}

Write-Host "Creando plantillas (idioma $Idioma)" -ForegroundColor Cyan
Write-Host ""

# 1) OTP: categoría AUTHENTICATION. Meta fija el cuerpo y el texto del botón —
#    de ahí que no se mande ni "text" ni el cuerpo. Es la MÁS importante: sin
#    ella nadie nuevo puede registrarse con el modo de envío en Cloud API.
#
#    Meta documenta las de autenticación en OTRO endpoint (upsert_message_
#    templates, con "languages" en plural). El clásico las acepta en algunas
#    versiones de la API, así que si el documentado falla se intenta el otro
#    antes de rendirse, y se reportan los dos errores.
if (-not $Solo.Count -or $Solo -contains "otp_login") {
  $comp = @(
    @{ type = "BODY"; add_security_recommendation = $true },
    @{ type = "FOOTER"; code_expiration_minutes = 10 },
    @{ type = "BUTTONS"; buttons = @(@{ type = "OTP"; otp_type = "COPY_CODE" }) }
  )
  if ($Rehacer) {
    $d = Invoke-Meta -Url "$base`?name=otp_login" -Metodo Delete
    if ($d.ok) { Write-Host "  BORRADA otp_login" -ForegroundColor DarkGray }
  }

  $r = Invoke-Meta -Metodo Post -Url "https://graph.facebook.com/$ApiVersion/$WabaId/upsert_message_templates" -Cuerpo @{
    name = "otp_login"; languages = [string[]]@($Idioma); category = "AUTHENTICATION"; components = $comp
  }
  if (-not $r.ok) {
    $errUpsert = $r.error
    $r = Invoke-Meta -Metodo Post -Url $base -Cuerpo @{
      name = "otp_login"; language = $Idioma; category = "AUTHENTICATION"; components = $comp
    }
    if (-not $r.ok) { $r.error = "upsert -> $errUpsert   ||   clásico -> $($r.error)" }
  }
  if ($r.ok) {
    $est = $r.data.status
    if (-not $est) { $est = "creada" }
    Write-Host ("  OK     otp_login  ->  {0}" -f $est) -ForegroundColor Green
    $ok++
  } elseif ($r.error -match "already exists|ya existe|2388023") {
    Write-Host "  YA     otp_login  (ya existía, se deja como está)" -ForegroundColor DarkGray
    $ya++
  } else {
    Write-Host "  ERROR  otp_login" -ForegroundColor Red
    Write-Host ("         {0}" -f $r.error) -ForegroundColor Red
    if ($r.error -match "2388185|permission") {
      # Las de AUTHENTICATION están reservadas a negocios verificados: es la
      # categoría de los códigos de acceso y Meta no la abre a cualquiera.
      # Las de UTILITY sí se crean sin verificar, por eso pasaron las 15.
      Write-Host "         Falta la VERIFICACIÓN DEL NEGOCIO. Las plantillas de" -ForegroundColor Yellow
      Write-Host "         autenticación solo se abren a negocios verificados." -ForegroundColor Yellow
      Write-Host "         business.facebook.com -> Centro de seguridad -> Iniciar" -ForegroundColor Yellow
      Write-Host "         verificación. Tarda días; mientras tanto NO mapees 'otp'" -ForegroundColor Yellow
      Write-Host "         en el panel y los códigos salen por la bandeja manual." -ForegroundColor Yellow
    } else {
      Write-Host "         Si insiste: créala a mano en WhatsApp Manager -> Plantillas" -ForegroundColor Yellow
      Write-Host "         -> Crear -> Autenticación -> 'Copiar código', idioma $Idioma," -ForegroundColor Yellow
      Write-Host "         nombre exacto otp_login. La UI guía ese caso paso a paso." -ForegroundColor Yellow
    }
    $mal++
  }
}

# 2) Las de UTILITY (avisos operativos de una compra/venta ya en curso).
foreach ($p in $plantillas) {
  if ($Solo.Count -and $Solo -notcontains $p.name) { continue }
  Crear -Nombre $p.name -Cuerpo @{
    name = $p.name
    language = $Idioma
    category = "UTILITY"
    components = @(
      @{ type = "BODY"; text = $p.texto; example = @{ body_text = @(, [string[]]$p.ejemplos) } }
    )
  }
}

Write-Host ""
Write-Host ("Listo: {0} creadas, {1} ya existían, {2} con error." -f $ok, $ya, $mal) -ForegroundColor Cyan
Write-Host "Meta las aprueba en minutos (a veces tarda hasta 24 h)."
Write-Host ""
Write-Host "Ahora corre -Listar: ahí sale el estado de cada una y el JSON de mapeo" -ForegroundColor Yellow
Write-Host "armado SOLO con las aprobadas, que es el que va en Panel -> Config." -ForegroundColor Yellow
Write-Host ""
