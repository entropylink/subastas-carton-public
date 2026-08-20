/// <reference path="../pb_data/types.d.ts" />
//
// El corte: cuánto lleva la tienda y cuánto el dueño de la app.
//
// La app calcula sola el 5/3 de cada venta y lo congela en la orden, pero el
// reparto de verdad ocurre fuera: se le liquida a la tienda, el dueño saca lo
// suyo, y a veces se vende algo en mostrador que también genera corte. Sin
// dónde anotar todo eso, el número del panel es el de las ventas de la app y
// no el saldo real — que es justo el que hay que pagar.
//
// TODO esto es del root. El Red Rabbit opera la tienda (cola, órdenes,
// entregas, pagos); cuánto lleva ganado cada parte y cuándo se liquidó no es
// asunto suyo, y era la petición explícita: "sólo por el root, no por los
// moderadores".
//
// OJO con la JSVM: los handlers corren en VMs ejecutoras que NO ven funciones
// ni constantes declaradas a nivel de archivo. Todo lo compartido sale de
// lib.js con require() DENTRO del handler.

// ---------- lectura: saldos, movimientos y porcentajes ----------

routerAdd("GET", "/api/x/mod/cortes", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El corte es del dueño.");

  const cfg = L.getConfig($app);
  const zonas = $app.findRecordsByFilter("zonas", "id != ''", "+orden", 50, 0).filter(Boolean);

  const nombreZona = {};
  const porZona = zonas.map((z) => {
    nombreZona[z.id] = z.getString("nombre");
    const c = L.cortesZona(cfg, z);
    return {
      id: z.id,
      nombre: z.getString("nombre"),
      tienda: z.getString("tienda"),
      activa: z.getBool("activa"),
      // Qué porcentajes está usando HOY esta tienda y de dónde salen: los
      // suyos o los generales. Sin decir cuál, el "double check" no se puede
      // hacer — un 3 % heredado y un 3 % propio se ven igual y se cambian en
      // lugares distintos.
      pct_moderador: c.mod,
      pct_tienda: c.tienda,
      pct_propios: c.propia,
      resumen: L.cortesResumen($app, `zona = "${z.id}"`),
    };
  });

  const movs = $app.findRecordsByFilter("cortes_mov", "id != ''", "-fecha", 200, 0).filter(Boolean);

  return e.json(200, {
    // El global no es la suma de las tiendas: incluye lo que quedó sin zona
    // (registros viejos, una tienda borrada). Se manda aparte a propósito.
    resumen: L.cortesResumen($app, ""),
    zonas: porZona,
    // Los generales, para cuando una tienda no puso los suyos
    pct_moderador_general: cfg.getFloat("corte_moderador_pct") || 5,
    pct_tienda_general: cfg.getFloat("corte_tienda_pct") || 3,
    movimientos: movs.map((m) => ({
      id: m.id,
      tipo: m.getString("tipo"),
      fecha: m.getString("fecha"),
      concepto: m.getString("concepto"),
      metodo: m.getString("metodo"),
      base: m.getFloat("base"),
      com_tienda: m.getFloat("com_tienda"),
      com_moderador: m.getFloat("com_moderador"),
      nota: m.getString("nota"),
      zona: L.relId(m, "zona"),
      zona_nombre: nombreZona[L.relId(m, "zona")] || "",
    })),
  });
}, $apis.requireAuth("users"));

// ---------- el corte del día, ahora ----------
//
// El mismo texto que sale solo a las 21:00. Sirve para dos cosas: verlo cuando
// haga falta sin esperar a la noche, y comprobar que el que se manda es el que
// se probó — si el botón armara su propio mensaje, el de la noche no lo
// revisaría nadie nunca.

routerAdd("POST", "/api/x/mod/resumen", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El corte es del dueño.");

  const cfg = L.getConfig($app);
  const res = L.resumenDiarioTexto($app, cfg);
  // Con ?solo_ver=1 se mira sin gastar un WhatsApp.
  const soloVer = String(e.request.url.query().get("solo_ver") || "") === "1";
  const enviados = soloVer ? 0 : L.mandarResumen($app, cfg, res);
  return e.json(200, { ok: true, texto: res.texto, enviados: enviados });
}, $apis.requireAuth("users"));

// ---------- alta de un movimiento ----------
//
// Cuatro formas de mover el corte, y cada una pide cosas distintas:
//
//   venta_externa      → el remate y cómo se pagó; los cortes los saca la app
//                        con los porcentajes de ESA tienda (que es el punto:
//                        que una venta de mostrador se reparta igual que una
//                        de la app, sin cuentas de servilleta).
//   liquidacion_tienda → ya le pagué a la tienda: resta de su saldo.
//   liquidacion_dueno  → ya saqué lo mío: resta del mío.
//   ajuste             → corrección a mano de una o las dos partes, con su
//                        motivo obligatorio. Es la válvula de escape, y por eso
//                        es la única que deja escribir cantidades libres.

