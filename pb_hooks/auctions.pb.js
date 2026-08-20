/// <reference path="../pb_data/types.d.ts" />
//
// Subastas: envío de miembros (colección) + moderación (rutas).
// Cualquier miembro ENVÍA; un moderador APRUEBA y eso publica (§3.1).

// ---------- envío (create vía colección; el hook fuerza los campos) ----------

onRecordCreateRequest((e) => {
  const L = require(`${__hooks}/lib.js`);

  const auth = e.auth;
  if (!auth || auth.collection().name !== "users") {
    throw new ForbiddenError("Necesitas iniciar sesión.");
  }
  const bloqueo = L.bloqueoUsuario(auth);
  if (bloqueo) throw new ForbiddenError(`No puedes subastar: ${bloqueo}.`);

  const cfg = L.getConfig($app);
  if (cfg.getBool("pausada")) {
    throw new BadRequestError("La operación está en pausa temporal: no se reciben subastas nuevas.");
  }

  // Tope de pendientes por usuario (audit: la cola y el disco eran inundables)
  const pendientes = $app.findRecordsByFilter(
    "auctions", "vendedor = {:v} && (status = 'enviada' || status = 'rechazada')", "", 6, 0, { v: auth.id },
  ).filter(Boolean);
  if (pendientes.length >= 5) {
    throw new BadRequestError("Tienes 5 subastas pendientes de revisión; espera a que se publiquen o retira alguna.");
  }

  L.validarFechasSubasta(e.record);

  // Campos que el cliente no decide
  e.record.set("vendedor", auth.id);
  e.record.set("status", "enviada");
  // Zona: si el vendedor manda una (fase 3, cuando haya pestañas), tiene que
  // existir y estar activa — si no, se colarían subastas a una tienda cerrada
  // o inventada. Sin zona, la de casa.
  const zPedida = e.record.getString("zona");
  if (zPedida) {
    let z = null;
    try { z = $app.findRecordById("zonas", zPedida); } catch (_) { z = null; }
    if (!z || !z.getBool("activa")) throw new BadRequestError("Esa zona no existe o no está activa.");
    L.exigirAceptacionZona($app, auth, z);
  } else {
    const z = L.zonaPorDefecto($app);
    if (z) {
      e.record.set("zona", z.id);
      L.exigirAceptacionZona($app, auth, z);
    }
  }
  e.record.set("numero", 0);
  e.record.set("valor_referencia", 0);
  e.record.set("texto_formato", "");
  e.record.set("moderacion_nota", "");
  e.record.set("precio_actual", 0);
  e.record.set("lider", "");
  e.record.set("num_pujas", 0);
  e.record.set("ganador", "");
  e.record.set("extension_acumulada", 0);
  e.record.set("carton_depositado", false);
  // Strike de vendedor ×2 (§3.3): el cartón se deposita antes de publicar
  e.record.set("requiere_deposito", auth.getInt("strikes_vendedor") >= 2);

  e.next();

  L.logEvent($app, "subasta_enviada", {
    auction: e.record.id,
    user: auth.id,
    actor: auth.id,
    data: { titulo: e.record.getString("titulo") },
  });
}, "auctions");

// Re-envío tras corrección (update del vendedor sobre enviada/rechazada)
onRecordUpdateRequest((e) => {
  const L = require(`${__hooks}/lib.js`);

  const auth = e.auth;
  if (!auth) throw new ForbiddenError("Necesitas iniciar sesión.");
  if (L.esModerador(auth) && auth.id !== e.record.getString("vendedor")) {
    // La moderación no edita el contenido: aprueba o regresa con nota (rutas).
    throw new ForbiddenError("La moderación aprueba o regresa subastas; no las edita.");
  }

  const original = e.record.original();

  L.validarFechasSubasta(e.record);

  // Proteger campos administrados por el servidor
  e.record.set("vendedor", original.getString("vendedor"));
  // La zona NO se cambia editando: por aquí se saltaban la validación de zona
  // activa y la aceptación del reglamento que sí hace la creación. Para mover
  // un lote de tienda, se retira y se vuelve a enviar.
  e.record.set("zona", original.getString("zona"));
  e.record.set("status", "enviada"); // editar = volver a la cola de moderación
  e.record.set("numero", original.getInt("numero"));
  e.record.set("valor_referencia", 0);
  e.record.set("texto_formato", "");
  e.record.set("precio_actual", 0);
  e.record.set("lider", "");
  e.record.set("num_pujas", 0);
  e.record.set("ganador", "");
  e.record.set("extension_acumulada", 0);
  e.record.set("carton_depositado", original.getBool("carton_depositado"));
  e.record.set("requiere_deposito", original.getBool("requiere_deposito"));
  e.record.set("moderacion_nota", "");

  e.next();

  L.logEvent($app, "subasta_reenviada", {
    auction: e.record.id,
    user: auth.id,
    actor: auth.id,
  });
}, "auctions");

