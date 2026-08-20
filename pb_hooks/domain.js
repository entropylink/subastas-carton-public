/// <reference path="../pb_data/types.d.ts" />
//
// Transiciones de la máquina de estados de `orders` (§4.2) compartidas entre
// rutas y crons. TODAS estas funciones asumen que se les llama DENTRO de una
// transacción (reciben txApp) y solo tocan SQLite + encolan tasks (patrón
// outbox §4.3.4) — nunca llaman servicios externos.

const L = require(`${__hooks}/lib.js`);

// Crea la orden del ganador al cierre (o de la segunda oportunidad).
// opts: { tipo, parentId, cartonYaRecibido }
function crearOrden(tx, cfg, a, comprador, monto, opts) {
  opts = opts || {};
  // Cada tienda tiene su corte y sus plazos (fase 4 de multi-zona)
  const zona = L.zonaDe(tx, a);
  const d = L.desglose(cfg, monto, zona);
  const now = new Date();

  const col = tx.findCollectionByNameOrId("orders");
  const o = new Record(col);
  o.set("auction", a.id);
  // La zona la manda la SUBASTA: donde se subastó es donde se entrega. La
  // orden la hereda para que los avisos digan la tienda correcta sin tener
  // que ir a buscarla cada vez.
  o.set("zona", a.getString("zona"));
  o.set("comprador", comprador.id);
  o.set("vendedor", a.getString("vendedor"));
  o.set("monto_final", monto);
  o.set("comision", d.comision);
  o.set("payout_vendedor", d.payout);
  // El corte interno 5/3 se congela AQUÍ: si la comisión cambia después,
  // las órdenes ya creadas conservan su desglose y el libro sigue cuadrando.
  o.set("com_moderador", d.com_moderador);
  o.set("com_tienda", d.com_tienda);
  o.set("tipo", opts.tipo || "normal");
  o.set("closed_dia_mx", L.diaMX(now)); // regla 13: "el mismo día del cierre"
  if (opts.parentId) o.set("parent_order", opts.parentId);

  // Si el cartón ya está depositado en el Red Rabbit (segunda oportunidad con
  // cartón recibido, o vendedor con depósito previo obligatorio), el reloj de
  // pago arranca de inmediato — jamás esperar un cartón que ya está en tienda.
  const yaRecibido = opts.cartonYaRecibido || a.getBool("carton_depositado");
  if (yaRecibido) {
    o.set("status", "pendiente_pago");
    o.set("carton_recibido_at", L.toPB(now));
    o.set("pay_deadline", L.toPB(L.addDays(now, L.plazoZona(cfg, zona, "dias_pago", "plazo_pago_dias", 7))));
  } else {
    o.set("status", "esperando_carton");
    o.set("carton_deadline", L.toPB(L.addDays(now, L.plazoZona(cfg, zona, "dias_carton", "plazo_carton_dias", 7))));
  }
  tx.save(o);

  L.logEvent(tx, "orden_creada", {
    auction: a.id, order: o.id, user: comprador.id,
    data: { monto: monto, tipo: opts.tipo || "normal" },
  });

  return o;
}

// Cartón llegó al Red Rabbit → arranca el reloj de pago (regla 9)
function cartonRecibido(tx, cfg, o, actorId) {
  if (o.getString("status") !== "esperando_carton") {
    throw new BadRequestError("La orden no está esperando el cartón.");
  }
  const now = new Date();
  o.set("status", "pendiente_pago");
  o.set("carton_recibido_at", L.toPB(now));
  o.set("pay_deadline", L.toPB(L.addDays(now, L.plazoZona(cfg, L.zonaDe(tx, o), "dias_pago", "plazo_pago_dias", 7))));
  tx.save(o);

  const a = tx.findRecordById("auctions", o.getString("auction"));
  const comprador = tx.findRecordById("users", o.getString("comprador"));
  L.enqueueWhatsApp(tx, {
    phone: comprador.getString("phone"),
    plantilla: "carton_recibido_paga",
    texto: L.msgs.cartonRecibidoPaga(cfg, o, a),
    params: L.tparams.carton_recibido_paga(cfg, o, a),
    order: o.id, user: comprador.id,
  });

  L.logEvent(tx, "carton_recibido", { auction: a.id, order: o.id, actor: actorId });
  return o;
}

