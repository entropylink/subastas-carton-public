/// <reference path="../pb_data/types.d.ts" />
//
// EXPEDIENTE DEL DINERO (15/ago/2026) — root-only.
//
// El dueño lo pidió así: "un historial detallado de los pagos, cobros, de qué
// subasta fueron, de qué usuario y cel a qué usuario y cel, fecha, si fue en
// efectivo o en spei, quién marcó el pago como recibido y toda la info
// sensible, para que no haya problemas". Es la hoja que se imprime cuando
// alguien reclama.
//
// La evidencia YA existía; lo que faltaba era juntarla. Cada dato sale de:
//   · quién marcó el pago  → events "pago_confirmado".actor (existe desde el
//     primer commit, así que las órdenes viejas TAMBIÉN lo tienen)
//   · efectivo o SPEI + fecha → del EVENTO, no de la fila: "deshacer pago"
//     borra orders.metodo y orders.pagada_at, y un cobro revertido debe seguir
//     contando su historia
//   · a dónde salió el dinero → payouts (pagado_via, evidencia, pagador)
//   · teléfonos y CLABEs   → users, con la advertencia de que son los de HOY
//
// POR QUÉ ROOT PURO Y NO "recortar campos al Red Rabbit": esta respuesta se
// arma a mano con getString/getFloat, así que NO pasa por onRecordEnrich y no
// le aplican los ocultamientos de enrich.pb.js (teléfonos, CLABE, código de
// recolección, cortes 5/3). Un solo candado que no se puede olvidar a medias.
//
// Trampas del JSVM respetadas: todos los helpers viven DENTRO del handler (las
// VMs ejecutoras no ven funciones de nivel de archivo), los json se leen con
// L.getJSON, y el filtro por `order` va SIN comillas invertidas (con ellas
// PocketBase devuelve un 400 genérico; ya mató una vez el botón 🕵️).

