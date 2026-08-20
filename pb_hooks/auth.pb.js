/// <reference path="../pb_data/types.d.ts" />
//
// Registro/login por OTP de WhatsApp (regla 1), webhook del número de soporte,
// y rutas públicas varias (/api/x/tiempo, /api/x/info, /s/{num}).

// ---------- OTP ----------

routerAdd("POST", "/api/x/otp/solicitar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  const phone = String(e.requestInfo().body.phone || "").replace(/\D/g, "");
  if (!/^[0-9]{10}$/.test(phone)) {
    throw new BadRequestError("Escribe tu número de WhatsApp a 10 dígitos.");
  }

  // Ban por número de teléfono (regla 11)
  const baneados = $app.findRecordsByFilter("users", "phone = {:p} && estado = 'ban'", "", 1, 0, { p: phone });
  if (baneados.filter(Boolean).length) {
    throw new ForbiddenError("Este número no puede registrarse. Si crees que es un error, contacta a la moderación.");
  }

  const cfg = L.getConfig($app);
  const ip = e.realIP();

  // Anti-abuso. Los OTP viejos NO se borran aquí (verificar usa solo el más
  // reciente y un cron los limpia): así el conteo por número sí funciona.
  const hace10 = L.toPB(new Date(Date.now() - 10 * 60 * 1000));
  const hace1h = L.toPB(new Date(Date.now() - 3600 * 1000));
  const hace24h = L.toPB(new Date(Date.now() - 24 * 3600 * 1000));

  const recientes = $app.findRecordsByFilter("otps", "phone = {:p} && created >= {:d}", "", 5, 0, { p: phone, d: hace10 });
  if (recientes.filter(Boolean).length >= 3) {
    throw new TooManyRequestsError("Demasiados códigos pedidos. Espera unos minutos.");
  }
  // Techo diario por número: 432 mensajes/día a una víctima ya no es posible
  const delDia = $app.findRecordsByFilter("otps", "phone = {:p} && created >= {:d}", "", 11, 0, { p: phone, d: hace24h });
  if (delDia.filter(Boolean).length >= 10) {
    throw new TooManyRequestsError("Límite diario de códigos alcanzado para este número.");
  }
  // Límite por IP (5/hora): frena listas de números desde una sola conexión.
  // En dev_mode NO aplica: en local/demo todo viene de 127.0.0.1 y compartir
  // el contador estorba las pruebas. En producción (dev_mode OFF) sigue activo.
  if (ip && !cfg.getBool("dev_mode")) {
    const porIP = $app.findRecordsByFilter("otps", "ip = {:i} && created >= {:d}", "", 6, 0, { i: ip, d: hace1h });
    if (porIP.filter(Boolean).length >= 5) {
      throw new TooManyRequestsError("Demasiadas solicitudes desde esta conexión; intenta más tarde.");
    }
  }
  // Tope global (configurable desde el panel; súbelo la semana del
  // lanzamiento): frena el WhatsApp-bombing masivo contra terceros.
  const topeGlobal = cfg.getInt("otp_global_10min") || 30;
  const globales = $app.findRecordsByFilter("otps", "created >= {:d}", "", topeGlobal + 1, 0, { d: hace10 });
  if (globales.filter(Boolean).length >= topeGlobal) {
    throw new TooManyRequestsError("Servicio saturado; intenta en unos minutos.");
  }

  const code = $security.randomStringWithAlphabet(6, "0123456789");

  // El código se devuelve en la respuesta (y el frontend lo muestra) SOLO en:
  //  - desarrollo local con dev_mode, o
  //  - el BOOTSTRAP: el primerísimo registro cuando aún no existe ningún
  //    usuario. Es la única forma de crear al primer moderador sin WhatsApp
  //    configurado. En cuanto hay 1 usuario, jamás se devuelve en producción.
  const host = String(e.request.host || "").toLowerCase();
  const esLocal = host.startsWith("127.0.0.1") || host.startsWith("localhost");
  const bootstrap = $app.countRecords("users") === 0;
  const enClaro = (cfg.getBool("dev_mode") && esLocal) || bootstrap;

  // Login invertido (ver migración 1752900006): el código no sale de aquí, lo
  // manda el usuario desde su propio WhatsApp y el webhook lo reconoce. No se
  // encola nada: sin plantilla de autenticación aprobada, el mensaje saliente
  // rebotaría y solo ensuciaría la bandeja del panel.
  //
  // Se desactiva justo cuando no puede funcionar: en el bootstrap todavía no
  // hay número de soporte ni webhook —el primer moderador se quedaría fuera de
  // su propia instalación— y en local no hay Meta que mande nada.
  const soporte = String(cfg.getString("soporte_phone") || "").replace(/\D/g, "");
  const invertido = cfg.getBool("login_invertido") && !enClaro && !!soporte;

  let otpId = "";
  $app.runInTransaction((tx) => {
    const col = tx.findCollectionByNameOrId("otps");
    const r = new Record(col);
    r.set("phone", phone);
    r.set("code_hash", $security.sha256(code + phone));
    r.set("expires", L.toPB(new Date(Date.now() + 10 * 60 * 1000)));
    r.set("intentos", 0);
    r.set("ip", ip || "");
    // El propio registro lleva si le falta confirmación, en vez de que
    // /verificar vuelva a mirar la config: si alguien cambia el modo mientras
    // hay códigos vivos, cada uno se sigue rigiendo por como nació.
    r.set("confirmado", !invertido);
    tx.save(r);
    otpId = r.id;

    if (!invertido) {
      L.enqueueWhatsApp(tx, {
        phone: phone,
        plantilla: "otp",
        texto: L.msgs.otp(code),
        params: L.tparams.otp(code),
      });
    }
  });

  if (invertido) {
    // El código viaja al navegador de quien lo pidió, y está bien: saberlo no
    // sirve de nada si no puedes mandarlo DESDE ese WhatsApp, que es justo lo
    // que se está comprobando.
    const texto = L.msgs.otpEntrante(code);
    return e.json(200, {
      ok: true,
      modo: "invertido",
      otp_id: otpId,
      code: code,
      wa_link: L.waLink(cfg, soporte, texto),
      numero_soporte: soporte,
      texto_mensaje: texto,
      mensaje: "Mándanos este mensaje por WhatsApp y entras solo.",
    });
  }

  const out = { ok: true, mensaje: "Te enviamos un código por WhatsApp." };
  if (enClaro) out.dev_code = code;
  return e.json(200, out);
});