// ---------- moderación ----------

// Aprobar = fijar valor de referencia + asignar número + publicar (§3.1)
routerAdd("POST", "/api/x/mod/subastas/{id}/aprobar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = e.requestInfo().body;
  // El valor de referencia se puede dejar para después. Es la base de la
  // garantía por impago, no un requisito para publicar: exigirlo dejaba
  // subastas paradas en la cola nada más porque la app no supo reconocer el
  // nombre de la carta. Si se aprueba sin él, al cerrar lo fija el propio
  // remate y la moderación puede corregirlo mientras tanto.
  const crudoVR = body.valor_referencia;
  const sinVR = crudoVR === undefined || crudoVR === null || String(crudoVR).trim() === "";
  const valorRef = sinVR ? 0 : Math.trunc(Number(crudoVR));
  if (!sinVR && (!Number.isFinite(valorRef) || valorRef <= 0)) {
    throw new BadRequestError("El valor de referencia va en pesos y mayor que cero, o déjalo vacío para fijarlo después.");
  }

  let out = {};
  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    if (a.getString("status") !== "enviada") {
      throw new BadRequestError("Solo se aprueban subastas en cola (status: enviada).");
    }
    // Chequeo optimista: si el vendedor editó la subasta mientras el panel
    // la mostraba, no se aprueba contenido que la moderación no revisó.
    if (body.updated && String(body.updated) !== a.getString("updated")) {
      throw new BadRequestError("El vendedor modificó esta subasta mientras la revisabas; recarga la cola.");
    }
    // La bandera se calcula al ENVIAR, y los strikes pueden llegar después:
    // un vendedor con 1 strike manda cuatro cartones, se lleva el segundo
    // strike mientras están en cola, y las cuatro se publicaban sin depósito.
    // Manda lo que el vendedor es HOY, no lo que era cuando envió.
    const vendAprob = tx.findRecordById("users", L.relId(a, "vendedor"));
    const exigeDeposito = a.getBool("requiere_deposito") || vendAprob.getInt("strikes_vendedor") >= 2;
    if (exigeDeposito && !a.getBool("carton_depositado")) {
      throw new BadRequestError("Este vendedor tiene 2+ strikes: el cartón debe depositarse en el Red Rabbit antes de publicar (botón 'cartón depositado').");
    }
    a.set("requiere_deposito", exigeDeposito);
    const ends = L.parseDT(a.getString("ends_at"));
    if (ends.getTime() < Date.now() + 30 * 60 * 1000) {
      throw new BadRequestError("La fecha de término ya está encima o pasó; pide al vendedor corregirla.");
    }

    const cfg = L.getConfig(tx);

    // Si nadie configuró la URL pública, se detecta del propio request (detrás
    // de Caddy llegan Host y X-Forwarded-Proto correctos). Sin esto, el
    // anuncio saldría con la dirección local de respaldo.
    if (!cfg.getString("base_url")) {
      const proto = e.request.header.get("X-Forwarded-Proto") || "https";
      const host = String(e.request.host || "");
      if (host && !host.startsWith("127.0.0.1") && !host.startsWith("localhost")) {
        cfg.set("base_url", `${proto}://${host}`);
      }
    }

    // Cada tienda lleva su propia serie: la #001 de una no es la de la otra.
    // Si la zona no tiene contador (instalación vieja), se cae al de Config.
    const zAprob = L.zonaDe(tx, a);
    let numero;
    if (zAprob && zAprob.getInt("next_numero")) {
      numero = zAprob.getInt("next_numero");
      zAprob.set("next_numero", numero + 1);
      tx.save(zAprob);
    } else {
      numero = cfg.getInt("next_numero") || 1;
      cfg.set("next_numero", numero + 1);
      tx.save(cfg);
    }

    a.set("numero", numero);
    a.set("valor_referencia", valorRef);
    a.set("status", "activa");
    a.set("moderacion_nota", "");
    a.set("texto_formato", ""); // se genera ya con número asignado
    // Regla 16: los parámetros anti-snipe se CONGELAN al publicar — un cambio
    // de config posterior jamás altera una subasta ya iniciada
    a.set("as_ventana", cfg.getInt("antisnipe_ventana") || 180);
    a.set("as_extension", cfg.getInt("antisnipe_extension") || 180);
    a.set("as_tope", cfg.getInt("antisnipe_tope") || 1800);
    tx.save(a);

    a.set("texto_formato", L.textoFormato(cfg, a));
    tx.save(a);

    // Aviso al vendedor (audit: la aprobación era silenciosa fuera del Canal)
    try {
      const vendedor = tx.findRecordById("users", a.getString("vendedor"));
      L.enqueueWhatsApp(tx, {
        phone: vendedor.getString("phone"), plantilla: "subasta_aprobada",
        texto: L.msgs.subastaAprobada(cfg, a),
        params: L.tparams.subasta_aprobada(cfg, a),
        user: vendedor.id,
      });
    } catch (_) { /* vendedor sin teléfono localizable */ }

    L.logEvent(tx, "subasta_aprobada", {
      auction: a.id,
      user: a.getString("vendedor"),
      actor: e.auth.id,
      data: { numero: numero, valor_referencia: valorRef },
    });

    out = { ok: true, numero: numero, texto_formato: a.getString("texto_formato") };
  });

  return e.json(200, out);
}, $apis.requireAuth("users"));