// Pago confirmado (botón SPEI o efectivo) → genera el código (§3.4: el código
// no existe hasta que hay pago). extra: { montoRecibido?, nota? } para el caso
// §10 "monto SPEI distinto al exacto" — queda asentado en la orden y en events.
function marcarPagada(tx, cfg, o, metodo, actorId, extra) {
  extra = extra || {};
  if (o.getString("status") !== "pendiente_pago") {
    throw new BadRequestError("La orden no está pendiente de pago.");
  }
  if (!["spei", "efectivo"].includes(metodo)) {
    throw new BadRequestError("Método inválido (spei o efectivo).");
  }
  const now = new Date();
  o.set("status", "pagada");
  o.set("metodo", metodo);
  o.set("pagada_at", L.toPB(now));
  o.set("recoleccion_deadline", L.toPB(L.addDays(now, cfg.getInt("recoleccion_dias") || 30)));
  o.set("codigo_recoleccion", L.genCodigo(tx));
  const lineas = [];
  if (extra.montoRecibido && extra.montoRecibido !== o.getInt("monto_final")) {
    lineas.push(`[pago] recibido ${L.fmtMoney(extra.montoRecibido)} (exacto: ${L.fmtMoney(o.getInt("monto_final"))})` +
      (extra.nota ? ` — ${extra.nota}` : ""));
  } else if (extra.nota) {
    lineas.push(`[pago] ${extra.nota}`);
  }
  // La referencia del SPEI NO se escribe aquí a propósito: `orders.notas` lo
  // lee la CONTRAPARTE por API (la viewRule incluye vendedor y comprador, y
  // enrich.pb.js solo tapa codigo_recoleccion y oferta_token). Con la clave de
  // rastreo, el monto y la fecha —que el vendedor ya tiene— se puede pedir el
  // CEP de Banxico, que devuelve nombre y cuenta del ordenante: justo los
  // datos del comprador que la app se esfuerza en no repartir. La referencia
  // vive solo en el evento `pago_confirmado`, que es root-only, y de ahí la
  // lee el expediente.
  if (lineas.length) {
    // notas tiene tope de 1000: un save que lo rebase ABORTA la transacción
    // entera y el cobro no se registra — con el cliente enfrente. Se recorta
    // antes de guardar; el dato íntegro vive en el evento, que no tiene tope.
    const previo = o.getString("notas");
    o.set("notas", ((previo ? previo + "\n" : "") + lineas.join("\n")).slice(0, 1000));
  }
  tx.save(o);

  const a = tx.findRecordById("auctions", o.getString("auction"));
  const comprador = tx.findRecordById("users", o.getString("comprador"));
  L.enqueueWhatsApp(tx, {
    phone: comprador.getString("phone"),
    plantilla: "pago_confirmado_codigo",
    texto: L.msgs.pagoConfirmadoCodigo(cfg, o, a),
    params: L.tparams.pago_confirmado_codigo(cfg, o, a),
    order: o.id, user: comprador.id,
  });

  // monto_capturado distingue "lo contaron y coincidió" de "nadie tecleó
  // nada": sin esa marca, el evento AFIRMABA que entró el monto exacto y un
  // cobro corto sin capturar se veía idéntico a uno verificado. Hacia atrás no
  // se puede desambiguar, así que el expediente pinta lo viejo como "no consta
  // captura" — mentir en el único papel que se enseña en un reclamo es peor
  // que admitir que ese dato no se pidió.
  L.logEvent(tx, "pago_confirmado", {
    auction: a.id, order: o.id, user: comprador.id, actor: actorId,
    data: {
      metodo: metodo,
      monto_recibido: extra.montoRecibido || o.getInt("monto_final"),
      monto_capturado: !!extra.montoRecibido,
      referencia: extra.referencia || "",
      nota: extra.nota || "",
      automatico: !actorId,
    },
  });
  return o;
}

// Entrega (tras inspección) → payout 92% al vendedor (§3.6)
function entregar(tx, cfg, o, actorId, porResguardo) {
  const st = o.getString("status");
  if (st !== "pagada" && st !== "en_disputa") {
    throw new BadRequestError("Solo se entregan órdenes pagadas.");
  }
  const now = new Date();
  o.set("status", porResguardo ? "entregada_por_resguardo" : "entregada");
  o.set("entregada_at", L.toPB(now));
  tx.save(o);

  const a = tx.findRecordById("auctions", o.getString("auction"));
  const vendedor = tx.findRecordById("users", o.getString("vendedor"));
  // Desglose CONGELADO al crear la orden (órdenes previas a la migración de
  // ajustes no lo traen: se recalcula como respaldo).
  let comMod = o.getFloat("com_moderador");
  let comTienda = o.getFloat("com_tienda");
  if (!comMod && !comTienda) {
    const d = L.desglose(cfg, o.getInt("monto_final"), L.zonaDe(tx, o));
    comMod = d.com_moderador;
    comTienda = d.com_tienda;
  }

  const col = tx.findCollectionByNameOrId("payouts");
  const p = new Record(col);
  p.set("order", o.id);
  p.set("zona", o.getString("zona")); // el corte se liquida con SU tienda
  p.set("beneficiario", vendedor.id);
  p.set("monto", o.getFloat("payout_vendedor"));
  p.set("tipo", "venta");
  p.set("status", "pendiente");
  p.set("com_moderador", comMod);
  p.set("com_tienda", comTienda);
  tx.save(p);

  L.enqueueWhatsApp(tx, {
    phone: vendedor.getString("phone"),
    plantilla: "payout_liberado",
    texto: L.msgs.payoutLiberado(cfg, o, a, o.getFloat("payout_vendedor")),
    params: L.tparams.payout_liberado(cfg, o, a, o.getFloat("payout_vendedor")),
    order: o.id, user: vendedor.id,
  });
  if (porResguardo) {
    // y al comprador: aviso de que su cartón queda en resguardo
    const comprador = tx.findRecordById("users", o.getString("comprador"));
    L.enqueueWhatsApp(tx, {
      phone: comprador.getString("phone"),
      plantilla: "resguardo",
      texto: L.msgs.resguardo(cfg, o, a),
      order: o.id, user: comprador.id,
    });
  }

  // El evento iba SIN data: la entrega es la que libera el dinero del
  // vendedor y ni el monto ni el reparto quedaban testificados. Se podía
  // reconstruir por join contra payouts, pero la caja negra debe sostenerse
  // sola — es lo que se lee cuando alguien reclama meses después.
  L.logEvent(tx, porResguardo ? "entregada_por_resguardo" : "entregada", {
    auction: a.id, order: o.id, user: o.getString("comprador"), actor: actorId,
    data: {
      payout: p.id, monto: o.getFloat("payout_vendedor"), vendedor: vendedor.id,
      com_moderador: comMod, com_tienda: comTienda,
      codigo: o.getString("codigo_recoleccion"),
      recalculado: !o.getFloat("com_moderador") && !o.getFloat("com_tienda"),
      automatico: !actorId, // el cron del resguardo llama sin actor
    },
  });
  return p;
}