// Sondeo del login invertido: la pantalla de acceso pregunta aquí cada pocos
// segundos si ya llegó el mensaje. Va por ID —no por teléfono— para que nadie
// pueda espiar si un número ajeno está entrando ahora mismo.
routerAdd("GET", "/api/x/otp/estado", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const id = String(e.request.url.query().get("id") || "");
  if (!id) throw new BadRequestError("Falta el identificador.");

  let otp = null;
  try { otp = $app.findRecordById("otps", id); } catch (_) { otp = null; }
  // Al entrar se borran todos los códigos del número: que ya no exista es
  // señal de éxito en otra pestaña, no de error.
  if (!otp) return e.json(200, { existe: false, confirmado: false });

  const vivo = L.parseDT(otp.getString("expires")).getTime() >= Date.now();
  const confirmado = otp.getBool("confirmado") && vivo;
  const out = { existe: true, confirmado: confirmado, expirado: !vivo };

  // Qué formulario toca — SOLO después de confirmado: quien pregunta ya
  // demostró controlar ese WhatsApp, así que decirle "este número ya tiene
  // cuenta" no le cuenta nada que no sea suyo. Antes de confirmar no se
  // revela, para que el endpoint no sirva para averiguar qué números ajenos
  // están registrados. Con esto la pantalla pide alias y aceptación solo la
  // primera vez; las siguientes entra directo.
  if (confirmado) {
    const us = $app.findRecordsByFilter(
      "users", "phone = {:p}", "", 1, 0, { p: otp.getString("phone") },
    ).filter(Boolean);
    out.registrado = us.length > 0;
    // Cuentas de antes del checkbox: ya existen pero les falta la constancia
    // de aceptación; a esas se les enseña solo la casilla, sin el alias.
    out.falta_aceptar = us.length > 0 && !us[0].getString("acepto_at");
  }
  return e.json(200, out);
});

