/// <reference path="../pb_data/types.d.ts" />
//
// Fase 2 (§13): estadísticas públicas y historial de vendedor.
// Solo agregados sobre información que ya es pública (los remates de subastas
// cerradas se ven en sus páginas; los alias son públicos en las pujas).

routerAdd("GET", "/api/x/stats", (e) => {
  const L = require(`${__hooks}/lib.js`);

  // Cache de 60 s (audit: endpoint público más caro; sin esto un curl en
  // loop degrada el VPS justo durante un cierre caliente). Solo strings y
  // números cruzan el store — los objetos de goja no viajan entre VMs.
  // Lo del root se calcula POR PETICIÓN y nunca entra al cache: el cache es
  // uno solo para todos, y si guardara la respuesta del dueño, el siguiente
  // anónimo del minuto la recibiría tal cual.
  const extrasRoot = (out) => {
    if (!L.esRoot(e.auth)) return out;
    const vendidas = $app.findRecordsByFilter(
      "orders", "status = 'pagada' || status = 'entregada' || status = 'entregada_por_resguardo'", "", 5000, 0,
    ).filter(Boolean);
    out.ventas_n = vendidas.length;
    out.ventas_total = vendidas.reduce((s, o) => s + o.getInt("monto_final"), 0);
    return out;
  };

  const t = Number($app.store().get("stats_cache_t")) || 0;
  if (Date.now() - t < 60 * 1000) {
    try {
      return e.json(200, extrasRoot(JSON.parse(String($app.store().get("stats_cache_v")))));
    } catch (_) { /* cache corrupto: recalcular */ }
  }

  const entregadas = $app.findRecordsByFilter(
    "orders", "status = 'entregada' || status = 'entregada_por_resguardo'", "-entregada_at", 5000, 0,
  ).filter(Boolean);

  // cache de subastas para no re-consultar por orden
  const subastas = {};
  const subastaDe = (o) => {
    const id = o.getString("auction");
    if (!subastas[id]) {
      try { subastas[id] = $app.findRecordById("auctions", id); } catch (_) { subastas[id] = null; }
    }
    return subastas[id];
  };

  const porCondicion = {};
  let totalMonto = 0;
  const ultimas = [];

  for (const o of entregadas) {
    const a = subastaDe(o);
    if (!a) continue;
    const cond = a.getString("estado_carta") || "Otro";
    const monto = o.getInt("monto_final");
    totalMonto += monto;
    if (!porCondicion[cond]) porCondicion[cond] = { n: 0, suma: 0, max: 0 };
    porCondicion[cond].n++;
    porCondicion[cond].suma += monto;
    if (monto > porCondicion[cond].max) porCondicion[cond].max = monto;
    if (ultimas.length < 10) {
      ultimas.push({
        numero: a.getInt("numero"),
        titulo: a.getString("titulo"),
        condicion: cond,
        monto: monto,
        fecha: o.getString("entregada_at"),
      });
    }
  }

  const condiciones = {};
  for (const c of Object.keys(porCondicion)) {
    const x = porCondicion[c];
    condiciones[c] = { n: x.n, promedio: L.round2(x.suma / x.n), max: x.max };
  }

  const out = {
    subastas_activas: $app.countRecords("auctions", $dbx.hashExp({ status: "activa" })),
    // El contador de la portada: todo lo que se ha llevado (activas +
    // cerradas). Las canceladas y rechazadas no cuentan a propósito — el
    // número debe cuadrar con lo que el historial público enseña.
    total_subastas: $app.countRecords("auctions", $dbx.or(
      $dbx.hashExp({ status: "activa" }), $dbx.hashExp({ status: "cerrada" }),
    )),
    total_entregadas: entregadas.length,
    total_monto: totalMonto,
    por_condicion: condiciones,
    ultimas: ultimas,
  };
  $app.store().set("stats_cache_v", JSON.stringify(out));
  $app.store().set("stats_cache_t", Date.now());
  return e.json(200, extrasRoot(out));
});

// Los vendedores que alimentan el filtro de la portada (15/ago/2026).
// POR QUÉ un endpoint y no un filtro del cliente: `vendedor.alias ~ '...'`
// sobre auctions devuelve CERO a un visitante sin sesión —la listRule de
// users es root-only y el join no la salta—, y encima falla en silencio, que
// es la peor forma de fallar. Aquí se resuelve el alias a un id, y el cliente
// filtra por `vendedor = '<id>'`, que sí es un campo directo de la subasta.
//
// Solo salen quienes YA son públicos: los que tienen al menos una subasta
// activa o cerrada, que es exactamente lo que cualquiera puede ver navegando
// la portada (y lo que /api/x/vendedor/{id} ya expone uno por uno). Nunca la
// lista de usuarios, nunca un teléfono.
routerAdd("GET", "/api/x/vendedores", (e) => {
  const t = Number($app.store().get("vend_cache_t")) || 0;
  if (Date.now() - t < 120 * 1000) {
    try {
      return e.json(200, JSON.parse(String($app.store().get("vend_cache_v"))));
    } catch (_) { /* cache corrupto: recalcular */ }
  }

  const publicas = $app.findRecordsByFilter(
    "auctions", "status = 'activa' || status = 'cerrada'", "-created", 5000, 0,
  ).filter(Boolean);

  const cuenta = {};
  for (const a of publicas) {
    const v = a.getString("vendedor");
    if (v) cuenta[v] = (cuenta[v] || 0) + 1;
  }

  const out = [];
  for (const id of Object.keys(cuenta)) {
    try {
      const u = $app.findRecordById("users", id);
      const alias = u.getString("alias");
      if (alias) out.push({ id: id, alias: alias, n: cuenta[id] });
    } catch (_) { /* cuenta borrada por ARCO: se omite */ }
  }
  out.sort((x, y) => (x.alias.toLowerCase() < y.alias.toLowerCase() ? -1 : 1));

  const res = { vendedores: out };
  $app.store().set("vend_cache_v", JSON.stringify(res));
  $app.store().set("vend_cache_t", String(Date.now()));
  return e.json(200, res);
});

routerAdd("GET", "/api/x/vendedor/{id}", (e) => {
  const id = e.request.pathValue("id");
  let u;
  try {
    u = $app.findRecordById("users", id);
  } catch (_) {
    throw new NotFoundError("Vendedor no encontrado.");
  }

  const cuenta = (filtro) =>
    $app.findRecordsByFilter("orders", filtro, "", 5000, 0, { v: id }).filter(Boolean).length;

  return e.json(200, {
    alias: u.getString("alias") || "Miembro",
    entregadas: cuenta("vendedor = {:v} && (status = 'entregada' || status = 'entregada_por_resguardo')"),
    canceladas_sin_carton: cuenta("vendedor = {:v} && status = 'cancelada_por_vendedor'"),
    garantias: cuenta("vendedor = {:v} && status = 'impago_garantia'"),
    subastas_publicadas: $app.findRecordsByFilter(
      "auctions", "vendedor = {:v} && (status = 'activa' || status = 'cerrada')", "", 5000, 0, { v: id },
    ).filter(Boolean).length,
  });
});
