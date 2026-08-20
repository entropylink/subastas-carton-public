/// <reference path="../pb_data/types.d.ts" />
//
// Rutas de la máquina de estados de órdenes (§4.2): botones de moderación,
// acciones del comprador/vendedor, segunda oportunidad, pausa, libro y config.

// ============================ MODERACIÓN ============================

routerAdd("POST", "/api/x/mod/ordenes/{id}/carton-recibido", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    D.cartonRecibido(tx, L.getConfig(tx), o, e.auth.id);
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/pago-confirmado", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = e.requestInfo().body;
  const metodo = String(body.metodo || "spei");
  // §10 "monto SPEI distinto al exacto": se registra el monto real y la nota
  const montoRecibido = Math.trunc(Number(body.monto_recibido)) || 0;
  const nota = String(body.nota || "").slice(0, 300);
  // La clave de rastreo del SPEI: era el ÚNICO movimiento de dinero de la app
  // sin evidencia (los payouts sí la tienen). Se limpia a alfanumérico porque
  // acaba impresa en el expediente que se enseña en un reclamo.
  const referencia = String(body.referencia || "").replace(/[^A-Za-z0-9\-]/g, "").slice(0, 60);
  let codigo = "";
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    D.marcarPagada(tx, L.getConfig(tx), o, metodo, e.auth.id, {
      montoRecibido: montoRecibido, nota: nota, referencia: referencia,
    });
    codigo = o.getString("codigo_recoleccion");
  });
  return e.json(200, { ok: true, codigo: codigo });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/entregado", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "pagada") {
      throw new BadRequestError("Solo se entregan órdenes pagadas (las disputas se resuelven aparte).");
    }
    D.entregar(tx, L.getConfig(tx), o, e.auth.id, false);
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/disputa", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const nota = String(e.requestInfo().body.nota || "").slice(0, 500);
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "pagada") {
      throw new BadRequestError("La disputa se abre en la entrega, sobre una orden pagada.");
    }
    o.set("status", "en_disputa");
    if (nota) o.set("motivo", nota);
    tx.save(o);
    L.logEvent(tx, "disputa_abierta", {
      auction: o.getString("auction"), order: o.id,
      user: o.getString("comprador"), actor: e.auth.id, data: { nota: nota },
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/resolver-disputa", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = e.requestInfo().body;
  const resultado = String(body.resultado || "");
  const nota = String(body.nota || "").slice(0, 500);
  if (!["entregar", "reembolsar"].includes(resultado)) {
    throw new BadRequestError("Resultado inválido: entregar o reembolsar.");
  }

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "en_disputa") {
      throw new BadRequestError("La orden no está en disputa.");
    }
    const cfg = L.getConfig(tx);
    L.logEvent(tx, "disputa_resuelta", {
      auction: o.getString("auction"), order: o.id, actor: e.auth.id,
      data: { resultado: resultado, nota: nota },
    });
    if (resultado === "entregar") {
      D.entregar(tx, cfg, o, e.auth.id, false);
    } else {
      D.iniciarReembolso(tx, cfg, o, e.auth.id, nota || "procede reclamo de condición");
    }
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Prórroga (§3.3.4): +7 días, máximo 14 desde la recepción del cartón
routerAdd("POST", "/api/x/mod/ordenes/{id}/prorroga", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const forzar = !!e.requestInfo().body.forzar;
  let nueva = "";
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "pendiente_pago") {
      throw new BadRequestError("Solo hay prórroga sobre órdenes pendientes de pago.");
    }
    if (o.getBool("prorroga") && !forzar) {
      throw new BadRequestError("Esta orden ya usó su prórroga (usa 'forzar' solo si de verdad procede).");
    }
    const cfg = L.getConfig(tx);
    const payDeadline = L.parseDT(o.getString("pay_deadline"));
    const recibido = L.parseDT(o.getString("carton_recibido_at"));
    const dias = cfg.getInt("prorroga_dias") || 7;
    const maxDias = cfg.getInt("prorroga_max_dias") || 14;

    // El tope global (14 días) se escribió cuando el plazo de pago era 7 para
    // todos. Una tienda con "días para pagar: 14" ya nace en el tope, así que
    // la prórroga de la regla 9 no se podía otorgar NUNCA: quien avisaba a
    // tiempo, como pide el reglamento, acababa con strike por impago. El tope
    // nunca puede quedar por debajo del plazo propio de la tienda + la
    // prórroga; con el 7+7 de siempre esto da 14 y nada cambia.
    const diasPagoZona = L.plazoZona(cfg, L.zonaDe(tx, o), "dias_pago", "plazo_pago_dias", 7);
    const topeDias = Math.max(maxDias, diasPagoZona + dias);

    let target = L.addDays(payDeadline, dias);
    if (!forzar) {
      const tope = L.addDays(recibido, topeDias);
      if (target.getTime() > tope.getTime()) target = tope;
      if (target.getTime() <= payDeadline.getTime()) {
        throw new BadRequestError(`El plazo ya está en el máximo (${topeDias} días desde la recepción del cartón).`);
      }
    }

    o.set("pay_deadline", L.toPB(target));
    o.set("prorroga", true);
    o.set("prorroga_solicitada", false);
    o.set("recordatorios", {}); // recordatorios frescos para el nuevo plazo
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    const comprador = tx.findRecordById("users", o.getString("comprador"));
    L.enqueueWhatsApp(tx, {
      phone: comprador.getString("phone"),
      plantilla: "prorroga_otorgada",
      texto: L.msgs.prorrogaOtorgada(cfg, o, a),
      params: L.tparams.prorroga_otorgada(cfg, o, a),
      order: o.id, user: comprador.id,
    });
    L.logEvent(tx, "prorroga_otorgada", {
      auction: a.id, order: o.id, user: comprador.id, actor: e.auth.id,
      data: { pay_deadline: o.getString("pay_deadline"), forzada: forzar },
    });
    nueva = o.getString("pay_deadline");
  });
  return e.json(200, { ok: true, pay_deadline: nueva });
}, $apis.requireAuth("users"));