routerAdd("POST", "/api/x/otp/verificar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  const body = e.requestInfo().body;
  const phone = String(body.phone || "").replace(/\D/g, "");
  const code = String(body.code || "").replace(/\D/g, "");
  const alias = String(body.alias || "").trim().slice(0, 30);
  const acepta = body.acepta === true;
  if (!/^[0-9]{10}$/.test(phone) || !/^[0-9]{6}$/.test(code)) {
    throw new BadRequestError("Número o código inválido.");
  }
  let user = null;
  $app.runInTransaction((tx) => {
    // Solo cuenta el código MÁS RECIENTE del número (los viejos quedan
    // inertes hasta que el cron los limpie)
    const otps = tx.findRecordsByFilter("otps", "phone = {:p}", "-created", 1, 0, { p: phone }).filter(Boolean);
    if (!otps.length) {
      throw new BadRequestError("Pide primero tu código.");
    }
    const otp = otps[0];
    if (L.parseDT(otp.getString("expires")).getTime() < Date.now()) {
      tx.delete(otp);
      throw new BadRequestError("El código expiró; pide uno nuevo.");
    }
    if (otp.getInt("intentos") >= 5) {
      tx.delete(otp);
      throw new BadRequestError("Demasiados intentos; pide un código nuevo.");
    }
    if (otp.getString("code_hash") !== $security.sha256(code + phone)) {
      otp.set("intentos", otp.getInt("intentos") + 1);
      tx.save(otp);
      throw new BadRequestError("Código incorrecto.");
    }
    // Con login invertido el código lo tiene el navegador desde que lo pidió,
    // así que por sí solo no prueba nada: lo que da el acceso es que el
    // mensaje haya salido de ESE WhatsApp. Sin confirmación del webhook, no
    // se entra aunque el código sea correcto. (Los códigos del flujo clásico
    // nacen ya confirmados, así que esto no les aplica.)
    if (!otp.getBool("confirmado")) {
      throw new BadRequestError("Todavía no nos llega tu mensaje de WhatsApp. Mándalo y vuelve a intentar.");
    }
    // Un solo uso: al entrar se invalidan TODOS los códigos del número
    const todosOtp = tx.findRecordsByFilter("otps", "phone = {:p}", "", 20, 0, { p: phone }).filter(Boolean);
    for (const v of todosOtp) tx.delete(v);

    const existentes = tx.findRecordsByFilter("users", "phone = {:p}", "", 1, 0, { p: phone }).filter(Boolean);
    if (existentes.length) {
      user = existentes[0];
      if (user.getString("estado") === "ban") {
        throw new ForbiddenError("Esta cuenta está suspendida definitivamente.");
      }
      let cambio = false;
      if (alias && !user.getString("alias")) {
        // los reservados no aplican a la moderación (son SUS nombres)
        if (!L.esModerador(user) && L.esAliasReservado(alias)) {
          throw new BadRequestError("Ese alias está reservado; elige otro.");
        }
        user.set("alias", alias);
        cambio = true;
      }
      L.logEvent(tx, "login", { user: user.id, data: { ip: e.realIP() } });
      // Constancia de aceptación (§7): cuentas previas al checkbox la
      // registran en su siguiente entrada.
      if (!user.getString("acepto_at")) {
        if (!acepta) {
          throw new BadRequestError("Marca la casilla de aceptación de reglas y aviso de privacidad para continuar.");
        }
        user.set("acepto_at", L.toPB(new Date()));
        user.set("acepto_version", L.REGLAS_VERSION);
        L.logEvent(tx, "reglas_aceptadas", { user: user.id, data: { version: L.REGLAS_VERSION } });
        cambio = true;
      }
      if (cambio) tx.save(user);
    } else {
      // Checkbox obligatorio desde v1 (plan §7): sin aceptación no hay cuenta
      if (!acepta) {
        throw new BadRequestError("Para crear tu cuenta debes marcar que eres mayor de edad y aceptas las reglas y el aviso de privacidad.");
      }
      // El PRIMER usuario será moderador: los alias reservados son
      // precisamente los suyos, no se le bloquean
      const esPrimero = tx.countRecords("users") === 0;
      if (!esPrimero && L.esAliasReservado(alias)) {
        throw new BadRequestError("Ese alias está reservado; elige otro.");
      }
      const col = tx.findCollectionByNameOrId("users");
      user = new Record(col);
      user.set("phone", phone);
      user.set("alias", alias || `Miembro-${phone.slice(-4)}`);
      user.set("acepto_at", L.toPB(new Date()));
      user.set("acepto_version", L.REGLAS_VERSION);
      user.setEmail(`u${phone}@subastas.local`);
      user.setPassword($security.randomStringWithAlphabet(40, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"));
      user.setVerified(true);
      user.set("estado", "activo");
      user.set("strikes", 0);
      user.set("strikes_vendedor", 0);
      // Bootstrap: el PRIMER usuario registrado es ROOT (el dueño de la
      // instalación). Los moderadores Red Rabbit se asignan desde el panel.
      user.set("rol", esPrimero ? "root" : "miembro");
      // El índice único de alias (LOWER) revienta este save con el 400
      // genérico de PocketBase ("Something went wrong"), que en la pantalla
      // de registro no le dice nada a nadie — se descubrió registrando un
      // alias repetido en las pruebas. Se pregunta si el choque fue el alias
      // y se traduce; cualquier otra falla sigue su camino tal cual.
      try {
        tx.save(user);
      } catch (err) {
        const dup = arrayOf(new DynamicModel({ n: 0 }));
        tx.db().newQuery("SELECT COUNT(*) AS n FROM users WHERE LOWER(alias) = LOWER({:a})")
          .bind({ a: user.getString("alias") }).all(dup);
        if (dup.length && dup[0].n > 0) {
          throw new BadRequestError("Ese alias ya lo usa alguien más; elige otro.");
        }
        throw err;
      }

      // El checkbox del registro ES la aceptación del reglamento de la zona de
      // casa: en ese momento, esas SON las reglas que se le enseñaron. Sin
      // esto, un usuario recién registrado no podría ni pujar ni subastar —
      // se toparía con el "acepta el reglamento" de la fase 3 en su primer
      // clic, por algo que ya aceptó hace diez segundos.
      // A las OTRAS zonas sí entra leyendo: son otras reglas de verdad.
      const zCasa = L.zonaPorDefecto(tx);
      if (zCasa) {
        try {
          const colA = tx.findCollectionByNameOrId("aceptaciones");
          const ra = new Record(colA);
          ra.set("user", user.id);
          ra.set("zona", zCasa.id);
          ra.set("version", L.versionZona(zCasa));
          ra.set("ip", e.realIP() || "");
          tx.save(ra);
        } catch (_) { /* sin colección aún (instalación a medio migrar) */ }
      }

      // La IP queda en la caja negra desde el día 1: es lo único que permite
      // investigar multicuentas/pujas fantasma después (regla 11)
      L.logEvent(tx, "usuario_registrado", { user: user.id, data: { alias: user.getString("alias"), ip: e.realIP() } });
      L.logEvent(tx, "reglas_aceptadas", { user: user.id, data: { version: L.REGLAS_VERSION } });
    }
  });

  return $apis.recordAuthResponse(e, user, "otp");
});

// ---------- contraseña opcional ----------
//
// El ban por número (regla 11) también aplica al login con contraseña. El
// flujo OTP ya lo revisa por su cuenta; este hook cubre auth-with-password
// (y cualquier método futuro), porque PocketBase validaría las credenciales
// de un baneado sin chistar.
onRecordAuthRequest((e) => {
  if (e.record && e.record.getString("estado") === "ban") {
    throw new ForbiddenError("Esta cuenta está suspendida definitivamente.");
  }
  e.next();
}, "users");

// Definir (o cambiar) la contraseña propia. Va por ruta y no por el update
// estándar del SDK porque ese exige la contraseña anterior — que el usuario
// no conoce: su cuenta nació con un relleno aleatorio de 40 caracteres.
// Estar dentro de la sesión (que exigió WhatsApp o la contraseña anterior)
// es la prueba de identidad aquí.
routerAdd("POST", "/api/x/mi/password", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const pass = String(e.requestInfo().body.password || "");
  if (pass.length < 8 || pass.length > 72) {
    throw new BadRequestError("La contraseña debe tener entre 8 y 72 caracteres.");
  }

  $app.runInTransaction((tx) => {
    const u = tx.findRecordById("users", e.auth.id);
    u.setPassword(pass);
    u.set("password_propia", true);
    tx.save(u);
    // Sin datos: en la caja negra solo consta QUE la cambió, jamás cuál es
    L.logEvent(tx, "password_definida", { user: u.id });
  });

  // Cambiar la contraseña rota la llave de los tokens (toda otra sesión del
  // usuario muere — deseable si la cambió por sospecha). La SUYA se salva
  // devolviéndole un token recién emitido, que el frontend guarda.
  const fresco = $app.findRecordById("users", e.auth.id);
  return $apis.recordAuthResponse(e, fresco, "password");
}, $apis.requireAuth("users"));