// Corregir el valor de referencia con la subasta ya corriendo. Es la cifra de
// la que cuelga la garantía por impago (65 %), y la moderación la fija con lo
// que sabe en ese momento: si después aparece que la carta valía el doble —o
// que el 💎 se equivocó de impresión— hay que poder arreglarlo sin cancelar
// una subasta con gente pujando.
//
// El único momento en que se cierra es cuando la garantía YA se calculó: ese
// número vive en un payout y cambiar la base ahora lo dejaría mintiendo.
routerAdd("POST", "/api/x/mod/subastas/{id}/valor-referencia", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = e.requestInfo().body;
  const nuevo = Math.trunc(Number(body.valor_referencia));
  if (!Number.isFinite(nuevo) || nuevo <= 0) {
    throw new BadRequestError("El valor de referencia va en pesos y mayor que cero.");
  }

  let out = {};
  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // cada moderador, en su tienda
    const st = a.getString("status");
    if (st !== "activa" && st !== "cerrada") {
      throw new BadRequestError(
        "El valor de referencia se fija al aprobar y se corrige mientras la subasta corre o ya cerró.");
    }

    const conGarantia = tx.findRecordsByFilter(
      "payouts", 'order.auction = {:a} && tipo = "garantia"', "", 1, 0, { a: a.id },
    ).filter(Boolean);
    if (conGarantia.length) {
      throw new BadRequestError(
        "Esta subasta ya tiene una garantía calculada sobre el valor anterior. " +
        "Anula ese payout primero y vuelve a resolver el impago con la cifra nueva.");
    }

    const anterior = a.getInt("valor_referencia");
    a.set("valor_referencia", nuevo);
    tx.save(a);

    L.logEvent(tx, "valor_referencia_cambiado", {
      auction: a.id,
      user: a.getString("vendedor"),
      actor: e.auth.id,
      data: {
        anterior: anterior,
        nuevo: nuevo,
        motivo: String(body.motivo || "").slice(0, 200),
      },
    });
    out = { ok: true, valor_referencia: nuevo, anterior: anterior };
  });

  return e.json(200, out);
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/subastas/{id}/rechazar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const nota = String(e.requestInfo().body.nota || "").slice(0, 500);
  if (!nota) throw new BadRequestError("Escribe el comentario para el vendedor (qué corregir).");

  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    if (a.getString("status") !== "enviada") {
      throw new BadRequestError("Solo se regresan subastas en cola.");
    }
    a.set("status", "rechazada");
    a.set("moderacion_nota", nota);
    tx.save(a);

    // Aviso al vendedor: un rechazo silencioso muere en la cola (audit)
    const cfgR = L.getConfig(tx);
    try {
      const vendedor = tx.findRecordById("users", a.getString("vendedor"));
      L.enqueueWhatsApp(tx, {
        phone: vendedor.getString("phone"), plantilla: "subasta_regresada",
        texto: L.msgs.subastaRegresada(cfgR, a, nota),
        params: L.tparams.subasta_regresada(cfgR, a, nota),
        user: vendedor.id,
      });
    } catch (_) { /* sin teléfono */ }

    L.logEvent(tx, "subasta_rechazada", {
      auction: a.id, user: a.getString("vendedor"), actor: e.auth.id, data: { nota: nota },
    });
  });

  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Vendedor con 2+ strikes: registrar que el cartón ya quedó depositado