// Recordatorio manual 📣 (12/ago/2026): el cron ya recuerda solo, pero cada
// aviso automático sale UNA vez; cuando alguien se hace el occiso, moderación
// necesita poder insistir a mano. Reutiliza las MISMAS plantillas del cron
// (recordatorio_carton / recordatorio_pago, aprobadas en Meta desde la
// primera ronda) para no estrenar otra ronda del 131047, y NO toca las marcas
// `recordatorios` de la orden: lo manual es extra, no se come el aviso
// automático que sigue pendiente.
//   modo "app"  → encola por el bot. Solo root: el número oficial es suyo.
//   modo "link" → NO manda nada; devuelve el texto canónico (tienda y plazos
//                 reales, los mismos del cron) para abrir wa.me desde el
//                 teléfono de quien modera.
routerAdd("POST", "/api/x/mod/ordenes/{id}/recordatorio", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");
  const modo = String((e.requestInfo().body || {}).modo || "link");
  if (modo === "app" && !L.esRoot(e.auth)) {
    throw new ForbiddenError("Del WhatsApp de la app solo manda el root; abre el chat desde tu teléfono.");
  }

  let out = null;
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    const st = o.getString("status");
    const cfg = L.getConfig(tx);
    const a = tx.findRecordById("auctions", o.getString("auction"));

    let plantilla, texto, params, destinoCampo;
    if (st === "esperando_carton") {
      plantilla = "recordatorio_carton"; destinoCampo = "vendedor";
      texto = L.msgs.recordatorioCartonVendedor(cfg, o, a);
      params = L.tparams.recordatorio_carton(cfg, o, a);
    } else if (st === "pendiente_pago") {
      // El "vence HOY / mañana / el <fecha>" con los mismos cortes del cron,
      // para que el recordatorio manual diga lo mismo que diría el automático.
      const deadline = L.parseDT(o.getString("pay_deadline")).getTime();
      const restante = Date.now() >= deadline - 12 * 3600 * 1000 ? "HOY"
        : (Date.now() >= deadline - 24 * 3600 * 1000 ? "mañana"
          : `el ${L.fmtFechaCortaMX(new Date(deadline))}`);
      plantilla = "recordatorio_pago"; destinoCampo = "comprador";
      texto = L.msgs.recordatorioPago(cfg, o, a, restante);
      params = L.tparams.recordatorio_pago(cfg, o, a, restante);
    } else {
      throw new BadRequestError("Solo se recuerda el cartón (esperando cartón) o el pago (pendiente de pago).");
    }

    const destino = tx.findRecordById("users", o.getString(destinoCampo));
    let conPlantilla = false;
    if (modo === "app") {
      // El mismo criterio del worker: mapeada en config.wa_templates sale como
      // template (llega aun fuera de la ventana de 24 h); sin mapear, texto
      // libre. Se responde cuál fue para que el toast no prometa de más.
      let mapeo = {};
      try { mapeo = JSON.parse(cfg.getString("wa_templates") || "{}"); } catch (_) { mapeo = {}; }
      conPlantilla = !!(mapeo[plantilla] && mapeo[plantilla].name);
      L.enqueueWhatsApp(tx, {
        phone: destino.getString("phone"), plantilla: plantilla,
        texto: texto, params: params, order: o.id, user: destino.id,
      });
    }
    L.logEvent(tx, "recordatorio_manual", {
      auction: a.id, order: o.id, user: destino.id, actor: e.auth.id,
      data: { plantilla: plantilla, via: modo === "app" ? "bot" : "wa.me" },
    });
    out = { ok: true, con_plantilla: conPlantilla, phone: destino.getString("phone"), texto: texto };
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

// Cancelación por moderación con motivo (§4.2)
routerAdd("POST", "/api/x/mod/ordenes/{id}/cancelar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const motivo = String(e.requestInfo().body.motivo || "").slice(0, 500);
  if (!motivo) throw new BadRequestError("Indica el motivo.");

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    const st = o.getString("status");
    const cfg = L.getConfig(tx);

    if (st === "esperando_carton" || st === "pendiente_pago") {
      o.set("status", "cancelada");
      o.set("motivo", motivo);
      tx.save(o);
      const a = tx.findRecordById("auctions", o.getString("auction"));
      L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
      for (const campo of ["comprador", "vendedor"]) {
        const u = tx.findRecordById("users", o.getString(campo));
        L.enqueueWhatsApp(tx, {
          phone: u.getString("phone"),
          plantilla: "orden_cancelada",
          texto: `La orden de #${L.numStr(a)} — ${a.getString("titulo")} fue cancelada por la moderación. Motivo: ${motivo}.`,
          order: o.id, user: u.id,
        });
      }
      L.logEvent(tx, "orden_cancelada_mod", {
        auction: o.getString("auction"), order: o.id, actor: e.auth.id, data: { motivo: motivo },
      });
    } else if (st === "pagada") {
      D.iniciarReembolso(tx, cfg, o, e.auth.id, motivo);
    } else {
      throw new BadRequestError("Desde este estado no se cancela (entregada y reembolsada son finales).");
    }
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Payout transferido y marcado (venta / garantía / reembolso)
routerAdd("POST", "/api/x/mod/payouts/{id}/pagado", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const body = e.requestInfo().body;
  $app.runInTransaction((tx) => {
    const p = tx.findRecordById("payouts", e.request.pathValue("id"));
    L.exigirZona(e.auth, p); // fase 2: cada moderador, en su zona
    if (p.getString("status") !== "pendiente") {
      throw new BadRequestError("Este payout ya está marcado.");
    }
    if (p.getString("tipo") === "garantia") {
      const pagador = String(body.pagador || "");
      if (!["tienda", "moderador", "miembro"].includes(pagador)) {
        throw new BadRequestError("Registra quién cubre la garantía (tienda/moderador/miembro): el cartón pasa a esa persona.");
      }
      p.set("pagador", pagador);
      p.set("pagador_detalle", String(body.pagador_detalle || "").slice(0, 120));
    }
    // La vía es obligatoria: sin ella el libro no cuadra contra el banco ni
    // contra la caja del Red Rabbit (audit item 5)
    const via = String(body.via || "");
    if (!["spei", "efectivo"].includes(via)) {
      throw new BadRequestError("Registra la vía del pago: spei o efectivo.");
    }
    p.set("pagado_via", via);
    p.set("status", "pagado");
    p.set("pagado_at", L.toPB(new Date()));
    p.set("evidencia", String(body.evidencia || "").slice(0, 300));
    tx.save(p);

    // El reembolso pagado cierra la orden (→ reembolsada; el cartón regresa
    // al vendedor y queda re-listable)
    if (p.getString("tipo") === "reembolso") {
      const o = tx.findRecordById("orders", p.getString("order"));
      L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
      if (o.getString("status") === "reembolso_pendiente") {
        o.set("status", "reembolsada");
        tx.save(o);
      }
    }

    // La CLABE se congela AQUÍ: users.clabe se edita desde Mi cuenta, así que
    // la de la ficha es la de hoy, no la cuenta a la que se transfirió. Sin el
    // snapshot, un cambio de cuenta posterior deja el expediente afirmando un
    // destino que nunca recibió ese dinero. Y va `auction` para que el 🕵️ de
    // la SUBASTA también muestre sus pagos, no solo el de la orden.
    let clabeDestino = "", auctionId = "";
    try {
      clabeDestino = tx.findRecordById("users", p.getString("beneficiario")).getString("clabe");
      auctionId = tx.findRecordById("orders", p.getString("order")).getString("auction");
    } catch (_) { /* beneficiario u orden borrados: el evento igual se escribe */ }
    L.logEvent(tx, "payout_pagado", {
      auction: auctionId, order: p.getString("order"), user: p.getString("beneficiario"), actor: e.auth.id,
      data: {
        payout: p.id, tipo: p.getString("tipo"), monto: p.getFloat("monto"),
        pagado_via: via, evidencia: p.getString("evidencia"),
        pagador: p.getString("pagador"), pagador_detalle: p.getString("pagador_detalle"),
        com_moderador: p.getFloat("com_moderador"), com_tienda: p.getFloat("com_tienda"),
        clabe_destino: clabeDestino,
      },
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Anular un payout pendiente (correcciones; audit "no hay deshacer")
routerAdd("POST", "/api/x/mod/payouts/{id}/anular", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const motivo = String(e.requestInfo().body.motivo || "").slice(0, 300);
  if (!motivo) throw new BadRequestError("Indica el motivo de la anulación.");

  $app.runInTransaction((tx) => {
    const p = tx.findRecordById("payouts", e.request.pathValue("id"));
    L.exigirZona(e.auth, p); // fase 2: cada moderador, en su zona
    if (p.getString("status") !== "pendiente") {
      throw new BadRequestError("Solo se anulan payouts pendientes (uno pagado es una transferencia real).");
    }
    const tipo = p.getString("tipo");
    p.set("status", "cancelado");
    // Se ANEXA en vez de sobrescribir: la evidencia previa (la referencia de
    // la transferencia, por ejemplo) es justo lo que hace falta para rastrear
    // qué pasó con ese dinero, y borrarla al anular la perdía para siempre.
    const evidenciaPrevia = p.getString("evidencia");
    p.set("evidencia", `${evidenciaPrevia ? evidenciaPrevia + " · " : ""}[anulado] ${motivo}`.slice(0, 300));
    tx.save(p);

    const o = tx.findRecordById("orders", p.getString("order"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (tipo === "venta") {
      throw new BadRequestError("El payout de venta se anula con 'deshacer entrega' sobre la orden.");
    } else if (tipo === "garantia" && o.getString("status") === "impago_garantia") {
      o.set("status", "impago"); // el vendedor (o moderación) vuelve a elegir
      tx.save(o);
    } else if (tipo === "reembolso" && o.getString("status") === "reembolso_pendiente") {
      o.set("status", "pagada"); // moderación re-decide la disputa/cancelación
      tx.save(o);
    }
    L.logEvent(tx, "payout_anulado", {
      auction: o.getString("auction"), order: o.id, user: p.getString("beneficiario"), actor: e.auth.id,
      data: {
        payout: p.id, tipo: tipo, monto: p.getFloat("monto"), motivo: motivo,
        evidencia_previa: evidenciaPrevia, status_orden: o.getString("status"),
      },
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// ---- Deshacer (audit: "la máquina solo avanza") — correcciones de dedazo ----

routerAdd("POST", "/api/x/mod/ordenes/{id}/deshacer-pago", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");
  const motivo = String(e.requestInfo().body.motivo || "").slice(0, 300);

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "pagada") {
      throw new BadRequestError("Solo se deshace el pago de una orden 'pagada' (sin entregar).");
    }
    const cfg = L.getConfig(tx);
    const codigoViejo = o.getString("codigo_recoleccion");
    // Se copian ANTES de borrarlos: esta ruta es la única que destruye la
    // constancia de cómo y cuándo se cobró. Sin esto, un pago revertido
    // quedaba sin método ni fecha en ningún lado y el expediente no podía
    // contar qué había pasado con ese dinero.
    const metodoViejo = o.getString("metodo");
    const pagadaAtViejo = o.getString("pagada_at");
    o.set("status", "pendiente_pago");
    o.set("codigo_recoleccion", "");
    o.set("metodo", "");
    o.set("pagada_at", "");
    o.set("recoleccion_deadline", "");
    // El plazo de pago casi siempre venció MIENTRAS la orden estaba 'pagada'
    // (se confirma el día 6 de 7 y el problema con el banco aparece días
    // después). Sin reponerlo, la orden volvía a 'pendiente_pago' con la fecha
    // ya pasada y el cron le aplicaba impago en el minuto siguiente: strike y
    // suspensión de un mes a quien SÍ había pagado, más la oferta de garantía
    // al vendedor por una venta que nunca se cayó. Las rutas hermanas
    // (deshacer-carton, deshacer-entrega) sí reponen la suya; esta no.
    o.set("pay_deadline", L.toPB(L.addDays(new Date(),
      L.plazoZona(cfg, L.zonaDe(tx, o), "dias_pago", "plazo_pago_dias", 7))));
    o.set("prorroga_solicitada", false);
    o.set("recordatorios", {}); // si no, ya no recibiría ni los avisos de pago
    o.set("notas", (o.getString("notas") ? o.getString("notas") + "\n" : "") +
      `[deshacer] pago revertido por moderación${motivo ? ": " + motivo : ""} (código ${codigoViejo} anulado)`);
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    const comprador = tx.findRecordById("users", o.getString("comprador"));
    L.enqueueWhatsApp(tx, {
      phone: comprador.getString("phone"), plantilla: "codigo_anulado",
      texto: L.msgs.codigoAnulado(cfg, o, a),
      order: o.id, user: comprador.id,
    });
    L.logEvent(tx, "deshacer_pago", {
      auction: a.id, order: o.id, user: comprador.id, actor: e.auth.id,
      data: {
        codigo_anulado: codigoViejo, motivo: motivo,
        metodo: metodoViejo, pagada_at: pagadaAtViejo,
      },
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/deshacer-carton", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "pendiente_pago") {
      throw new BadRequestError("Solo se deshace 'cartón recibido' sobre una orden pendiente de pago.");
    }
    const cfg = L.getConfig(tx);
    o.set("status", "esperando_carton");
    o.set("carton_recibido_at", "");
    o.set("pay_deadline", "");
    o.set("prorroga", false);
    o.set("prorroga_solicitada", false);
    o.set("recordatorios", {});
    o.set("carton_deadline", L.toPB(L.addDays(new Date(), cfg.getInt("plazo_carton_dias") || 7)));
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    const comprador = tx.findRecordById("users", o.getString("comprador"));
    L.enqueueWhatsApp(tx, {
      phone: comprador.getString("phone"), plantilla: "correccion",
      texto: `Corrección sobre #${L.numStr(a)} — ${a.getString("titulo")}: el registro de recepción del cartón se revirtió; tu plazo de pago queda en pausa y te avisamos cuando esté en el Red Rabbit.`,
      order: o.id, user: comprador.id,
    });
    L.logEvent(tx, "deshacer_carton", { auction: a.id, order: o.id, actor: e.auth.id });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/mod/ordenes/{id}/deshacer-entrega", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    L.exigirZona(e.auth, o); // fase 2: cada moderador, en su zona
    if (o.getString("status") !== "entregada") {
      throw new BadRequestError("Solo se deshace una orden 'entregada'.");
    }
    const cfg = L.getConfig(tx);
    const payouts = tx.findRecordsByFilter(
      "payouts", "order = {:o} && tipo = 'venta'", "-created", 1, 0, { o: o.id },
    ).filter(Boolean);
    if (!payouts.length) throw new BadRequestError("No hay payout de venta que anular.");
    const p = payouts[0];
    if (p.getString("status") === "pagado") {
      throw new BadRequestError("El payout ya se transfirió: eso ya no se deshace desde aquí (resuélvelo con el vendedor).");
    }
    p.set("status", "cancelado");
    p.set("evidencia", "[anulado] deshacer entrega");
    tx.save(p);

    o.set("status", "pagada");
    o.set("entregada_at", "");
    o.set("recoleccion_deadline", L.toPB(L.addDays(new Date(), cfg.getInt("recoleccion_dias") || 30)));
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    const vendedor = tx.findRecordById("users", o.getString("vendedor"));
    L.enqueueWhatsApp(tx, {
      phone: vendedor.getString("phone"), plantilla: "correccion",
      texto: `Corrección sobre #${L.numStr(a)} — ${a.getString("titulo")}: la entrega se revirtió por un error de captura; tu payout queda en pausa hasta la entrega real.`,
      order: o.id, user: vendedor.id,
    });
    L.logEvent(tx, "deshacer_entrega", { auction: a.id, order: o.id, actor: e.auth.id });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Entrega por código — agrupada por comprador (§3.6)
routerAdd("GET", "/api/x/mod/entrega/{codigo}", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const codigo = e.request.pathValue("codigo").trim();
  let o;
  try {
    o = $app.findFirstRecordByFilter("orders", "codigo_recoleccion = {:c} && (status = 'pagada' || status = 'en_disputa')", { c: codigo });
  } catch (_) {
    throw new NotFoundError("Código no encontrado o la orden no está lista para entrega.");
  }

  L.exigirZona(e.auth, o); // el codigo de otra tienda no se entrega aqui
  const comprador = $app.findRecordById("users", o.getString("comprador"));
  const zf = L.filtroZonas(e.auth);
  const pagadas = $app.findRecordsByFilter(
    "orders", L.yFiltro("comprador = {:u} && (status = 'pagada' || status = 'en_disputa')", zf), "-created", 100, 0,
    { u: comprador.id },
  ).filter(Boolean);

  const ordenes = pagadas.map((ord) => {
    const a = $app.findRecordById("auctions", ord.getString("auction"));
    L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
    return {
      id: ord.id,
      status: ord.getString("status"),
      codigo: ord.getString("codigo_recoleccion"),
      monto_final: ord.getInt("monto_final"),
      metodo: ord.getString("metodo"),
      numero: a.getInt("numero"),
      titulo: a.getString("titulo"),
      estado_carta: a.getString("estado_carta"),
      auction_id: a.id,
      fotos: a.getStringSlice("fotos"),
      escaneada: ord.id === o.id,
    };
  });

  return e.json(200, {
    comprador: { id: comprador.id, alias: comprador.getString("alias"), phone: comprador.getString("phone") },
    ordenes: ordenes,
  });
}, $apis.requireAuth("users"));

// El libro del dinero (§4.2 payouts) + exposición de garantías (§11)
// Buscar usuarios desde el panel. Listar la colección entera pasó a ser
// root-only (ahí están todos los teléfonos y CLABEs de la comunidad), así que
// el Red Rabbit busca por aquí: solo encuentra a quien haya operado en SUS
// zonas, que es exactamente a quien necesita para trabajar.
routerAdd("GET", "/api/x/mod/usuarios/buscar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const q = String(e.request.url.query().get("q") || "").trim().replace(/"/g, "");
  if (q.length < 2) throw new BadRequestError("Escribe al menos 2 caracteres.");

  const encontrados = $app.findRecordsByFilter(
    "users", 'phone ~ {:q} || alias ~ {:q}', "-created", 20, 0, { q: q },
  ).filter(Boolean);

  const esRoot = L.esRoot(e.auth);
  const zf = L.filtroZonas(e.auth);
  const out = [];
  for (const u of encontrados) {
    if (!esRoot) {
      // ¿Ha operado en alguna de mis zonas? Si no, para mí no existe.
      const suyas = $app.findRecordsByFilter(
        "orders", L.yFiltro(`comprador = {:u} || vendedor = {:u}`, zf), "", 1, 0, { u: u.id },
      ).filter(Boolean);
      const subastas = suyas.length ? [] : $app.findRecordsByFilter(
        "auctions", L.yFiltro(`vendedor = {:u}`, zf), "", 1, 0, { u: u.id },
      ).filter(Boolean);
      if (!suyas.length && !subastas.length) continue;
    }
    out.push({
      id: u.id, alias: u.getString("alias"), phone: u.getString("phone"),
      rol: u.getString("rol"), estado: u.getString("estado"),
      strikes: u.getInt("strikes"), strikes_vendedor: u.getInt("strikes_vendedor"),
      suspendido_hasta: u.getString("suspendido_hasta"),
      zonas_moderadas: u.getStringSlice("zonas_moderadas") || [],
    });
  }
  return e.json(200, { usuarios: out });
}, $apis.requireAuth("users"));

// La lista completa de usuarios con sus números: compras, ventas, pendientes
// y lo que van ganando. Existe porque buscar de uno en uno no deja VER a la
// comunidad — quién debe, quién tiene algo atorado, quién opera de verdad.
//
// Todo se agrega en UNA pasada sobre órdenes y subastas en vez de consultar
// por usuario: con 50 usuarios serían 200 consultas por abrir la pestaña.
// El Red Rabbit ve solo a quienes han operado en sus tiendas (mismo criterio
// que /usuarios/buscar) y sus agregados salen de órdenes de ESAS tiendas.
routerAdd("GET", "/api/x/mod/usuarios/lista", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const esRoot = L.esRoot(e.auth);
  const zf = L.filtroZonas(e.auth);

  const agg = {};
  const de = (uid) => {
    if (!agg[uid]) {
      agg[uid] = {
        compras_n: 0, compras_monto: 0, ventas_n: 0, ventas_monto: 0,
        pend_pago: [], por_recoger: 0, esperando_carton: 0, en_disputa: 0,
        liderando: [], visto: true,
      };
    }
    return agg[uid];
  };

  for (const o of $app.findRecordsByFilter("orders", L.yFiltro("id != ''", zf), "", 5000, 0).filter(Boolean)) {
    const st = o.getString("status");
    const monto = o.getInt("monto_final");
    const comprador = L.relId(o, "comprador");
    const vendedor = L.relId(o, "vendedor");
    let numero = 0, titulo = "";
    if (comprador) {
      const c = de(comprador);
      c.compras_n++;
      if (st === "entregada") c.compras_monto += monto;
      if (st === "pendiente_pago") {
        // El detalle viaja completo para la calculadora de "cuánto debe":
        // cada renglón se puede sumar o quitar del total en la pantalla.
        try {
          const a = $app.findRecordById("auctions", L.relId(o, "auction"));
          numero = a.getInt("numero"); titulo = a.getString("titulo");
        } catch (_) { /* subasta borrada */ }
        c.pend_pago.push({ orden: o.id, numero: numero, titulo: titulo, monto: monto });
      }
      if (st === "pagada") c.por_recoger++;
      if (st === "en_disputa") c.en_disputa++;
    }
    if (vendedor) {
      const v = de(vendedor);
      v.ventas_n++;
      if (st === "entregada") v.ventas_monto += monto;
      if (st === "esperando_carton") v.esperando_carton++;
    }
  }

  for (const a of $app.findRecordsByFilter("auctions", L.yFiltro("status = 'activa'", zf), "", 2000, 0).filter(Boolean)) {
    const lider = L.relId(a, "lider");
    if (lider) {
      de(lider).liderando.push({
        auction: a.id, numero: a.getInt("numero"),
        titulo: a.getString("titulo"), monto: a.getInt("precio_actual"),
      });
    }
    const vendedor = L.relId(a, "vendedor");
    if (vendedor) de(vendedor); // que el vendedor de una activa también "exista"
  }

  const out = [];
  for (const u of $app.findRecordsByFilter("users", "id != ''", "-created", 500, 0).filter(Boolean)) {
    const x = agg[u.id];
    // Para un moderador de zona, quien nunca ha operado en sus tiendas no
    // existe — el mismo trato que da /usuarios/buscar.
    if (!esRoot && !x) continue;
    const d = x || {
      compras_n: 0, compras_monto: 0, ventas_n: 0, ventas_monto: 0,
      pend_pago: [], por_recoger: 0, esperando_carton: 0, en_disputa: 0, liderando: [],
    };
    out.push({
      id: u.id, alias: u.getString("alias"), phone: u.getString("phone"),
      // La CLABE y la constancia de reglas viajan también: la ficha del
      // usuario es "TODA la info", y quien recibe esta lista ya está
      // habilitado para verlas (root todo; un mod, solo gente de sus zonas,
      // el mismo criterio con el que enrich le enseña phone/clabe).
      clabe: u.getString("clabe"),
      acepto_at: u.getString("acepto_at"), acepto_version: u.getString("acepto_version"),
      rol: u.getString("rol"), estado: u.getString("estado"),
      strikes: u.getInt("strikes"), strikes_vendedor: u.getInt("strikes_vendedor"),
      suspendido_hasta: u.getString("suspendido_hasta"),
      zonas_moderadas: u.getStringSlice("zonas_moderadas") || [],
      created: u.getString("created"),
      compras_n: d.compras_n, compras_monto: L.round2(d.compras_monto),
      ventas_n: d.ventas_n, ventas_monto: L.round2(d.ventas_monto),
      pend_pago: d.pend_pago, por_recoger: d.por_recoger,
      esperando_carton: d.esperando_carton, en_disputa: d.en_disputa,
      liderando: d.liderando,
    });
  }
  return e.json(200, { usuarios: out });
}, $apis.requireAuth("users"));

// La caja negra completa es del root (ahí van montos, IP y códigos de todas
// las zonas). Pero el Red Rabbit sí necesita ver el historial de LA orden que
// está atendiendo, así que se sirve por aquí, validando la zona del recurso.
routerAdd("GET", "/api/x/mod/eventos", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const q = e.request.url.query();
  const auctionId = String(q.get("auction") || "").trim();
  const orderId = String(q.get("order") || "").trim();
  if (!auctionId && !orderId) throw new BadRequestError("Falta la subasta o la orden.");

  // Cargar el recurso ES la validación: si no es de su zona, rebota aquí.
  let filtro, params;
  if (orderId) {
    const o = $app.findRecordById("orders", orderId);
    L.exigirZona(e.auth, o);
    // SIN comillas invertidas: eso es sintaxis de SQL, no del parser de
    // filtros de PocketBase — lo rechazaba con un 400 genérico y el botón
    // 🕵️ Historial de una ORDEN nunca funcionó (el de subasta sí, porque
    // "auction" nadie lo pensó como palabra reservada). Verificado contra el
    // binario: `order` funciona a pelo como nombre de campo.
    filtro = "order = {:id}"; params = { id: o.id };
  } else {
    const a = $app.findRecordById("auctions", auctionId);
    L.exigirZona(e.auth, a);
    filtro = "auction = {:id}"; params = { id: a.id };
  }

  const evs = $app.findRecordsByFilter("events", filtro, "created", 200, 0, params).filter(Boolean);
  return e.json(200, {
    eventos: evs.map((ev) => ({
      created: ev.getString("created"),
      tipo: ev.getString("tipo"),
      data: L.getJSON(ev, "data"),
    })),
  });
}, $apis.requireAuth("users"));

// Quién confirmó cada cobro y cómo entró el dinero, para las tarjetas de
// Órdenes (15/ago/2026). El dueño lo pidió sobre "Pagadas — por entregar":
// quien está a punto de soltar un cartón quiere ver de un vistazo si entró
// por SPEI o en efectivo y quién lo dio por bueno.
//
// Va por ruta propia porque el dato NO está en la fila: vive en el evento
// `pago_confirmado`, y la colección events es root-only (por eso el visor 🕵️
// también se sirve por hook). Se resuelve en UNA consulta para todas las
// órdenes de la pestaña, no una por tarjeta.
//
// A diferencia del expediente, esto SÍ lo ve el Red Rabbit: el alias de un
// compañero que apretó un botón es trazabilidad del equipo, no un dato del
// cliente — y es justo quien entrega el que necesita saberlo. Los teléfonos y
// las CLABEs siguen donde estaban.
routerAdd("GET", "/api/x/mod/cobros", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  // Solo las órdenes ya cobradas que siguen abiertas: es lo que se pinta en la
  // pestaña. El filtro de zona es el mismo del resto del panel.
  const zf = L.filtroZonas(e.auth);
  const ordenes = $app.findRecordsByFilter(
    "orders",
    L.yFiltro("pagada_at != '' && (status = 'pagada' || status = 'en_disputa' || status = 'reembolso_pendiente')", zf),
    "", 500, 0,
  ).filter(Boolean);

  const out = {};
  for (const o of ordenes) {
    // El último pago_confirmado manda: si hubo "deshacer pago" y se volvió a
    // cobrar, el vigente es el nuevo.
    let ev = null;
    for (const x of $app.findRecordsByFilter(
      "events", "order = {:o} && tipo = 'pago_confirmado'", "created", 20, 0, { o: o.id },
    ).filter(Boolean)) ev = x;

    const dato = {
      metodo: o.getString("metodo"),
      fecha: o.getString("pagada_at"),
      quien: "", sistema: false, monto_recibido: 0, capturado: false,
    };
    if (ev) {
      const d = L.getJSON(ev, "data") || {};
      dato.monto_recibido = typeof d.monto_recibido === "number" ? d.monto_recibido : 0;
      dato.capturado = d.monto_capturado === true;
      const aid = ev.getString("actor");
      if (!aid) {
        dato.sistema = true; // ninguna ruta humana deja el actor vacío
      } else {
        try { dato.quien = $app.findRecordById("users", aid).getString("alias"); }
        catch (_) { dato.quien = "(cuenta borrada)"; }
      }
    }
    out[o.id] = dato;
  }
  return e.json(200, { cobros: out });
}, $apis.requireAuth("users"));

routerAdd("GET", "/api/x/mod/libro", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");

  const cfg = L.getConfig($app);
  const sum = (arr, f) => arr.filter(Boolean).reduce((s, r) => s + f(r), 0);

  // Cada moderador cuadra el dinero de SU tienda; el root ve el total
  const zf = L.filtroZonas(e.auth);
  const retenidas = $app.findRecordsByFilter(
    "orders", L.yFiltro("status = 'pagada' || status = 'en_disputa' || status = 'reembolso_pendiente'", zf), "", 5000, 0,
  );
  const payoutsPend = $app.findRecordsByFilter("payouts", L.yFiltro("status = 'pendiente'", zf), "", 5000, 0);
  const payoutsPag = $app.findRecordsByFilter("payouts", L.yFiltro("status = 'pagado'", zf), "", 5000, 0);
  const activas = $app.findRecordsByFilter("auctions", L.yFiltro("status = 'activa'", zf), "", 5000, 0);

  const gPct = cfg.getFloat("garantia_pct") || 65;
  const cPct = cfg.getFloat("comision_pct") || 8;

  // El desglose por método sí lo ve el Red Rabbit —cuadrar su caja de efectivo
  // contra la cuenta es parte de operar la tienda—, pero el LIBRO de reparto no:
  // cuánto se le ha liquidado y cuánto se queda el dueño es del dueño. Se
  // recortan los campos aquí, en la respuesta, y no escondiendo el botón en la
  // pantalla: un moderador con curiosidad abre la misma URL.
  const cortes = L.cortesResumen($app, zf);
  if (!L.esRoot(e.auth)) {
    for (const parte of [cortes.tienda, cortes.dueno]) {
      delete parte.manual; delete parte.liquidado; delete parte.saldo;
    }
  }

  return e.json(200, {
    dinero_retenido: sum(retenidas, (r) => r.getInt("monto_final")),
    // Desglose por método: lo retenido en SPEI está en la cuenta única; lo de
    // efectivo está físicamente en el Red Rabbit (§7: vigilar efectivo <$15k/mes)
    retenido_spei: sum(retenidas.filter((r) => r && r.getString("metodo") === "spei"), (r) => r.getInt("monto_final")),
    retenido_efectivo: sum(retenidas.filter((r) => r && r.getString("metodo") === "efectivo"), (r) => r.getInt("monto_final")),
    ordenes_retenidas: retenidas.filter(Boolean).length,
    por_pagar_ventas: sum(payoutsPend.filter((p) => p && p.getString("tipo") === "venta"), (p) => p.getFloat("monto")),
    garantias_pendientes: sum(payoutsPend.filter((p) => p && p.getString("tipo") === "garantia"), (p) => p.getFloat("monto")),
    reembolsos_pendientes: sum(payoutsPend.filter((p) => p && p.getString("tipo") === "reembolso"), (p) => p.getFloat("monto")),
    corte_moderador_acumulado: sum(payoutsPag.filter((p) => p && p.getString("tipo") === "venta"), (p) => p.getFloat("com_moderador")),
    corte_tienda_acumulado: sum(payoutsPag.filter((p) => p && p.getString("tipo") === "venta"), (p) => p.getFloat("com_tienda")),
    corte_moderador_pendiente: sum(payoutsPend.filter((p) => p && p.getString("tipo") === "venta"), (p) => p.getFloat("com_moderador")),
    corte_tienda_pendiente: sum(payoutsPend.filter((p) => p && p.getString("tipo") === "venta"), (p) => p.getFloat("com_tienda")),
    // Los mismos cortes, pero separados por cómo pagó el comprador: el
    // efectivo está en la caja de la tienda y el SPEI en la cuenta única, así
    // que son dos bolsas y llevarlas juntas esconde el descuadre.
    cortes: cortes,
    // peor caso si TODOS los remates activos acabaran en impago con garantía al tope
    exposicion_garantias_activas: L.round2(sum(activas, (a) => a.getInt("valor_referencia") * gPct / 100) * (100 - cPct) / 100),
    subastas_activas: activas.filter(Boolean).length,
  });
}, $apis.requireAuth("users"));

// Gestión de usuarios (bans manuales, rol del segundo moderador, strikes) — regla 11
routerAdd("POST", "/api/x/mod/usuarios/{id}/actualizar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  // Editar usuarios era de dos niveles (identidad root-only, lo operativo
  // —estado, strikes, suspensión— de ambos). El 11/ago/2026 el dueño lo
  // centralizó: la página del usuario la ve toda la moderación, pero la
  // edita SOLO el root. Si algún día el Red Rabbit vuelve a castigar, este
  // es el candado que hay que aflojar (y su prueba vive en 13b).
  if (!L.esRoot(e.auth)) throw new ForbiddenError("La ficha del usuario la edita solo el root.");

  const body = e.requestInfo().body;
  $app.runInTransaction((tx) => {
    const u = tx.findRecordById("users", e.request.pathValue("id"));
    const cambios = {};
    // Cambio de número (audit: "los números prepago se pierden"): actualiza
    // también el email derivado para no dejar minas a quien herede el viejo
    if (body.phone !== undefined) {
      const ph = String(body.phone).replace(/\D/g, "");
      if (!/^[0-9]{10}$/.test(ph)) throw new BadRequestError("El número va a 10 dígitos.");
      const dup = tx.findRecordsByFilter("users", "phone = {:p} && id != {:id}", "", 1, 0, { p: ph, id: u.id }).filter(Boolean);
      if (dup.length) throw new BadRequestError("Ese número ya pertenece a otra cuenta.");
      cambios.phone = ph;
      u.set("phone", ph);
      u.setEmail(`u${ph}@subastas.local`);
    }
    if (body.rol !== undefined && ["miembro", "moderador"].includes(String(body.rol))) {
      cambios.rol = String(body.rol); u.set("rol", cambios.rol);
      // Dejar de ser moderador es dejar de administrar zonas
      if (cambios.rol === "miembro") u.set("zonas_moderadas", []);
      // Y al ascender: si solo hay UNA tienda, es obvio cuál administra y se
      // le asigna sola. Con varias no se adivina — se queda sin ninguna hasta
      // que el root diga cuál, porque darle la equivocada es peor que
      // dejarlo esperando.
      if (cambios.rol === "moderador" && body.zonas_moderadas === undefined &&
          !(u.getStringSlice("zonas_moderadas") || []).length) {
        const activas = tx.findRecordsByFilter("zonas", "activa = true", "+orden", 2, 0).filter(Boolean);
        if (activas.length === 1) {
          u.set("zonas_moderadas", [activas[0].id]);
          cambios.zonas_moderadas = [activas[0].id];
        }
      }
    }
    if (body.zonas_moderadas !== undefined) {
      const pedidas = Array.isArray(body.zonas_moderadas) ? body.zonas_moderadas : [];
      const ok = [];
      for (const zid of pedidas) {
        try { const z = tx.findRecordById("zonas", String(zid)); if (z) ok.push(z.id); } catch (_) { /* zona inventada: fuera */ }
      }
      cambios.zonas_moderadas = ok; u.set("zonas_moderadas", ok);
    }
    if (body.estado !== undefined && ["activo", "suspendido", "ban"].includes(String(body.estado))) {
      cambios.estado = String(body.estado); u.set("estado", cambios.estado);
      if (cambios.estado === "activo") u.set("suspendido_hasta", "");
    }
    if (body.strikes !== undefined) { cambios.strikes = Math.max(0, Math.trunc(Number(body.strikes)) || 0); u.set("strikes", cambios.strikes); }
    if (body.strikes_vendedor !== undefined) { cambios.strikes_vendedor = Math.max(0, Math.trunc(Number(body.strikes_vendedor)) || 0); u.set("strikes_vendedor", cambios.strikes_vendedor); }
    if (body.suspendido_hasta !== undefined) {
      const d = L.parseDT(String(body.suspendido_hasta || ""));
      cambios.suspendido_hasta = d && !isNaN(d.getTime()) ? L.toPB(d) : "";
      u.set("suspendido_hasta", cambios.suspendido_hasta);
    }
    tx.save(u);
    L.logEvent(tx, "usuario_actualizado_mod", { user: u.id, actor: e.auth.id, data: cambios });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Posiciones vivas de un usuario (audit: banear no debe dejar escombros
// invisibles — liderazgos, ventas activas y órdenes abiertas a resolver)
routerAdd("GET", "/api/x/mod/usuarios/{id}/posiciones", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");
  const uid = e.request.pathValue("id");

  // Cada moderador ve las posiciones de SU tienda. Sin esto, con un id sacado
  // de cualquier subasta pública se leía lo que alguien está a punto de
  // publicar en otra zona y qué está liderando ahí — justo lo que las reglas
  // de colección sí encierran.
  const zf = L.filtroZonas(e.auth); // "" para root; por zona para el moderador

  const mapa = (a) => ({ numero: a.getInt("numero"), titulo: a.getString("titulo") });
  const vendiendo = $app.findRecordsByFilter("auctions", L.yFiltro("vendedor = {:u} && (status = 'activa' || status = 'enviada')", zf), "", 200, 0, { u: uid }).filter(Boolean);
  const liderando = $app.findRecordsByFilter("auctions", L.yFiltro("lider = {:u} && status = 'activa'", zf), "", 200, 0, { u: uid }).filter(Boolean);
  const abiertas = $app.findRecordsByFilter(
    "orders",
    L.yFiltro("(comprador = {:u} || vendedor = {:u}) && (status = 'esperando_carton' || status = 'pendiente_pago' || status = 'pagada' || status = 'en_disputa' || status = 'reembolso_pendiente' || status = 'impago' || status = 'oferta_2do_lugar')", zf),
    "", 200, 0, { u: uid },
  ).filter(Boolean);

  return e.json(200, {
    vendiendo: vendiendo.map(mapa),
    liderando: liderando.map(mapa),
    ordenes_abiertas: abiertas.map((o) => {
      let numero = 0, titulo = "?";
      try {
        const a = $app.findRecordById("auctions", o.getString("auction"));
        L.exigirZona(e.auth, a); // fase 2: cada moderador, en su zona
        numero = a.getInt("numero"); titulo = a.getString("titulo");
      } catch (_) { /* subasta no localizable */ }
      return { numero: numero, titulo: titulo, status: o.getString("status"), rol: o.getString("comprador") === uid ? "comprador" : "vendedor" };
    }),
  });
}, $apis.requireAuth("users"));

// Anonimización ARCO (audit: el aviso promete eliminación y no había mecanismo).
// Conserva el registro mínimo de operaciones (montos/estados) y el teléfono
// SOLO si la cuenta está baneada (lista de exclusión de la regla 11).
routerAdd("POST", "/api/x/mod/usuarios/{id}/anonimizar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  // Borra identidad de forma irreversible (ARCO): decisión del responsable
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");

  $app.runInTransaction((tx) => {
    const u = tx.findRecordById("users", e.request.pathValue("id"));
    if (L.esModerador(u)) {
      throw new BadRequestError("Quítale el rol de moderador antes de anonimizar.");
    }
    const abiertas = tx.findRecordsByFilter(
      "orders",
      "(comprador = {:u} || vendedor = {:u}) && (status = 'esperando_carton' || status = 'pendiente_pago' || status = 'pagada' || status = 'en_disputa' || status = 'reembolso_pendiente' || status = 'impago' || status = 'oferta_2do_lugar')",
      "", 1, 0, { u: u.id },
    ).filter(Boolean);
    if (abiertas.length) {
      throw new BadRequestError("Tiene órdenes abiertas; ciérralas antes de anonimizar.");
    }
    const pendP = tx.findRecordsByFilter("payouts", "beneficiario = {:u} && status = 'pendiente'", "", 1, 0, { u: u.id }).filter(Boolean);
    if (pendP.length) {
      throw new BadRequestError("Tiene payouts pendientes; págalos o anúlalos antes.");
    }
    // Una subasta viva no es una orden abierta todavía, y por ahí se colaba:
    // la subasta cerraba a nombre de un fantasma sin teléfono. Si vendía, el
    // cartón nunca llegaba y el comprador se comía la cancelación; si iba
    // liderando, ganaba una cuenta que ya no puede entrar ni pagar, y a los
    // 7+7 días se le ponía un strike a alguien borrado.
    const vivas = tx.findRecordsByFilter(
      "auctions",
      "(vendedor = {:u} && (status = 'activa' || status = 'enviada')) || (lider = {:u} && status = 'activa')",
      "", 1, 0, { u: u.id },
    ).filter(Boolean);
    if (vivas.length) {
      throw new BadRequestError("Tiene subastas vivas (vendiendo o liderando); cancélalas o espera a que cierren antes de anonimizar.");
    }

    const telViejo = u.getString("phone");
    const conservaTel = u.getString("estado") === "ban";
    u.set("alias", `(eliminado-${u.id.slice(0, 5)})`);
    u.set("clabe", "");
    if (!conservaTel) u.set("phone", "");
    u.setEmail(`anon-${u.id}@subastas.local`);
    // Si tenía contraseña propia, muere con la cuenta: sin esto, el
    // anonimizado podría seguir entrando al cascarón por auth-with-password
    // (y de paso la rotación de llave mata sus sesiones abiertas).
    u.setPassword($security.randomStringWithAlphabet(40, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"));
    u.set("password_propia", false);
    tx.save(u);

    // alias denormalizado en pujas + teléfono/textos en colas
    const susPujas = tx.findRecordsByFilter("bids", "user = {:u}", "", 2000, 0, { u: u.id }).filter(Boolean);
    for (const b of susPujas) { b.set("alias", "(eliminado)"); tx.save(b); }
    const susTasks = tx.findRecordsByFilter("tasks", "user = {:u} || to_phone = {:p}", "", 2000, 0, { u: u.id, p: telViejo }).filter(Boolean);
    for (const t of susTasks) tx.delete(t);
    if (telViejo) {
      for (const s of tx.findRecordsByFilter("soporte", "de_phone = {:p}", "", 2000, 0, { p: telViejo }).filter(Boolean)) tx.delete(s);
      for (const otp of tx.findRecordsByFilter("otps", "phone = {:p}", "", 100, 0, { p: telViejo }).filter(Boolean)) tx.delete(otp);
    }

    // El aviso de privacidad promete borrar alias y datos personales y
    // conservar "solo el registro mínimo de operaciones". El alias y la lista
    // completa de IPs desde las que entró seguían en la caja negra y en las
    // constancias, atados a su id: la app decía una cosa y la base tenía otra.
    let acLimpias = 0;
    for (const ra of tx.findRecordsByFilter("aceptaciones", "user = {:u}", "", 500, 0, { u: u.id }).filter(Boolean)) {
      // La constancia se queda (es la prueba de qué aceptó y cuándo); la IP no.
      if (ra.getString("ip")) { ra.set("ip", ""); tx.save(ra); acLimpias++; }
    }
    let evLimpios = 0;
    for (const ev of tx.findRecordsByFilter("events", "user = {:u}", "", 5000, 0, { u: u.id }).filter(Boolean)) {
      const d = L.getJSON(ev, "data");
      // clabe_destino: la CLABE que el expediente congela al marcar un payout
      // pagado (15/ago/2026). Sin esta línea sobrevivía al borrado PARA
      // SIEMPRE —events no se purga nunca— y el aviso de privacidad promete
      // justo lo contrario ("se borran alias, CLABE, teléfono"). El importe y
      // la vía se quedan: eso es el registro mínimo de la operación, sin datos
      // personales. pagador_detalle es texto libre donde suele ir un nombre.
      if (d.ip === undefined && d.alias === undefined &&
          d.clabe_destino === undefined && d.pagador_detalle === undefined) continue;
      if (d.ip !== undefined) d.ip = "";
      if (d.alias !== undefined) d.alias = "(eliminado)";
      if (d.clabe_destino !== undefined) d.clabe_destino = "";
      if (d.pagador_detalle !== undefined) d.pagador_detalle = "(eliminado)";
      ev.set("data", d);   // tipo, fecha y relaciones intactos: eso sí se conserva
      tx.save(ev);
      evLimpios++;
    }

    L.logEvent(tx, "usuario_anonimizado", {
      user: u.id, actor: e.auth.id,
      data: {
        telefono_retenido: conservaTel, pujas_anonimizadas: susPujas.length,
        tasks_purgadas: susTasks.length, eventos_despersonalizados: evLimpios,
        constancias_sin_ip: acLimpias,
      },
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Modo pausa (§4.4): bloquea subastas nuevas, congela plazos y avisa
routerAdd("POST", "/api/x/mod/pausa", (e) => {
  const L = require(`${__hooks}/lib.js`);
  // Congela los plazos de TODA la plataforma: decisión del dueño, no de la tienda
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");

  const body = e.requestInfo().body;
  const activar = !!body.activar;

  $app.runInTransaction((tx) => {
    const cfg = L.getConfig(tx);
    const now = new Date();

    const activasEstados = ["esperando_carton", "pendiente_pago", "pagada", "oferta_2do_lugar"];
    const ordenes = tx.findRecordsByFilter(
      "orders",
      activasEstados.map((s) => `status = '${s}'`).join(" || "),
      "", 1000, 0,
    ).filter(Boolean);

    if (activar) {
      if (cfg.getBool("pausada")) throw new BadRequestError("Ya está en pausa.");
      const reapertura = body.reapertura ? L.parseDT(String(body.reapertura)) : null;
      cfg.set("pausada", true);
      cfg.set("pausada_desde", L.toPB(now));
      cfg.set("reapertura", reapertura && !isNaN(reapertura.getTime()) ? L.toPB(reapertura) : "");
      cfg.set("aviso_pausa", String(body.aviso || "").slice(0, 500));
      tx.save(cfg);

      const texto = L.msgs.pausa(cfg, cfg.getString("aviso_pausa"), reapertura && !isNaN(reapertura.getTime()) ? reapertura : null);
      const avisados = {};
      for (const o of ordenes) {
        const destinos = o.getString("status") === "oferta_2do_lugar"
          ? [o.getString("oferta_user")]
          : [o.getString("comprador"), o.getString("vendedor")];
        for (const uid of destinos) {
          if (!uid || avisados[uid]) continue;
          avisados[uid] = true;
          const u = tx.findRecordById("users", uid);
          L.enqueueWhatsApp(tx, { phone: u.getString("phone"), plantilla: "pausa", texto: texto, user: uid });
        }
      }
      L.logEvent(tx, "pausa_activada", { actor: e.auth.id, data: { ordenes: ordenes.length } });
    } else {
      if (!cfg.getBool("pausada")) throw new BadRequestError("No está en pausa.");
      const desde = L.parseDT(cfg.getString("pausada_desde"));

      // Corrimiento de los plazos activos por el tiempo que ESA orden pasó en
      // pausa: una orden creada a media pausa (el cierre de subastas sigue
      // corriendo) solo se corre desde su creación, no la pausa completa.
      // carton_recibido_at también se corre en pendiente_pago: es la base del
      // tope de 14 días de la prórroga y no debe comerse el tiempo pausado
      // (el historial real queda en events).
      for (const o of ordenes) {
        const creada = L.parseDT(o.getString("created"));
        const inicioPausa = Math.max(desde.getTime(), creada.getTime());
        const deltaMs = now.getTime() - inicioPausa;
        if (deltaMs <= 0) continue;
        const campos = ["carton_deadline", "pay_deadline", "oferta_expira", "recoleccion_deadline"];
        if (o.getString("status") === "pendiente_pago") campos.push("carton_recibido_at");
        for (const campo of campos) {
          const v = o.getString(campo);
          if (v) o.set(campo, L.toPB(new Date(L.parseDT(v).getTime() + deltaMs)));
        }
        tx.save(o);
      }

      cfg.set("pausada", false);
      cfg.set("pausada_desde", "");
      cfg.set("reapertura", "");
      cfg.set("aviso_pausa", "");
      tx.save(cfg);

      const avisados = {};
      for (const o of ordenes) {
        const destinos = o.getString("status") === "oferta_2do_lugar"
          ? [o.getString("oferta_user")]
          : [o.getString("comprador"), o.getString("vendedor")];
        for (const uid of destinos) {
          if (!uid || avisados[uid]) continue;
          avisados[uid] = true;
          const u = tx.findRecordById("users", uid);
          L.enqueueWhatsApp(tx, { phone: u.getString("phone"), plantilla: "reapertura", texto: L.msgs.reapertura(cfg), user: uid });
        }
      }
      L.logEvent(tx, "pausa_desactivada", {
        actor: e.auth.id,
        data: {
          pausa_horas: L.round2((now.getTime() - desde.getTime()) / 3600000),
          ordenes: ordenes.length,
        },
      });
    }
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Configuración (GET / PATCH de campos operativos; next_numero y pausa se
// administran solo por sus flujos). La lista de campos vive en lib.js
// (L.CONFIG_EDITABLE): los handlers corren en VMs ejecutoras que NO ven
// constantes a nivel de archivo.

routerAdd("GET", "/api/x/mod/config", (e) => {
  const L = require(`${__hooks}/lib.js`);
  // Root-only también para LEER: la config trae el token de la Cloud API y
  // el App Secret — los Red Rabbit operan la tienda, no la infraestructura.
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");
  const cfg = L.getConfig($app);
  const out = { pausada: cfg.getBool("pausada"), pausada_desde: cfg.getString("pausada_desde"), reapertura: cfg.getString("reapertura"), next_numero: cfg.getInt("next_numero") };
  for (const f of L.CONFIG_EDITABLE) out[f] = cfg.get(f);
  return e.json(200, out);
}, $apis.requireAuth("users"));

routerAdd("PATCH", "/api/x/mod/config", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");
  const body = e.requestInfo().body;
  $app.runInTransaction((tx) => {
    const cfg = L.getConfig(tx);
    const cambios = {};
    for (const f of L.CONFIG_EDITABLE) {
      if (body[f] !== undefined) { cfg.set(f, body[f]); cambios[f] = body[f]; }
    }
    // Coherencia del dinero: un corte mayor que la comisión rompería todas
    // las entregas (com_tienda negativa) — se rechaza aquí, no en la entrega.
    const com = cfg.getFloat("comision_pct");
    if (com < 0 || com > 50) throw new BadRequestError("comision_pct fuera de rango (0–50).");
    if (cfg.getFloat("corte_moderador_pct") > com) {
      throw new BadRequestError("corte_moderador_pct no puede exceder comision_pct.");
    }
    if (cfg.getFloat("garantia_pct") < 0 || cfg.getFloat("garantia_pct") > 100) {
      throw new BadRequestError("garantia_pct fuera de rango (0–100).");
    }
    tx.save(cfg);
    // no registrar secretos en events
    delete cambios.wa_token;
    L.logEvent(tx, "config_actualizada", { actor: e.auth.id, data: cambios });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// ============================ COMPRADOR ============================

// "Necesito más tiempo" — el aviso previo que exige la regla 9
routerAdd("POST", "/api/x/ordenes/{id}/necesito-tiempo", (e) => {
  const L = require(`${__hooks}/lib.js`);

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    if (o.getString("comprador") !== e.auth.id) throw new ForbiddenError("No es tu orden.");
    if (o.getString("status") !== "pendiente_pago") {
      throw new BadRequestError("Esta orden no está en plazo de pago.");
    }
    const deadline = L.parseDT(o.getString("pay_deadline"));
    if (Date.now() >= deadline.getTime()) {
      throw new BadRequestError("El plazo ya venció; contacta a la moderación por el WhatsApp de soporte.");
    }
    if (o.getBool("prorroga")) {
      throw new BadRequestError("Ya usaste la prórroga de esta orden (máximo 14 días desde la recepción).");
    }
    if (o.getBool("prorroga_solicitada")) {
      return; // idempotente: el aviso ya está registrado, sin duplicar soporte
    }
    o.set("prorroga_solicitada", true);
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    // aviso a la bandeja de soporte para el botón de prórroga
    const col = tx.findCollectionByNameOrId("soporte");
    const s = new Record(col);
    s.set("de_phone", e.auth.getString("phone"));
    s.set("nombre", e.auth.getString("alias"));
    s.set("texto", `[Solicitud de prórroga] ${e.auth.getString("alias")} avisó a tiempo que necesita más días para pagar #${L.numStr(a)} — ${a.getString("titulo")}.`);
    tx.save(s);

    L.logEvent(tx, "prorroga_solicitada", {
      auction: a.id, order: o.id, user: e.auth.id, actor: e.auth.id,
    });
  });
  return e.json(200, { ok: true, mensaje: "Aviso registrado. La moderación aplicará la prórroga." });
}, $apis.requireAuth("users"));

// Cancelación del ganador (regla 13): mismo día → 2.º lugar; después → impago
routerAdd("POST", "/api/x/ordenes/{id}/cancelar-ganador", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);

  let out = {};
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    if (o.getString("comprador") !== e.auth.id) throw new ForbiddenError("No es tu orden.");
    const st = o.getString("status");
    if (st !== "esperando_carton" && st !== "pendiente_pago") {
      throw new BadRequestError("Esta orden ya no se puede cancelar desde aquí.");
    }

    const cfg = L.getConfig(tx);
    const a = tx.findRecordById("auctions", o.getString("auction"));
    // Regla 13 operada como VENTANA EN HORAS desde el cierre (default 24 h):
    // el día calendario daba de 2 minutos a 24 horas según la hora de término.
    const horasCancel = cfg.getInt("cancelacion_horas") || 24;
    const creada = L.parseDT(o.getString("created"));
    const dentroDeVentana = Date.now() - creada.getTime() <= horasCancel * 3600 * 1000;

    if (!dentroDeVentana) {
      D.aplicarImpago(tx, cfg, o, "cancelacion_tardia", e.auth.id);
      out = { ok: true, resultado: "impago", mensaje: `Cancelaste después de las ${horasCancel} horas de la regla 13: cuenta como impago (suspensión 1 mes y 1 strike). El vendedor decidirá garantía o re-subasta.` };
      return;
    }

    L.logEvent(tx, "ganador_cancelo_mismo_dia", {
      auction: a.id, order: o.id, user: e.auth.id, actor: e.auth.id,
      data: { horas_ventana: horasCancel },
    });

    // Excluidos de la segunda oportunidad: quien cancela ahora y, si ESTA
    // orden ya es una segunda oportunidad, también el ganador original que
    // canceló antes (evita el ping-pong de ofertas entre cancelados).
    const excluidos = { [o.getString("comprador")]: true };
    if (o.getString("parent_order")) {
      try {
        const padre = tx.findRecordById("orders", o.getString("parent_order"));
        excluidos[padre.getString("comprador")] = true;
      } catch (_) { /* padre no localizable */ }
    }

    // Buscar al siguiente postor no excluido (su propia última puja — §3.4),
    // paginando, y SALTANDO a quien esté suspendido o baneado: ofrecerle a
    // alguien que no puede aceptar mata la venta 24 h para nada.
    const elegibleCache = {};
    const elegible = (uid) => {
      if (!(uid in elegibleCache)) {
        try {
          elegibleCache[uid] = L.bloqueoUsuario(tx.findRecordById("users", uid)) === null;
        } catch (_) { elegibleCache[uid] = false; }
      }
      return elegibleCache[uid];
    };
    let segunda = null;
    for (let pagina = 0; pagina < 10 && !segunda; pagina++) {
      // Una puja anulada por la moderación (el clásico dedazo de 3000 por 300)
      // sigue viva en la tabla: si no se excluye aquí, la segunda oportunidad
      // recae en ella y se le ofrece a alguien quedarse el cartón por un monto
      // que ya se había declarado inválido. El recálculo de anular usa este
      // mismo filtro; el `!= true` cubre las pujas viejas con el campo nulo.
      const pujas = tx.findRecordsByFilter("bids", "auction = {:a} && anulada != true", "-monto", 200, pagina * 200, { a: a.id }).filter(Boolean);
      for (const b of pujas) {
        const uid = b.getString("user");
        if (!excluidos[uid] && elegible(uid)) { segunda = b; break; }
        excluidos[uid] = true; // no re-evaluar al mismo postor en más páginas
      }
      if (pujas.length < 200) break;
    }

    if (!segunda) {
      o.set("status", "cerrada_sin_venta");
      o.set("motivo", "ganador canceló el mismo día; sin segundo postor");
      tx.save(o);
      const vendedor = tx.findRecordById("users", o.getString("vendedor"));
      L.enqueueWhatsApp(tx, {
        phone: vendedor.getString("phone"), plantilla: "sin_venta",
        texto: `El ganador de #${L.numStr(a)} — ${a.getString("titulo")} canceló el mismo día y no hubo más postores. Puedes re-listarla desde tu cuenta.`,
        params: L.tparams.sin_venta(a, "el ganador canceló y no hubo más postores"),
        order: o.id, user: vendedor.id,
      });
      out = { ok: true, resultado: "sin_segundo", mensaje: "Cancelada. No hay strike por cancelar el mismo día del cierre." };
      return;
    }

    const horas = cfg.getInt("oferta_2do_horas") || 24;
    o.set("status", "oferta_2do_lugar");
    o.set("oferta_token", $security.randomStringWithAlphabet(24, "abcdefghijklmnopqrstuvwxyz0123456789"));
    o.set("oferta_expira", L.toPB(L.addHours(new Date(), horas)));
    o.set("oferta_monto", segunda.getInt("monto"));
    o.set("oferta_user", segunda.getString("user"));
    o.set("motivo", "ganador canceló el mismo día del cierre");
    tx.save(o);

    const u2 = tx.findRecordById("users", segunda.getString("user"));
    const link = `${L.baseURL(cfg)}/oferta.html?t=${o.getString("oferta_token")}`;
    L.enqueueWhatsApp(tx, {
      phone: u2.getString("phone"), plantilla: "segunda_oportunidad",
      texto: L.msgs.segundaOportunidad(cfg, o, a, link),
      params: L.tparams.segunda_oportunidad(cfg, o, a, link),
      order: o.id, user: u2.id,
    });

    out = { ok: true, resultado: "oferta_2do", mensaje: "Cancelada sin strike (mismo día). El lote se ofreció al segundo lugar." };
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

// ============================ VENDEDOR (impago §3.5) ============================

// El vendedor elige; la moderación también puede resolver un impago que el
// vendedor dejó colgado (si no, la orden quedaba sin salida para siempre).
routerAdd("POST", "/api/x/ordenes/{id}/elegir-garantia", (e) => {
  const L = require(`${__hooks}/lib.js`);

  let monto = 0;
  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    if (o.getString("vendedor") !== e.auth.id) {
      if (!L.esModerador(e.auth)) throw new ForbiddenError("No es tu orden.");
      L.exigirZona(e.auth, o); // moderando: solo en su tienda
    }
    if (o.getString("status") !== "impago") throw new BadRequestError("Esta orden no está en impago.");

    const cfg = L.getConfig(tx);
    const a = tx.findRecordById("auctions", o.getString("auction"));
    const vendedorId = o.getString("vendedor");
    monto = L.garantiaMonto(cfg, o.getInt("monto_final"), a.getInt("valor_referencia"), L.zonaDe(tx, o));

    o.set("status", "impago_garantia");
    tx.save(o);

    const col = tx.findCollectionByNameOrId("payouts");
    const p = new Record(col);
    p.set("order", o.id);
    p.set("zona", o.getString("zona")); // si no, la garantía no sale en el libro de su tienda
    p.set("beneficiario", vendedorId);
    p.set("monto", monto);
    p.set("tipo", "garantia");
    p.set("status", "pendiente");
    tx.save(p);

    // aviso a moderación: hay una garantía que cubrir
    const colS = tx.findCollectionByNameOrId("soporte");
    const s = new Record(colS);
    s.set("de_phone", e.auth.getString("phone"));
    s.set("nombre", e.auth.getString("alias"));
    s.set("texto", `[Garantía elegida] ${e.auth.getString("alias")} eligió la garantía de #${L.numStr(a)} — ${a.getString("titulo")}: ${L.fmtMoney(monto)}. Definir quién la cubre (tienda/moderador/miembro); el cartón pasa a quien pague.`);
    tx.save(s);

    L.logEvent(tx, "garantia_elegida", {
      auction: a.id, order: o.id, user: e.auth.id, actor: e.auth.id, data: { monto: monto },
    });
  });
  return e.json(200, { ok: true, monto: monto });
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/ordenes/{id}/elegir-cancelar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  $app.runInTransaction((tx) => {
    const o = tx.findRecordById("orders", e.request.pathValue("id"));
    if (o.getString("vendedor") !== e.auth.id) {
      if (!L.esModerador(e.auth)) throw new ForbiddenError("No es tu orden.");
      L.exigirZona(e.auth, o); // moderando: solo en su tienda
    }
    if (o.getString("status") !== "impago") throw new BadRequestError("Esta orden no está en impago.");
    o.set("status", "cerrada_sin_venta");
    o.set("motivo", "impago: el vendedor canceló para re-subastar");
    tx.save(o);
    L.logEvent(tx, "impago_cancelado_por_vendedor", {
      auction: o.getString("auction"), order: o.id, user: e.auth.id, actor: e.auth.id,
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// ============================ SEGUNDA OPORTUNIDAD ============================

routerAdd("GET", "/api/x/oferta/{token}", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const token = e.request.pathValue("token");
  let o;
  try {
    o = $app.findFirstRecordByFilter("orders", "oferta_token = {:t} && status = 'oferta_2do_lugar'", { t: token });
  } catch (_) {
    throw new NotFoundError("Oferta no encontrada o ya no está vigente.");
  }
  const a = $app.findRecordById("auctions", o.getString("auction"));
  return e.json(200, {
    titulo: a.getString("titulo"),
    numero: a.getInt("numero"),
    estado_carta: a.getString("estado_carta"),
    auction_id: a.id,
    fotos: a.getStringSlice("fotos"),
    monto: o.getInt("oferta_monto"),
    expira: o.getString("oferta_expira"),
    carton_en_tienda: !!o.getString("carton_recibido_at"),
  });
});

routerAdd("POST", "/api/x/oferta/{token}/aceptar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);

  const bloqueo = L.bloqueoUsuario(e.auth);
  if (bloqueo) throw new ForbiddenError(`No puedes aceptar: ${bloqueo}.`);

  let out = {};
  $app.runInTransaction((tx) => {
    const token = e.request.pathValue("token");
    let o;
    try {
      o = tx.findFirstRecordByFilter("orders", "oferta_token = {:t} && status = 'oferta_2do_lugar'", { t: token });
    } catch (_) {
      throw new NotFoundError("Oferta no encontrada o ya no está vigente.");
    }
    if (o.getString("oferta_user") !== e.auth.id) {
      throw new ForbiddenError("Esta oferta es para el segundo postor de la subasta.");
    }
    const expira = L.parseDT(o.getString("oferta_expira"));
    if (Date.now() >= expira.getTime()) {
      throw new BadRequestError("La oferta expiró (24 horas).");
    }

    const cfg = L.getConfig(tx);
    const a = tx.findRecordById("auctions", o.getString("auction"));

    // Orden nueva vinculada con flujo normal completo (§3.4)
    const nueva = D.crearOrden(tx, cfg, a, e.auth, o.getInt("oferta_monto"), {
      tipo: "segunda_oportunidad",
      parentId: o.id,
      cartonYaRecibido: !!o.getString("carton_recibido_at"),
    });

    o.set("status", "cancelada");
    o.set("motivo", "ganador canceló el mismo día; segunda oportunidad aceptada");
    tx.save(o);

    const vendedor = tx.findRecordById("users", o.getString("vendedor"));
    L.enqueueWhatsApp(tx, {
      phone: vendedor.getString("phone"), plantilla: "segunda_aceptada",
      texto: `El segundo lugar aceptó #${L.numStr(a)} — ${a.getString("titulo")} por ${L.fmtMoney(nueva.getInt("monto_final"))}. La venta sigue su flujo normal; recibirás ${L.fmtMoney(nueva.getFloat("payout_vendedor"))} al entregarse.`,
      order: nueva.id, user: vendedor.id,
    });

    if (nueva.getString("status") === "pendiente_pago") {
      L.enqueueWhatsApp(tx, {
        phone: e.auth.getString("phone"), plantilla: "carton_recibido_paga",
        texto: L.msgs.cartonRecibidoPaga(cfg, nueva, a),
        params: L.tparams.carton_recibido_paga(cfg, nueva, a),
        order: nueva.id, user: e.auth.id,
      });
    } else {
      L.enqueueWhatsApp(tx, {
        phone: e.auth.getString("phone"), plantilla: "ganaste_subasta",
        texto: L.msgs.ganaste(cfg, nueva, a),
        params: L.tparams.ganaste_subasta(cfg, nueva, a),
        order: nueva.id, user: e.auth.id,
      });
    }

    L.logEvent(tx, "segunda_oportunidad_aceptada", {
      auction: a.id, order: nueva.id, user: e.auth.id, actor: e.auth.id,
      data: { parent: o.id, monto: nueva.getInt("monto_final") },
    });

    out = { ok: true, orden: nueva.id, status: nueva.getString("status") };
  });
  return e.json(200, out);
}, $apis.requireAuth("users"));

routerAdd("POST", "/api/x/oferta/{token}/rechazar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  $app.runInTransaction((tx) => {
    const token = e.request.pathValue("token");
    let o;
    try {
      o = tx.findFirstRecordByFilter("orders", "oferta_token = {:t} && status = 'oferta_2do_lugar'", { t: token });
    } catch (_) {
      throw new NotFoundError("Oferta no encontrada o ya no está vigente.");
    }
    if (o.getString("oferta_user") !== e.auth.id) {
      throw new ForbiddenError("Esta oferta es para el segundo postor de la subasta.");
    }
    o.set("status", "cerrada_sin_venta");
    o.set("motivo", "segunda oportunidad rechazada");
    tx.save(o);

    const a = tx.findRecordById("auctions", o.getString("auction"));
    const vendedor = tx.findRecordById("users", o.getString("vendedor"));
    L.enqueueWhatsApp(tx, {
      phone: vendedor.getString("phone"), plantilla: "sin_venta",
      texto: `El segundo lugar no tomó #${L.numStr(a)} — ${a.getString("titulo")}. Puedes re-listarla desde tu cuenta.`,
      order: o.id, user: vendedor.id,
    });
    L.logEvent(tx, "segunda_oportunidad_rechazada", {
      auction: a.id, order: o.id, user: e.auth.id, actor: e.auth.id,
    });
  });
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));