// El usuario puede cambiar su alias desde el perfil (updateRule lo permite):
// aquí se bloquean los reservados (suplantar a la moderación/tienda). La
// unicidad la garantiza el índice único case-insensitive.
onRecordUpdateRequest((e) => {
  const L = require(`${__hooks}/lib.js`);
  const nuevo = e.record.getString("alias");
  const previo = e.record.original().getString("alias");
  if (nuevo !== previo && !L.esModerador(e.record) && L.esAliasReservado(nuevo)) {
    throw new BadRequestError("Ese alias está reservado; elige otro.");
  }
  e.next();
}, "users");

// ---------- webhook de WhatsApp (número de soporte, §5) ----------

routerAdd("GET", "/api/x/wa/webhook", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const cfg = L.getConfig($app);
  const q = e.request.url.query();
  // Se comparan sin espacios sobrantes: al copiar/pegar el token en Meta o en
  // el panel es fácil arrastrar un espacio invisible y la verificación fallaba
  // sin explicación.
  const esperado = String(cfg.getString("wa_verify_token") || "").trim();
  const recibido = String(q.get("hub.verify_token") || "").trim();
  if (q.get("hub.mode") === "subscribe" && esperado !== "" && recibido === esperado) {
    return e.string(200, q.get("hub.challenge"));
  }
  throw new ForbiddenError("Token de verificación inválido.");
});