routerAdd("GET", "/api/x/mod/expediente", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El expediente del dinero es del dueño.");

  const q = e.request.url.query();
  const auctionId = String(q.get("auction") || "").trim();
  const orderId = String(q.get("order") || "").trim();
  if (!auctionId && !orderId) throw new BadRequestError("Falta la subasta o la orden.");

  // --- helpers (DENTRO del handler a propósito) ---

  // Una persona, con lo que se necesita para llamarle o pagarle. El teléfono y
  // la CLABE son los ACTUALES: si alguien cambió de número después del
  // movimiento, aquí sale el nuevo. Se rotula así en el panel para que un
  // cambio posterior no parezca un descuadre.
  const persona = (id) => {
    if (!id) return null;
    try {
      const u = $app.findRecordById("users", id);
      return {
        id: u.id, alias: u.getString("alias"), phone: u.getString("phone"),
        clabe: u.getString("clabe"), rol: u.getString("rol"),
      };
    } catch (_) {
      // Anonimizado por ARCO o borrado: un renglón no debe tumbar el expediente
      return { id: id, alias: "(cuenta borrada)", phone: "", clabe: "", rol: "" };
    }
  };

  // Quién apretó el botón. Actor vacío = lo hizo el sistema: NINGUNA ruta
  // humana pasa cadena vacía (todas mandan e.auth.id), y los crons llaman con
  // "". Por eso se pinta "⚙️ automático" y no como un hueco de información.
  const actorDe = (ev) => {
    const id = ev.getString("actor");
    if (!id) return { sistema: true, alias: "⚙️ automático" };
    const p = persona(id);
    return { sistema: false, alias: p.alias, phone: p.phone, id: p.id, rol: p.rol };
  };

  // OJO con el filtro: una subasta puede tener DOS órdenes (la del ganador que
  // canceló y la de segunda oportunidad), y los eventos de ambas llevan la
  // misma `auction`. Preguntar por "order = X || auction = Y" mete los eventos
  // de la orden hermana en esta, y el cobro de una acaba atribuido a la otra:
  // dinero mal asignado en el único papel que se enseña en un reclamo. Por eso
  // el DINERO se lee solo de los eventos de ESTA orden, y los de la subasta
  // (pujas, aprobación, cierre — esos no traen `order`) van únicamente como
  // contexto al final de la línea de tiempo.
  const evsOrden = (o) => $app.findRecordsByFilter(
    "events", "order = {:o}", "created", 500, 0, { o: o.id },
  ).filter(Boolean);
  const evsSubasta = (a) => $app.findRecordsByFilter(
    "events", "auction = {:a} && order = ''", "created", 500, 0, { a: a.id },
  ).filter(Boolean);

  // Expediente de UNA orden
  const expOrden = (o, a) => {
    const evs = evsOrden(o);
    const evData = (ev) => L.getJSON(ev, "data") || {};

    // El cobro se lee del ÚLTIMO pago_confirmado: si hubo deshacer y se volvió
    // a cobrar, manda el vigente. Los deshacer posteriores se listan aparte
    // para que se vea que ese dinero se revirtió y por orden de quién.
    let cobro = null;
    for (const ev of evs) {
      if (ev.getString("tipo") !== "pago_confirmado") continue;
      const d = evData(ev);
      cobro = {
        fecha: ev.getString("created"),
        metodo: d.metodo || o.getString("metodo") || "",
        monto_exacto: o.getInt("monto_final"),
        monto_recibido: typeof d.monto_recibido === "number" ? d.monto_recibido : o.getInt("monto_final"),
        // Sinceridad del registro: hasta hoy, si el moderador no tecleaba
        // nada, el evento AFIRMABA que entró el monto exacto. No se puede
        // desambiguar hacia atrás, así que lo viejo se marca "no consta".
        monto_capturado: d.monto_capturado === true,
        referencia: d.referencia || "",
        nota: d.nota || "",
        quien: actorDe(ev),
        deshecho_despues: false,
      };
    }
    const deshacer = [];
    for (const ev of evs) {
      if (ev.getString("tipo") !== "deshacer_pago") continue;
      const d = evData(ev);
      deshacer.push({
        fecha: ev.getString("created"), quien: actorDe(ev),
        motivo: d.motivo || "", metodo_previo: d.metodo || "", pagada_at_previo: d.pagada_at || "",
      });
      if (cobro && ev.getString("created") > cobro.fecha) cobro.deshecho_despues = true;
    }

    // Salidas: cada payout con su vía, su evidencia y quién lo marcó pagado.
    // El "quién" sale del evento payout_pagado del mismo (orden, tipo): es
    // unívoco porque solo puede haber UN payout pagado por (orden, tipo) —
    // anular exige status pendiente y deshacer-entrega rechaza si ya se pagó.
    const salidas = $app.findRecordsByFilter(
      "payouts", "order = {:o}", "created", 50, 0, { o: o.id },
    ).filter(Boolean).map((p) => {
      let quien = null, clabeDestino = "";
      // Los eventos NUEVOS traen el id del payout y el emparejamiento es
      // exacto. Los viejos solo traen el tipo: ahí se empareja por (orden,
      // tipo), que es unívoco porque no puede haber dos payouts PAGADOS del
      // mismo tipo en una orden (anular exige status pendiente, y deshacer
      // entrega rechaza si el de venta ya se pagó). El `status === "pagado"`
      // es lo que evita que un payout anulado herede el "quién lo marcó" de
      // su reemplazo — nunca se marcó, y decir lo contrario sería inventar.
      if (p.getString("status") === "pagado") {
        for (const ev of evs) {
          if (ev.getString("tipo") !== "payout_pagado") continue;
          const d = evData(ev);
          if (d.payout ? d.payout === p.id : d.tipo === p.getString("tipo")) {
            quien = actorDe(ev);
            clabeDestino = d.clabe_destino || "";
          }
        }
      }
      return {
        id: p.id, tipo: p.getString("tipo"), status: p.getString("status"),
        monto: p.getFloat("monto"),
        via: p.getString("pagado_via"), pagado_at: p.getString("pagado_at"),
        evidencia: p.getString("evidencia"),
        pagador: p.getString("pagador"), pagador_detalle: p.getString("pagador_detalle"),
        com_moderador: p.getFloat("com_moderador"), com_tienda: p.getFloat("com_tienda"),
        beneficiario: persona(p.getString("beneficiario")),
        clabe_destino: clabeDestino, // snapshot del día del pago (solo lo nuevo)
        quien: quien,
      };
    });

    return {
      id: o.id,
      status: o.getString("status"),
      tipo: o.getString("tipo"),
      creada: o.getString("created"),
      comprador: persona(o.getString("comprador")),
      vendedor: persona(o.getString("vendedor")),
      monto_final: o.getInt("monto_final"),
      comision: o.getFloat("comision"),
      payout_vendedor: o.getFloat("payout_vendedor"),
      com_moderador: o.getFloat("com_moderador"),
      com_tienda: o.getFloat("com_tienda"),
      codigo_recoleccion: o.getString("codigo_recoleccion"),
      carton_recibido_at: o.getString("carton_recibido_at"),
      pagada_at: o.getString("pagada_at"),
      entregada_at: o.getString("entregada_at"),
      motivo: o.getString("motivo"),
      notas: o.getString("notas"),
      cobro: cobro,
      deshacer: deshacer,
      salidas: salidas,
      // La caja negra COMPLETA y sin truncar, con actor resuelto: es justo lo
      // que el visor 🕵️ nunca mandó. Se mezclan los eventos de la subasta
      // (pujas, aprobación, cierre) para que la historia empiece donde de
      // verdad empieza, y se reordena por fecha porque vienen de dos consultas.
      linea: evs.concat(evsSubasta(a)).map((ev) => ({
        id: ev.id, fecha: ev.getString("created"), tipo: ev.getString("tipo"),
        de_la_subasta: !ev.getString("order"),
        actor: actorDe(ev), user: ev.getString("user") ? persona(ev.getString("user")) : null,
        data: evData(ev),
      })).sort((x, y) => (x.fecha < y.fecha ? -1 : x.fecha > y.fecha ? 1 : 0)),
    };
  };

  // --- resolver la subasta y TODAS sus órdenes ---
  // Una subasta puede tener dos (la del ganador que canceló y la de segunda
  // oportunidad): si se tratara la primera como la única, el dinero mostrado
  // no cuadraría con el libro.
  let a;
  if (orderId) {
    const o0 = $app.findRecordById("orders", orderId);
    a = $app.findRecordById("auctions", o0.getString("auction"));
  } else {
    a = $app.findRecordById("auctions", auctionId);
  }

  const ordenes = $app.findRecordsByFilter(
    "orders", "auction = {:a}", "created", 20, 0, { a: a.id },
  ).filter(Boolean).map((o) => expOrden(o, a));

  // La cuenta de la tienda donde entró el dinero. Son los datos VIGENTES de la
  // zona, no una foto del día del cobro: se rotula como tal.
  let zona = null;
  try {
    const z = L.zonaDe($app, a);
    if (z) {
      zona = {
        nombre: z.getString("nombre"), tienda: z.getString("tienda"),
        titular_pago: z.getString("titular_pago"), banco_pago: z.getString("banco_pago"),
        clabe_pago: z.getString("clabe_pago"), cuenta_pago: z.getString("cuenta_pago"),
      };
    }
  } catch (_) { zona = null; }

  return e.json(200, {
    subasta: {
      id: a.id, numero: a.getInt("numero"), titulo: a.getString("titulo"),
      status: a.getString("status"), estado_carta: a.getString("estado_carta"),
      monto_inicio: a.getInt("monto_inicio"), precio_actual: a.getInt("precio_actual"),
      num_pujas: a.getInt("num_pujas"), ends_at: a.getString("ends_at"),
      valor_referencia: a.getInt("valor_referencia"),
      vendedor: persona(a.getString("vendedor")),
    },
    zona: zona,
    ordenes: ordenes,
  });
}, $apis.requireAuth("users"));