routerAdd("POST", "/api/x/mod/subastas/{id}/deposito", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    if (a.getString("status") !== "enviada") {
      throw new BadRequestError("El depósito previo se registra antes de aprobar.");
    }
    a.set("carton_depositado", true);
    tx.save(a);
    L.logEvent(tx, "carton_depositado_previo", { auction: a.id, actor: e.auth.id });
  });

  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Cancelar una subasta activa (moderación, con motivo)
routerAdd("POST", "/api/x/mod/subastas/{id}/cancelar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const motivo = String(e.requestInfo().body.motivo || "").slice(0, 500);
  if (!motivo) throw new BadRequestError("Indica el motivo de la cancelación.");

  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    if (a.getString("status") !== "activa") {
      throw new BadRequestError("Solo se cancelan subastas activas.");
    }
    a.set("status", "cancelada");
    a.set("moderacion_nota", motivo);
    tx.save(a);

    L.logEvent(tx, "subasta_cancelada", {
      auction: a.id, user: a.getString("vendedor"), actor: e.auth.id, data: { motivo: motivo },
    });

    // Avisar a TODOS los afectados (audit: solo se avisaba al líder): el
    // vendedor —normalmente el motivo de la cancelación— y cada postor único.
    const avisar = {};
    avisar[a.getString("vendedor")] =
      `Tu subasta #${L.numStr(a)} — ${a.getString("titulo")} fue cancelada por la moderación. Motivo: ${motivo}. Cualquier duda, por este chat.`;
    const pujas = tx.findRecordsByFilter("bids", "auction = {:a}", "-monto", 500, 0, { a: a.id }).filter(Boolean);
    for (const b of pujas) {
      const uid = b.getString("user");
      if (!avisar[uid]) {
        avisar[uid] = `La subasta #${L.numStr(a)} — ${a.getString("titulo")} fue cancelada por la moderación. Motivo: ${motivo}. Tu puja queda sin efecto.`;
      }
    }
    for (const uid of Object.keys(avisar)) {
      try {
        const u = tx.findRecordById("users", uid);
        L.enqueueWhatsApp(tx, {
          phone: u.getString("phone"),
          plantilla: "subasta_cancelada",
          texto: avisar[uid],
          user: u.id,
        });
      } catch (_) { /* usuario no localizable */ }
    }
  });

  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Anular una puja individual (audit "Después" 35): el dedazo de $3,000 por