routerAdd("POST", "/api/x/wa/webhook", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const cfg = L.getConfig($app);

  // Quién puede hablarle a este endpoint importa: desde que existe el login
  // invertido, un webhook falso no solo ensucia la bandeja de soporte, sino
  // que participa en autorizar accesos. Se admite por dos vías:
  //
  //  1. FIRMA (lo mejor): X-Hub-Signature-256 = HMAC-SHA256 del cuerpo crudo
  //     con el App Secret. Prueba que el mensaje viene de Meta y que nadie lo
  //     alteró por el camino.
  //  2. CLAVE EN LA URL: cuando Meta no deja llegar al App Secret —su diálogo
  //     de contraseña falla para algunas cuentas y no todos los paneles
  //     ofrecen "Reset"—, basta con poner la callback URL como
  //     .../api/x/wa/webhook?k=<wa_verify_token>. Meta conserva la query en
  //     cada POST. Protege menos que la firma (no garantiza integridad del
  //     cuerpo) pero cierra la puerta a quien solo conozca la dirección, y
  //     viaja cifrada dentro de HTTPS.
  //
  // Sin ninguna de las dos y con el modo API activo, se rechaza (fail-closed).
  const raw = readerToString(e.request.body, 5000000);
  const secreto = cfg.getString("wa_app_secret");
  let autenticado = false;
  if (secreto) {
    const firma = String(e.request.header.get("X-Hub-Signature-256") || "");
    const esperada = "sha256=" + $security.hs256(raw, secreto);
    if (!$security.equal(firma, esperada)) {
      throw new ForbiddenError("Firma inválida.");
    }
    autenticado = true;
  } else {
    const clave = String(cfg.getString("wa_verify_token") || "").trim();
    const recibida = String(e.request.url.query().get("k") || "").trim();
    autenticado = clave !== "" && recibida !== "" && $security.equal(recibida, clave);
    // El modo de envío decide cómo SALEN los mensajes; nunca debió decidir a
    // quién se le cree lo que ENTRA. Con el login invertido, un webhook sin
    // autenticar es entrar como quien sea: pides el OTP de alguien más (la
    // respuesta te lo da, porque el diseño asume que sin su WhatsApp no
    // sirve) y luego finges tú mismo el mensaje entrante que lo confirma. El
    // RUNBOOK manda a modo manual justo cuando se pierde la SIM, que es el
    // peor momento para dejar esa puerta abierta.
    if (!autenticado && (cfg.getString("whatsapp_mode") === "api" || cfg.getBool("login_invertido"))) {
      throw new ForbiddenError(
        "Sin App Secret, añade ?k=<webhook verify token> a la callback URL en Meta (o configura el App Secret).",
      );
    }
  }

  let body = {};
  try { body = JSON.parse(raw); } catch (_) { body = {}; }

  try {
    const entries = (body && body.entry) || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        const contactos = {};
        for (const c of value.contacts || []) {
          if (c.wa_id) contactos[c.wa_id] = (c.profile && c.profile.name) || "";
        }
        // Acuses de Meta (§ "no llegan siempre"): aceptar un mensaje NO es
        // entregarlo. Meta contesta 200 al recibirlo y AVISA DESPUÉS, por este
        // mismo webhook, si se entregó, se leyó o se cayó — y estrangula la
        // entrega por persona según qué tanto interactúa contigo, así que un
        // "te superaron" puede morir en silencio. Ese aviso se estaba tirando:
        // un mensaje que nunca llegó se veía idéntico a uno entregado.
        //
        // Solo se hace caso a lo que viene firmado por Meta: si no, cualquiera
        // que conozca la dirección podría marcar mensajes como entregados.
        if (autenticado) {
          const RANGO = { aceptado: 1, entregado: 2, leido: 3, fallido: 4 };
          const TRADUCE = { sent: "aceptado", delivered: "entregado", read: "leido", failed: "fallido" };
          for (const st of value.statuses || []) {
            try {
              const wamid = String(st.id || "");
              const estado = TRADUCE[String(st.status || "")];
              if (!wamid || !estado) continue;
              const tks = $app.findRecordsByFilter(
                "tasks", "wa_msg_id = {:w}", "", 1, 0, { w: wamid },
              ).filter(Boolean);
              if (!tks.length) continue;
              const t = tks[0];
              // Los acuses pueden llegar desordenados: no se retrocede de
              // "leído" a "entregado" por un paquete que se atravesó tarde.
              if ((RANGO[t.getString("entrega")] || 0) >= RANGO[estado]) continue;
              t.set("entrega", estado);
              if (estado === "fallido") {
                const err = (st.errors && st.errors[0]) || {};
                t.set("last_error", `Meta no lo entregó (${err.code || "?"}): ${String(err.title || err.message || "").slice(0, 200)}`);
                // A la bandeja, con su wa.me. Reintentar solo no sirve —Meta ya
                // decidió—, pero que se pueda mandar a mano sí.
                t.set("status", "error");
                L.logEvent($app, "whatsapp_no_entregado", {
                  user: t.getString("user") || undefined,
                  data: { plantilla: t.getString("plantilla"), codigo: err.code || 0, motivo: String(err.title || "").slice(0, 120) },
                });
              }
              $app.save(t);
            } catch (err) {
              console.log("[wa/webhook] acuse", String(err));
            }
          }
        }

        for (const m of value.messages || []) {
          const de = String(m.from || "");
          // Lo que llega no siempre es texto: los comprobantes de pago vienen
          // como foto o PDF. Antes se guardaba "[image no textual]" y el
          // archivo se quedaba en Meta (que lo borra a los 30 días), así que
          // la bandeja avisaba de un comprobante que ya nadie podía ver. Aquí
          // solo se deja la marca; bajarlo es cosa del cron `media` (Meta
          // reintenta el webhook si tardamos, y bajar un archivo son dos
          // peticiones más a Graph).
          const media = m.image || m.document || m.video || m.audio || m.sticker || null;
          const mediaId = (media && media.id) ? String(media.id) : "";
          const ETIQUETA = {
            image: "📷 Foto", document: "📄 Documento", video: "🎥 Video",
            audio: "🎤 Audio", sticker: "🙂 Sticker",
          };
          // Una reacción (👍 a un aviso) no es una consulta que atender: entra
          // ya marcada, si no la bandeja se llena de "[reaction]" que alguien
          // tiene que ir palomeando uno por uno.
          const esReaccion = String(m.type || "") === "reaction";
          const rotulo = esReaccion
            ? `${(m.reaction && m.reaction.emoji) || "👍"} Reacción a un mensaje`
            : (ETIQUETA[String(m.type || "")] || `[${m.type || "mensaje"}]`);
          const pie = (media && media.caption) ? String(media.caption) : "";
          const texto = (m.text && m.text.body) || (pie ? `${rotulo}: ${pie}` : rotulo);
          // guardamos el número local (los wa_id de MX llegan como 52/521 + 10 dígitos)
          const local = de.replace(/^521?/, "").slice(-10);

          // Para CONFIRMAR un acceso no basta con que coincidan los últimos 10
          // dígitos: recortar a ciegas hacía que un número extranjero cuyo
          // final coincidiera con el de la víctima confirmara el OTP de ella.
          // Se exige que el remitente venga con la lada de México; si no, el
          // mensaje entra a la bandeja de soporte pero no puede abrir sesión
          // de nadie.
          const soloDigitos = de.replace(/\D/g, "");
          const localVerificable = soloDigitos.indexOf("52") === 0
            ? soloDigitos.slice(2).replace(/^1/, "").slice(-10)
            : "";

          // Login invertido: si el mensaje trae un código pendiente DE ESTE
          // número, se da por bueno el acceso. Se busca por el remitente, no
          // por lo que el texto diga: reenviar el código de otro no sirve.
          // Y solo si la petición venía autenticada por Meta.
          let esLogin = false;
          if (cfg.getBool("login_invertido") && autenticado && localVerificable) {
            try { esLogin = L.confirmarOtpEntrante($app, localVerificable, texto); }
            catch (err) { console.log("[wa/webhook] otp entrante", String(err)); }
          }

          const col = $app.findCollectionByNameOrId("soporte");
          const s = new Record(col);
          s.set("de_phone", local);
          s.set("nombre", contactos[de] || "");
          s.set("texto", texto);
          s.set("payload", m);
          if (mediaId) s.set("media_status", "pendiente");
          // Un "mi código es 384021" no es una consulta que atender: entra ya
          // marcado para que la bandeja de soporte no se llene de ruido. Lo
          // mismo una reacción.
          s.set("atendido", esLogin || esReaccion);
          $app.save(s);
        }
      }
    }
  } catch (err) {
    console.log("[wa/webhook] error", String(err));
  }
  // Meta reintenta si no respondemos 200
  return e.json(200, { ok: true });
});