// Buscador del expediente: devuelve subastas TERMINADAS que casen con el
// término (número, carta, alias, teléfono o código de recolección), para no
// tener que ir por la lista de órdenes. Root-only por lo mismo que arriba:
// filtra por teléfono, y eso ya es dato sensible.
routerAdd("GET", "/api/x/mod/expediente/buscar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("El expediente del dinero es del dueño.");

  const term = String(e.request.url.query().get("q") || "").trim().toLowerCase();
  if (!term) return e.json(200, { resultados: [] });

  const dig = term.replace(/\D/g, "");
  const num = parseInt(term.replace(/[#$]/g, ""), 10);

  // Se ancla en orders (que es lo que tiene dinero) y de ahí se sube a la
  // subasta; 400 filas cubren de sobra el histórico de la comunidad y evitan
  // un table scan largo en cada tecleo.
  const ords = $app.findRecordsByFilter("orders", "id != ''", "-created", 400, 0).filter(Boolean);
  const out = [];
  for (const o of ords) {
    let a, c, v;
    try {
      a = $app.findRecordById("auctions", o.getString("auction"));
      c = $app.findRecordById("users", o.getString("comprador"));
      v = $app.findRecordById("users", o.getString("vendedor"));
    } catch (_) { continue; }

    const casa =
      (Number.isFinite(num) && (a.getInt("numero") === num || o.getInt("monto_final") === num)) ||
      (dig.length >= 4 && (
        c.getString("phone").indexOf(dig) >= 0 || v.getString("phone").indexOf(dig) >= 0 ||
        o.getString("codigo_recoleccion").indexOf(dig) >= 0)) ||
      a.getString("titulo").toLowerCase().indexOf(term) >= 0 ||
      c.getString("alias").toLowerCase().indexOf(term) >= 0 ||
      v.getString("alias").toLowerCase().indexOf(term) >= 0;
    if (!casa) continue;

    out.push({
      auction: a.id, order: o.id, numero: a.getInt("numero"), titulo: a.getString("titulo"),
      status: o.getString("status"), monto_final: o.getInt("monto_final"),
      comprador: c.getString("alias"), vendedor: v.getString("alias"),
      creada: o.getString("created"),
    });
    if (out.length >= 40) break;
  }
  return e.json(200, { resultados: out });
}, $apis.requireAuth("users"));