// $300 ya no obliga a matar la subasta entera. La puja queda TACHADA en el
// historial público con su motivo (espíritu de la regla 15: transparencia,
// no borrado) y el precio/líder se recalculan desde las pujas vivas.
routerAdd("POST", "/api/x/mod/pujas/{id}/anular", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const motivo = String(e.requestInfo().body.motivo || "").slice(0, 200);
  if (!motivo) throw new BadRequestError("Indica el motivo (queda público en el historial).");

  let out = {};
  $app.runInTransaction((tx) => {
    const b = tx.findRecordById("bids", e.request.pathValue("id"));
    if (b.getBool("anulada")) throw new BadRequestError("Esa puja ya está anulada.");
    const a = tx.findRecordById("auctions", b.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    if (a.getString("status") !== "activa") {
      throw new BadRequestError("Solo se anulan pujas de subastas ACTIVAS (una cerrada se resuelve cancelando la orden).");
    }

    b.set("anulada", true);
    b.set("anulada_motivo", motivo);
    tx.save(b);

    // Recalcular líder/precio desde las pujas vivas
    const vivas = tx.findRecordsByFilter(
      "bids", "auction = {:a} && anulada != true", "-monto", 500, 0, { a: a.id },
    ).filter(Boolean);
    if (vivas.length) {
      a.set("precio_actual", vivas[0].getInt("monto"));
      a.set("lider", vivas[0].getString("user"));
    } else {
      a.set("precio_actual", 0);
      a.set("lider", "");
    }
    a.set("num_pujas", vivas.length);
    tx.save(a);

    // Aviso al pujador anulado
    try {
      const u = tx.findRecordById("users", b.getString("user"));
      L.enqueueWhatsApp(tx, {
        phone: u.getString("phone"), plantilla: "puja_anulada",
        texto: `La moderación anuló tu puja de ${L.fmtMoney(b.getInt("monto"))} en #${L.numStr(a)} — ${a.getString("titulo")}. Motivo: ${motivo}. Puedes volver a pujar si fue un error de dedo.`,
        user: u.id,
      });
    } catch (_) { /* sin usuario localizable */ }

    L.logEvent(tx, "puja_anulada", {
      auction: a.id, user: b.getString("user"), actor: e.auth.id,
      data: { monto: b.getInt("monto"), motivo: motivo, nuevo_precio: a.getInt("precio_actual") },
    });

    out = { ok: true, precio_actual: a.getInt("precio_actual"), num_pujas: a.getInt("num_pujas") };
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

// Sugerir el valor de referencia con el precio de mercado de la carta.
// Fuente: Scryfall (la base de datos estándar de MTG; su prices.usd es el
// precio de mercado de TCGplayer — la misma referencia con la que las
// tiendas, SCG incluida, fijan los suyos). Star City no tiene API pública y
// rasparlo se rompe con cada rediseño. La conversión usa el tipo de cambio
// del panel, y el resultado es una SUGERENCIA: el campo sigue siendo editable
// para ajustar por condición o criterio.
//
// Nunca truena por fallas externas — devuelve encontrado:false y la
// moderación escribe el valor a mano, como siempre pudo.
// El mismo 💎, pero para un LOTE: se le pega la lista de cartas (la que el
// vendedor puso en las notas, tal cual) y devuelve el desglose y la suma. Sin
// esto, cotizar un lote de 24 auras es abrir Scryfall 24 veces.
//
// Lo que no reconoce viaja en `no_encontradas`: un total al que le faltan
// cartas sin avisar es peor que no tener total.
routerAdd("POST", "/api/x/mod/precio-lote", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = new DynamicModel({ lista: "" });
  e.bindBody(body);
  const lista = String(body.lista || "").trim();
  if (!lista) throw new BadRequestError("Pega la lista de cartas del lote.");
  if (lista.length > 20000) throw new BadRequestError("La lista es demasiado larga.");

  const L2 = require(`${__hooks}/lote_lib.js`);
  const tc = L.tipoCambio($app);
  const r = L2.cotizarLote($app, lista, tc);
  if (!r.lineas) {
    return e.json(200, { encontrado: false, motivo: "No reconocí ninguna carta en esa lista." });
  }
  return e.json(200, {
    encontrado: r.cartas.length > 0,
    motivo: r.cartas.length ? "" : "Ninguna de esas líneas coincidió con una carta.",
    total_usd: r.total_usd,
    total_mxn: r.total_mxn,
    tipo_cambio: tc,
    cartas: r.cartas,
    no_encontradas: r.no_encontradas,
    interpretadas: r.interpretadas || [],
    lineas: r.lineas,
    piezas: r.piezas,
    bulk: r.bulk,
    fuente: "Scryfall · mercado TCGplayer",
  });
}, $apis.requireAuth("users"));

routerAdd("GET", "/api/x/mod/precio", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const crudo = String(e.request.url.query().get("q") || "").trim();
  if (!crudo) throw new BadRequestError("Falta el nombre de la carta.");

  // Si el título trae la edición entre paréntesis —"Sol Ring (C21)"— vale
  // oro: el mismo nombre cambia de precio brutalmente según la impresión.
  // Se miran TODOS los grupos, no solo el primero: en los títulos reales el
  // primero suele ser la condición o la cantidad ("Sol Ring [NM] (C21)").
  const NO_SON_EDICION = /^(nm|lp|mp|hp|dmg|sp|ex|gd|vg|po|mint|foil|holo|x?\d+x?)$/i;
  let set = "";
  const reSet = /[\(\[]\s*([A-Za-z0-9]{2,6})\s*[\)\]]/g;
  let mset;
  while ((mset = reSet.exec(crudo))) {
    if (!NO_SON_EDICION.test(mset[1])) { set = mset[1].toLowerCase(); break; }
  }

  // El resto del ruido que no es el nombre de la carta (condición, edición)
  // se poda antes del match difuso.
  const q = crudo
    .replace(/[\(\[][^\)\]]*[\)\]]/g, " ")
    .replace(/\b(NM|LP|MP|HP|DMG|PLAYED|SEALED|FOIL|HOLO|UNLIMITED|1ST|EDITION|ED\.?)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  if (!q) throw new BadRequestError("Falta el nombre de la carta.");

  // Se refresca solo (máx. 1 vez/día); si la fuente de cambio falla, usa el
  // último valor guardado.
  const tc = L.tipoCambio($app);

  // El título real casi nunca es el nombre pelón: trae la edición escrita con
  // letras, el estado, "playset", el año. L.resolverCarta prueba lo escrito y
  // luego va podando palabras, pero solo se queda con un recorte si el nombre
  // que vuelve comparte una palabra de verdad con lo preguntado — si no,
  // "Lote de 24 auras" contestaría "Depala, Pilot Exemplar" con toda la cara.
  const estado = {};
  const r = L.resolverCarta(q, set, 6, estado);
  if (!r) {
    return e.json(200, {
      encontrado: false,
      motivo: estado.contacto
        ? "No reconocí ninguna carta en ese título; escribe el valor a mano."
        : "Sin conexión con la fuente de precios; escríbelo a mano.",
    });
  }

  // Un foil no vale lo que el normal: si el título lo dice, ese es el precio.
  // "no foil" / "sin foil" / "non-foil" dicen justo lo contrario.
  const pideFoil = /\bfoil\b/i.test(crudo) && !/\b(no|non|sin)[\s-]*foil\b/i.test(crudo);
  // Puede volver una impresión distinta a la que se pidió: la que sí cotiza.
  const cot = L.precioConRespaldo(r.carta, pideFoil, estado);
  const carta = cot.carta;
  const precios = carta.prices || {};
  const usd = cot.usd;
  if (usd <= 0) {
    return e.json(200, { encontrado: false, motivo: `"${carta.name}" no tiene precio listado; escríbelo a mano.` });
  }

  return e.json(200, {
    encontrado: true,
    nombre: carta.name,
    set: carta.set_name || "",
    set_code: String(carta.set || "").toUpperCase(),
    numero: String(carta.collector_number || ""),
    usd: usd,
    mxn: Math.round(usd * tc),
    tipo_cambio: tc,
    es_foil: pideFoil || (!precios.usd && !!precios.usd_foil),
    // La app adivinó: que se vea con qué, para poder desconfiar de la cifra
    interpretado: !!r.interpretado,
    consulta: r.interpretado ? r.consulta : "",
    fuente: "Scryfall · mercado TCGplayer",
  });
}, $apis.requireAuth("users"));

// Borrar una subasta de raíz, con sus pujas, órdenes y payouts. No es la
// herramienta para arrepentirse de una venta —para eso están cancelar y
// anular, que dejan rastro— sino para sacar las pruebas de en medio antes de
// abrir la app al grupo.
routerAdd("POST", "/api/x/mod/subastas/{id}/eliminar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  // Borra sin dejar más rastro que el evento: herramienta del dueño
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");

  let out = {};
  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", e.request.pathValue("id"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    // Una activa tiene gente pujando ahora mismo: primero se cancela (que les
    // avisa) y ya después se borra si se quiere.
    if (a.getString("status") === "activa") {
      throw new BadRequestError("Cancela la subasta antes de borrarla: hay gente pujando en ella.");
    }
    const ficha = { numero: a.getInt("numero"), titulo: a.getString("titulo"), status: a.getString("status") };
    const n = L.borrarSubastaConRastro(tx, a);
    // El evento sobrevive a la subasta a propósito: es la única constancia de
    // que existió y de quién la borró.
    L.logEvent(tx, "subasta_eliminada", { actor: e.auth.id, data: Object.assign(ficha, n) });
    out = Object.assign({ ok: true }, n);
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

// Dejar la app como recién instalada para el lanzamiento: fuera las subastas
// de prueba y la numeración vuelve a #001, que es la que va a ver el grupo.
// No toca usuarios ni configuración — el moderador seguiría siendo moderador
// y las CLABEs y plantillas siguen puestas.
routerAdd("POST", "/api/x/mod/reset-lanzamiento", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");
  if (String(e.requestInfo().body.confirmar || "") !== "BORRAR TODO") {
    throw new BadRequestError('Escribe BORRAR TODO (así, en mayúsculas) para confirmar.');
  }

  let out = {};
  $app.runInTransaction((tx) => {
    const total = { subastas: 0, pujas: 0, ordenes: 0, payouts: 0, avisos: 0, eventos: 0, mensajes: 0 };
    // Se recorren los ids y se relee cada fila: borrar una subasta le suelta
    // el relist_of a la que la re-listó, así que las de la lista original
    // pueden quedar desactualizadas a media vuelta.
    const ids = tx.findRecordsByFilter("auctions", "id != ''", "", 1000, 0).filter(Boolean).map((a) => a.id);
    for (const id of ids) {
      let a = null;
      try { a = tx.findRecordById("auctions", id); } catch (_) { continue; }
      const n = L.borrarSubastaConRastro(tx, a);
      total.subastas++;
      for (const k of ["pujas", "ordenes", "payouts", "avisos", "eventos"]) total[k] += n[k];
    }
    // Los avisos sueltos (códigos de acceso que nadie llegó a usar) y la
    // bandeja de soporte también son ruido de las pruebas.
    for (const t of tx.findRecordsByFilter("tasks", "id != ''", "", 2000, 0).filter(Boolean)) {
      tx.delete(t); total.avisos++;
    }
    for (const s of tx.findRecordsByFilter("soporte", "id != ''", "", 2000, 0).filter(Boolean)) {
      tx.delete(s); total.mensajes++;
    }

    const cfg = L.getConfig(tx);
    cfg.set("next_numero", 1);
    tx.save(cfg);
    // Y la serie de CADA tienda: desde la fase 4 el contador vive en la zona,
    // así que reiniciar solo el de Config dejaría a las tiendas numerando
    // desde donde iban, con la base ya vacía.
    for (const z of tx.findRecordsByFilter("zonas", "id != ''", "", 200, 0).filter(Boolean)) {
      z.set("next_numero", 1);
      tx.save(z);
    }

    L.logEvent(tx, "reset_lanzamiento", { actor: e.auth.id, data: total });
    out = Object.assign({ ok: true }, total);
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

// Re-listar: duplica la subasta (mismas fotos) y la manda a la cola (§3.5)
routerAdd("POST", "/api/x/subastas/{id}/relistar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  const auth = e.auth;
  const bloqueo = L.bloqueoUsuario(auth);
  if (bloqueo) throw new ForbiddenError(`No puedes subastar: ${bloqueo}.`);

  const cfgChk = L.getConfig($app);
  if (cfgChk.getBool("pausada")) {
    throw new BadRequestError("La operación está en pausa temporal: no se reciben subastas nuevas.");
  }

  const body = e.requestInfo().body;
  const endsAt = L.parseDT(String(body.ends_at || ""));
  if (!endsAt || isNaN(endsAt.getTime()) || endsAt.getTime() < Date.now() + 60 * 60 * 1000) {
    throw new BadRequestError("Indica la nueva fecha de término (al menos 1 hora en el futuro).");
  }
  if (endsAt.getTime() > Date.now() + 60 * 24 * 3600 * 1000) {
    throw new BadRequestError("La fecha de término no puede pasar de 60 días.");
  }

  const orig = $app.findRecordById("auctions", e.request.pathValue("id"));
  if (orig.getString("vendedor") !== auth.id && !L.esModerador(auth)) {
    throw new ForbiddenError("Solo el vendedor puede re-listar su cartón.");
  }
  const pendRelist = $app.findRecordsByFilter(
    "auctions", "vendedor = {:v} && (status = 'enviada' || status = 'rechazada')", "", 6, 0, { v: orig.getString("vendedor") },
  ).filter(Boolean);
  if (pendRelist.length >= 5) {
    throw new BadRequestError("Hay 5 subastas pendientes de revisión de este vendedor; espera a que se publiquen.");
  }
  if (!["cerrada", "cancelada"].includes(orig.getString("status"))) {
    throw new BadRequestError("Solo se re-listan subastas ya cerradas o canceladas.");
  }
  // Un cartón, una subasta viva. Sin este candado, cada cierre sin venta
  // dejaba su botón de re-listar activo para siempre: se podía re-listar la
  // MISMA carta desde tres subastas viejas y publicar tres copias de un
  // cartón que solo existe una vez. La cadena sana es re-listar siempre desde
  // la última; solo una re-lista CANCELADA libera a su original.
  const yaRelistada = $app.findRecordsByFilter(
    "auctions", "relist_of = {:a} && status != 'cancelada'", "", 1, 0, { a: orig.id },
  ).filter(Boolean);
  if (yaRelistada.length) {
    const n = yaRelistada[0].getInt("numero");
    throw new BadRequestError(
      `Este cartón ya se re-listó${n > 0 ? ` como la #${String(n).padStart(3, "0")}` : ""}; ` +
      "si esa tampoco se vende, re-lístalo desde ella.");
  }
  // Si hubo venta entregada, el cartón ya no es del vendedor
  const ordenesVivas = $app.findRecordsByFilter(
    "orders",
    "auction = {:a} && (status = 'esperando_carton' || status = 'pendiente_pago' || status = 'pagada' || status = 'en_disputa' || status = 'reembolso_pendiente' || status = 'entregada' || status = 'entregada_por_resguardo' || status = 'impago' || status = 'impago_garantia' || status = 'oferta_2do_lugar')",
    "", 1, 0, { a: orig.id },
  );
  if (ordenesVivas.length) {
    throw new BadRequestError("Esta subasta tiene una orden en curso o concluida en venta/garantía; no se puede re-listar.");
  }

  // Copiar fotos del storage al récord nuevo
  const fsys = $app.newFilesystem();
  const files = [];
  try {
    const key = orig.baseFilesPath();
    for (const name of orig.getStringSlice("fotos")) {
      const reader = fsys.getReader(`${key}/${name}`);
      const bytes = toBytes(reader, 10000000);
      reader.close();
      files.push($filesystem.fileFromBytes(bytes, name));
    }
  } finally {
    fsys.close();
  }

  const col = $app.findCollectionByNameOrId("auctions");
  const nuevo = new Record(col);
  nuevo.set("vendedor", orig.getString("vendedor"));
    // Se queda en SU tienda: si no, el re-listado cae en la zona por defecto
    // y se cobra la comisión, los plazos y la cuenta de otra.
    nuevo.set("zona", orig.getString("zona"));
  nuevo.set("titulo", orig.getString("titulo"));
  nuevo.set("estado_carta", orig.getString("estado_carta"));
  nuevo.set("notas", orig.getString("notas"));
  nuevo.set("ends_at", L.toPB(endsAt));
  nuevo.set("monto_inicio", Math.trunc(Number(body.monto_inicio)) || orig.getInt("monto_inicio"));
  nuevo.set("incremento", Math.trunc(Number(body.incremento)) || orig.getInt("incremento"));
  nuevo.set("status", "enviada");
  nuevo.set("relist_of", orig.id);
  nuevo.set("requiere_deposito", auth.getInt("strikes_vendedor") >= 2);
  if (files.length) nuevo.set("fotos", files);
  $app.save(nuevo);

  L.logEvent($app, "subasta_relistada", {
    auction: nuevo.id, user: auth.id, actor: auth.id, data: { original: orig.id },
  });

  return e.json(200, { ok: true, id: nuevo.id });
}, $apis.requireAuth("users"));