// ---------- bandeja outbox (modo manual §5) ----------

routerAdd("POST", "/api/x/mod/tasks/{id}/enviado", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("La bandeja de WhatsApp es del dueño.");
  const t = $app.findRecordById("tasks", e.request.pathValue("id"));
  if (!["pendiente", "error"].includes(t.getString("status"))) {
    throw new BadRequestError("Esta tarea ya está resuelta.");
  }
  t.set("status", "enviado");
  $app.save(t);
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Responder soporte DESDE el número oficial. El número de la Cloud API no
// tiene app de WhatsApp, así que sin esto la moderación contestaba con su
// número personal (el miembro escribía a un número y le respondía otro).
// Como el miembro acaba de escribir, su ventana de 24 h está abierta: la
// respuesta va como texto libre, sin plantilla y gratis.
routerAdd("POST", "/api/x/mod/soporte/{id}/responder", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("La bandeja de WhatsApp es del dueño.");

  const texto = String(e.requestInfo().body.texto || "").trim().slice(0, 3500);
  if (!texto) throw new BadRequestError("Escribe la respuesta.");

  const cfg = L.getConfig($app);
  if (cfg.getString("whatsapp_mode") !== "api" || !cfg.getString("wa_token") || !cfg.getString("wa_phone_id")) {
    throw new BadRequestError("Responder desde el número oficial requiere el modo Cloud API configurado; usa el botón de WhatsApp mientras tanto.");
  }

  const s = $app.findRecordById("soporte", e.request.pathValue("id"));
  const phone = String(s.getString("de_phone") || "").replace(/\D/g, "");
  if (!/^[0-9]{10}$/.test(phone)) {
    throw new BadRequestError("Este mensaje no trae un número al que responder.");
  }

  // Envío directo (no por el outbox): quien responde está viendo la pantalla
  // y necesita saber ahora si salió o no — un reintento en background solo
  // escondería el error.
  const lada = cfg.getString("pais_lada") || "52";
  let res = null;
  try {
    res = $http.send({
      url: `https://graph.facebook.com/v20.0/${cfg.getString("wa_phone_id")}/messages`,
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.getString("wa_token")}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: `${lada}${phone}`,
        type: "text",
        text: { body: texto },
      }),
      timeout: 15,
    });
  } catch (err) {
    throw new BadRequestError("No se pudo contactar a Meta; intenta de nuevo o usa el botón de WhatsApp.");
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const err = (res.json && res.json.error) || {};
    // 131047: la ventana de 24 h se cerró — el único error con arreglo claro
    if (err.code === 131047 || String(err.message || "").indexOf("24") !== -1) {
      throw new BadRequestError("Su ventana de 24 horas ya cerró; respóndele con el botón de WhatsApp normal.");
    }
    throw new BadRequestError(`Meta rechazó el envío: ${String(err.message || res.statusCode).slice(0, 180)}`);
  }

  // Respondido = atendido. El texto NO va a la caja negra: las conversaciones
  // de soporte se purgan a los 90 días (aviso de privacidad) y events no.
  s.set("atendido", true);
  $app.save(s);
  L.logEvent($app, "soporte_respondido", { actor: e.auth.id, data: { phone: phone, chars: texto.length } });

  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/tasks/{id}/cancelar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("La bandeja de WhatsApp es del dueño.");
  const t = $app.findRecordById("tasks", e.request.pathValue("id"));
  if (!["pendiente", "error"].includes(t.getString("status"))) {
    throw new BadRequestError("Esta tarea ya está resuelta.");
  }
  t.set("status", "cancelado");
  $app.save(t);
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/tasks/{id}/reintentar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("La bandeja de WhatsApp es del dueño.");
  const t = $app.findRecordById("tasks", e.request.pathValue("id"));
  if (t.getString("status") !== "error") {
    throw new BadRequestError("Solo se reintentan tareas en error.");
  }
  t.set("status", "pendiente");
  t.set("intentos", 0);
  t.set("next_retry", L.toPB(new Date()));
  $app.save(t);
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// ---------- rutas públicas ----------

// La hora oficial es la del servidor (regla 5): el cliente sincroniza offset
routerAdd("GET", "/api/x/tiempo", (e) => {
  return e.json(200, { epoch_ms: Date.now() });
});