routerAdd("POST", "/api/x/mod/cortes", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El corte es del dueño.");

  const body = e.requestInfo().body;
  const tipo = String(body.tipo || "");
  if (!["venta_externa", "liquidacion_tienda", "liquidacion_dueno", "ajuste"].includes(tipo)) {
    throw new BadRequestError("Tipo de movimiento inválido.");
  }
  const concepto = String(body.concepto || "").trim();
  if (concepto.length < 3) throw new BadRequestError("Escribe de qué se trata el movimiento.");

  // Cantidades: se aceptan enteros y centavos, nunca texto raro ni infinitos.
  const num = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BadRequestError("Cantidad inválida.");
    if (Math.abs(n) > 10000000) throw new BadRequestError("Esa cantidad está fuera de rango.");
    return Math.round(n * 100) / 100;
  };

  // La fecha se guarda al mediodía UTC a propósito: así el día que se escribe
  // es el día que se lee, en México y en UTC. Guardarla a medianoche hacía que
  // un movimiento del 8 se viera como del 7 en la lista.
  const fechaTxt = String(body.fecha || "").slice(0, 10);
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(fechaTxt)
    ? new Date(`${fechaTxt}T12:00:00.000Z`)
    : new Date();
  if (isNaN(fecha.getTime())) throw new BadRequestError("Fecha inválida.");

  let creado = {};
  $app.runInTransaction((tx) => {
    const cfg = L.getConfig(tx);

    let zona = null;
    const zonaId = String(body.zona || "");
    if (zonaId) {
      try { zona = tx.findRecordById("zonas", zonaId); }
      catch (_) { throw new BadRequestError("Esa tienda no existe."); }
    } else {
      zona = L.zonaPorDefecto(tx);
    }

    const metodo = ["spei", "efectivo"].includes(String(body.metodo || "")) ? String(body.metodo) : "";
    let base = 0, comTienda = 0, comMod = 0;

    if (tipo === "venta_externa") {
      base = num(body.base);
      if (base <= 0) throw new BadRequestError("El monto de la venta tiene que ser mayor que cero.");
      if (!metodo) throw new BadRequestError("Di cómo se pagó: SPEI o efectivo.");
      const c = L.cortesZona(cfg, zona);
      comTienda = L.round2(base * c.tienda / 100);
      comMod = L.round2(base * c.mod / 100);
    } else if (tipo === "liquidacion_tienda") {
      const monto = num(body.monto);
      if (monto <= 0) throw new BadRequestError("Lo liquidado tiene que ser mayor que cero.");
      comTienda = -monto;
    } else if (tipo === "liquidacion_dueno") {
      const monto = num(body.monto);
      if (monto <= 0) throw new BadRequestError("Lo liquidado tiene que ser mayor que cero.");
      comMod = -monto;
    } else {
      comTienda = num(body.com_tienda || 0);
      comMod = num(body.com_moderador || 0);
      if (comTienda === 0 && comMod === 0) {
        throw new BadRequestError("Un ajuste de cero no ajusta nada.");
      }
      if (!String(body.nota || "").trim()) {
        throw new BadRequestError("Un ajuste a mano lleva motivo: es lo único que lo explica después.");
      }
    }

    const col = tx.findCollectionByNameOrId("cortes_mov");
    const m = new Record(col);
    if (zona) m.set("zona", zona.id);
    m.set("tipo", tipo);
    m.set("fecha", L.toPB(fecha));
    m.set("concepto", concepto.slice(0, 160));
    if (metodo) m.set("metodo", metodo);
    m.set("base", base);
    m.set("com_tienda", comTienda);
    m.set("com_moderador", comMod);
    m.set("nota", String(body.nota || "").slice(0, 300));
    m.set("actor", e.auth.id);
    tx.save(m);

    L.logEvent(tx, "corte_movimiento", {
      actor: e.auth.id,
      data: { tipo: tipo, concepto: concepto.slice(0, 80), com_tienda: comTienda, com_moderador: comMod, metodo: metodo },
    });

    creado = { id: m.id, com_tienda: comTienda, com_moderador: comMod };
  });

  return e.json(200, { ok: true, movimiento: creado });
}, $apis.requireAuth("users"));

// ---------- borrar un movimiento ----------
// Se borra de verdad, no se marca: es un cuaderno de contabilidad de una
// persona, no un registro legal, y dejar basura tachada dentro estorba más de
// lo que protege. Lo que sí queda es el rastro en la caja negra.

routerAdd("DELETE", "/api/x/mod/cortes/{id}", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El corte es del dueño.");

  $app.runInTransaction((tx) => {
    const m = tx.findRecordById("cortes_mov", e.request.pathValue("id"));
    L.logEvent(tx, "corte_movimiento_borrado", {
      actor: e.auth.id,
      data: {
        tipo: m.getString("tipo"), concepto: m.getString("concepto"),
        com_tienda: m.getFloat("com_tienda"), com_moderador: m.getFloat("com_moderador"),
      },
    });
    tx.delete(m);
  });

  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));