// Impago (regla 11): suspensión 1 mes + strike (3.º = ban) y el vendedor elige
function aplicarImpago(tx, cfg, o, causa, actorId) {
  const st = o.getString("status");
  if (st !== "pendiente_pago" && st !== "esperando_carton") {
    throw new BadRequestError("La orden no admite impago desde su estado actual.");
  }
  const now = new Date();
  o.set("status", "impago");
  o.set("motivo", causa);
  tx.save(o);

  const comprador = tx.findRecordById("users", o.getString("comprador"));
  const strikes = comprador.getInt("strikes") + 1;
  comprador.set("strikes", strikes);
  const strikesBan = cfg.getInt("strikes_ban") || 3;
  if (comprador.getString("estado") === "ban") {
    // Un ban (manual o previo) NUNCA se degrada a suspensión temporal
  } else if (strikes >= strikesBan) {
    comprador.set("estado", "ban");
  } else {
    comprador.set("estado", "suspendido");
    comprador.set("suspendido_hasta", L.toPB(L.addDays(now, cfg.getInt("suspension_dias") || 30)));
  }
  tx.save(comprador);

  const a = tx.findRecordById("auctions", o.getString("auction"));
  const vendedor = tx.findRecordById("users", o.getString("vendedor"));
  const montoGarantia = L.garantiaMonto(cfg, o.getInt("monto_final"), a.getInt("valor_referencia"), L.zonaDe(tx, o));

  L.enqueueWhatsApp(tx, {
    phone: comprador.getString("phone"),
    plantilla: "impago_comprador",
    texto: L.msgs.impagoComprador(cfg, o, a),
    params: L.tparams.impago_comprador(cfg, o, a),
    order: o.id, user: comprador.id,
  });
  L.enqueueWhatsApp(tx, {
    phone: vendedor.getString("phone"),
    plantilla: "aviso_impago_elige",
    texto: L.msgs.impagoElige(cfg, o, a, montoGarantia),
    params: L.tparams.aviso_impago_elige(cfg, o, a, montoGarantia),
    order: o.id, user: vendedor.id,
  });

  L.logEvent(tx, "impago", {
    auction: a.id, order: o.id, user: comprador.id, actor: actorId || "",
    data: { causa: causa, strikes: strikes, garantia: montoGarantia },
  });
  return o;
}

// Crea el payout de reembolso y deja la orden en reembolso_pendiente
function iniciarReembolso(tx, cfg, o, actorId, motivo) {
  const st = o.getString("status");
  if (!["pagada", "en_disputa"].includes(st)) {
    throw new BadRequestError("Solo se reembolsan órdenes pagadas.");
  }
  o.set("status", "reembolso_pendiente");
  if (motivo) o.set("motivo", motivo);
  tx.save(o);

  const comprador = tx.findRecordById("users", o.getString("comprador"));
  const col = tx.findCollectionByNameOrId("payouts");
  const p = new Record(col);
  p.set("order", o.id);
  p.set("zona", o.getString("zona"));
  p.set("beneficiario", comprador.id);
  p.set("monto", o.getInt("monto_final"));
  p.set("tipo", "reembolso");
  p.set("status", "pendiente");
  tx.save(p);

  const a = tx.findRecordById("auctions", o.getString("auction"));
  L.enqueueWhatsApp(tx, {
    phone: comprador.getString("phone"),
    plantilla: "reembolso",
    texto: L.msgs.reembolso(cfg, o, a),
    order: o.id, user: comprador.id,
  });

  L.logEvent(tx, "reembolso_iniciado", {
    auction: a.id, order: o.id, user: comprador.id, actor: actorId, data: { motivo: motivo || "" },
  });
  return p;
}

module.exports = {
  crearOrden,
  cartonRecibido,
  marcarPagada,
  entregar,
  aplicarImpago,
  iniciarReembolso,
};