// Salud operativa (audit: UptimeRobot solo veía HTTP 200 con los crons
// muertos). Monitor de keyword sobre "salud-ok"; cualquier cron sin latido o
// tasks en error cambia el texto y dispara la alerta.
routerAdd("GET", "/api/x/salud", (e) => {
  const now = Date.now();
  const boot = Number($app.store().get("hb_boot")) || 0;
  const graciaArranque = now - boot < 15 * 60 * 1000;
  const revisar = [["cierres", 5], ["plazos", 5], ["recordatorios", 25], ["outbox", 5],
    ["media", 5], ["purga", 26 * 60], ["resumen", 26 * 60]];
  const problemas = [];
  for (const par of revisar) {
    const hb = Number($app.store().get("hb_" + par[0])) || 0;
    if (!hb) {
      if (!graciaArranque) problemas.push(`${par[0]}: sin latido`);
      continue;
    }
    if (now - hb > par[1] * 60 * 1000) {
      problemas.push(`${par[0]}: sin latido hace ${Math.round((now - hb) / 60000)} min`);
    }
  }
  // Un aviso que Meta ACEPTÓ y luego no entregó también acaba en `error`, para
  // que se pueda reenviar a mano desde la bandeja. Pero eso no es que la app
  // esté caída: Meta estrangula la entrega a quien no le escribe seguido, así
  // que pasa solo y seguido. Si contara aquí, el monitor viviría en rojo — y un
  // monitor siempre rojo es un monitor que nadie mira. Se cuenta aparte y se
  // dice en el cuerpo, sin tumbar la salud.
  let errores = 0, noEntregados = 0;
  try {
    errores = $app.countRecords("tasks", $dbx.and($dbx.hashExp({ status: "error" }), $dbx.not($dbx.hashExp({ entrega: "fallido" }))));
    noEntregados = $app.countRecords("tasks", $dbx.hashExp({ status: "error", entrega: "fallido" }));
  } catch (_) { /* sin tabla aún */ }
  if (errores > 0) problemas.push(`tasks en error: ${errores}`);

  // Responde 503 cuando algo va mal: así un monitor HTTP normal (gratis en
  // UptimeRobot) alerta sin necesitar la función de keyword, que es de pago.
  if (problemas.length) {
    return e.string(503, "salud-atencion: " + problemas.join(" | "));
  }
  if (noEntregados > 0) return e.string(200, `salud-ok (${noEntregados} aviso(s) que Meta no entrego, en la bandeja)`);
  return e.string(200, "salud-ok");
});

// ---------- zonas: las pestañas y su reglamento (fase 3 de multi-zona) ----------

// Pública: quién es cada tienda, dónde entrega y a qué hora. Si quien pregunta
// tiene sesión, además le dice si ya aceptó el reglamento de cada una.
routerAdd("GET", "/api/x/zonas", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const zonas = $app.findRecordsByFilter("zonas", "activa = true", "+orden", 50, 0).filter(Boolean);
  // Una tienda apagada sigue teniendo subastas corriendo y órdenes vivas: si
  // no se puede consultar por id, el diálogo del reglamento saldría en blanco
  // y Mi cuenta no sabría a qué cuenta se paga esa compra.
  const zid = String(e.request.url.query().get("id") || "");
  if (zid && !zonas.some((z) => z.id === zid)) {
    try {
      const suelta = $app.findRecordById("zonas", zid);
      if (suelta) zonas.push(suelta);
    } catch (_) { /* id inventado: se ignora */ }
  }
  const auth = e.auth;
  const cfgZ = L.getConfig($app);
  return e.json(200, {
    zonas: zonas.map((z) => ({
      id: z.id,
      nombre: z.getString("nombre"),
      tienda: z.getString("tienda"),
      direccion: z.getString("direccion"),
      horario: z.getString("horario"),
      reglas_extra: z.getString("reglas_extra"),
      version: L.versionZona(z),
      // La que de verdad se va a cobrar: si la tienda no configuró su corte
      // completo, se hereda el general. Anunciar otra cosa en el reglamento
      // que el vendedor acepta sería mentirle.
      comision_pct: L.cortesZona(cfgZ, z).total,
      dias_carton: z.getInt("dias_carton") || 0,
      dias_pago: z.getInt("dias_pago") || 0,
      activa: z.getBool("activa"),
      aceptada: auth ? L.aceptoZona($app, auth.id, z) : false,
      // Los datos bancarios solo con sesión, igual que /api/x/info: sin esto
      // cualquiera se llevaba la CLABE, el banco y el NOMBRE DEL TITULAR de
      // cada tienda, que es justo el paquete para montar un cobro falso. Y con
      // la MISMA caída campo por campo que el mensaje de WhatsApp, para que la
      // pantalla no diga una cuenta distinta a la que se le mandó al comprador.
      pago: auth ? {
        clabe: z.getString("clabe_pago") || cfgZ.getString("clabe_pago"),
        cuenta: z.getString("cuenta_pago") || cfgZ.getString("cuenta_pago"),
        banco: z.getString("banco_pago") || cfgZ.getString("banco_pago"),
        titular: z.getString("titular_pago") || cfgZ.getString("titular_pago"),
        // A quién se le manda el comprobante: un humano de ESTA tienda, no el
        // número de la Cloud API del que salen los avisos.
        contacto: L.contactoPhone(cfgZ, z),
      } : null,
    })),
  });
});

// Aceptar el reglamento de una zona. La constancia queda con zona, versión,
// fecha e IP: si mañana hay un reclamo, hay que poder decir qué aceptó y
// cuándo. Repetirla no duplica nada (índice único).
routerAdd("POST", "/api/x/zonas/{id}/aceptar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const auth = e.auth;
  if (!auth) throw new ForbiddenError("Necesitas iniciar sesión.");

  let z;
  try { z = $app.findRecordById("zonas", e.request.pathValue("id")); }
  catch (_) { throw new NotFoundError("Esa zona no existe."); }
  // Aceptar el reglamento de una tienda apagada NO se bloquea: lo que debe
  // seguir cerrado es mandar cartón nuevo ahí, y de eso se encarga el hook de
  // creación. Cuando una tienda se apaga con subastas corriendo, quien nunca
  // había pujado ahí chocaba contra el 428 "acepta el reglamento", le daba a
  // aceptar y le rebotaba "esa zona no está activa": no podía pujar nunca, y
  // la subasta cerraba más barata sin que nadie entendiera por qué.

  const ver = L.versionZona(z);
  if (!L.aceptoZona($app, auth.id, z)) {
    const col = $app.findCollectionByNameOrId("aceptaciones");
    const r = new Record(col);
    r.set("user", auth.id);
    r.set("zona", z.id);
    r.set("version", ver);
    r.set("ip", e.realIP() || "");
    try { $app.save(r); } catch (_) { /* carrera: ya quedó */ }
    L.logEvent($app, "reglamento_zona_aceptado", {
      user: auth.id, actor: auth.id, data: { zona: z.id, version: ver },
    });
  }
  return e.json(200, { ok: true, zona: z.id, version: ver });
}, $apis.requireAuth("users"));

// Mis constancias: qué reglamentos acepté y cuándo (sale en Mi cuenta)
routerAdd("GET", "/api/x/mis-reglamentos", (e) => {
  const L = require(`${__hooks}/lib.js`); // las VMs ejecutoras no ven el módulo de fuera
  const auth = e.auth;
  if (!auth) throw new ForbiddenError("Necesitas iniciar sesión.");
  const filas = $app.findRecordsByFilter("aceptaciones", "user = {:u}", "-created", 100, 0, { u: auth.id }).filter(Boolean);
  const out = [];
  for (const f of filas) {
    const zid = L.relId(f, "zona");
    let z = null;
    try { if (zid) z = $app.findRecordById("zonas", zid); } catch (_) { /* zona borrada */ }
    out.push({
      zona: zid,
      nombre: z ? z.getString("nombre") : "(zona dada de baja)",
      tienda: z ? z.getString("tienda") : "",
      version: f.getString("version"),
      // versionZona() cae a la general cuando la zona no fijó la suya: sin
      // esto, una zona recién creada reporta "no vigente" sin que nadie haya
      // cambiado un reglamento.
      vigente: z ? (f.getString("version") === L.versionZona(z)) : false,
      fecha: f.getString("created"),
    });
  }
  return e.json(200, { reglamentos: out });
}, $apis.requireAuth("users"));

routerAdd("GET", "/api/x/info", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const cfg = L.getConfig($app);
  const out = {
    nombre_app: cfg.getString("nombre_app"),
    pausada: cfg.getBool("pausada"),
    reapertura: cfg.getString("reapertura"),
    aviso_pausa: cfg.getString("aviso_pausa"),
    horario_red_rabbit: cfg.getString("horario_red_rabbit"),
    canal_url: cfg.getString("canal_url"),
    soporte_phone: cfg.getString("soporte_phone"),
    // El humano al que se le manda el comprobante y las dudas. Es OTRO número:
    // el de arriba es el de la Cloud API y del otro lado no hay nadie leyendo.
    contacto_phone: cfg.getString("contacto_phone"),
    pais_lada: cfg.getString("pais_lada") || "52",
    comision_pct: cfg.getFloat("comision_pct"),
    // La bandeja del panel decide su UI con esto. Va aquí y no en el Config
    // (que es root-only) para que los moderadores Red Rabbit la vean bien;
    // saber si la app manda sola no revela ningún secreto.
    modo_envio: cfg.getString("whatsapp_mode") || "manual",
    antisnipe: {
      ventana: cfg.getInt("antisnipe_ventana"),
      extension: cfg.getInt("antisnipe_extension"),
      tope: cfg.getInt("antisnipe_tope"),
    },
    plazos: {
      carton_dias: cfg.getInt("plazo_carton_dias"),
      pago_dias: cfg.getInt("plazo_pago_dias"),
      prorroga_dias: cfg.getInt("prorroga_dias"),
      prorroga_max_dias: cfg.getInt("prorroga_max_dias"),
      recoleccion_dias: cfg.getInt("recoleccion_dias"),
      cancelacion_horas: cfg.getInt("cancelacion_horas") || 24,
    },
  };
  // Instrucciones de pago solo para usuarios con sesión
  if (e.auth) {
    out.pago = {
      clabe: cfg.getString("clabe_pago"),
      cuenta: cfg.getString("cuenta_pago"),
      banco: cfg.getString("banco_pago"),
      titular: cfg.getString("titular_pago"),
    };
  }
  return e.json(200, out);
});

// Link corto del anuncio: https://dominio/s/047 → página de la subasta
routerAdd("GET", "/s/{num}", (e) => {
  const crudo = String(e.request.pathValue("num") || "");
  // Con varias tiendas, cada una lleva su propia serie: "/s/001" ya no
  // identifica nada. Los enlaces nuevos llevan el id del registro.
  if (/^[a-z0-9]{15}$/.test(crudo)) return e.redirect(302, `/subasta.html?id=${crudo}`);
  // Los /s/047 ya pegados en el grupo de Cuernavaca siguen funcionando,
  // anclados a la tienda de casa, que es donde se publicaron.
  const num = parseInt(crudo, 10);
  if (!Number.isFinite(num) || num <= 0) throw new NotFoundError("Subasta no encontrada.");
  return e.redirect(302, `/subasta.html?n=${num}`);
});
