/// <reference path="../pb_data/types.d.ts" />
//
// Crons (§4.3): los cierres y plazos se evalúan DESDE la base de datos — nada
// vive en memoria, reiniciar el servidor no corrompe ni duplica nada. Cada
// subasta/orden se procesa en su propia transacción que RE-VERIFICA el estado
// (una puja con anti-snipe en vuelo nunca pierde contra el cierre).

// Marca de arranque + latidos de cada cron en el store compartido:
// /api/x/salud los revisa para que UptimeRobot detecte crons muertos
// (el sitio puede responder 200 con toda la lógica de fondo parada).
$app.store().set("hb_boot", Date.now());
// La purga corre 1 vez al día: se siembra su latido al arrancar para que
// /api/x/salud no la marque "sin latido" hasta su primer tick real. Lo mismo
// con el corte del día, que sale a las 21:00.
$app.store().set("hb_purga", Date.now());
$app.store().set("hb_resumen", Date.now());

// ---------- cierre de subastas (cada minuto) ----------

cronAdd("cierres", "* * * * *", () => {
  $app.store().set("hb_cierres", Date.now());
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);

  const vencidas = $app.findRecordsByFilter(
    "auctions", "status = 'activa' && ends_at <= {:now}", "", 50, 0,
    { now: L.toPB(new Date()) },
  ).filter(Boolean);

  for (const stale of vencidas) {
    try {
      $app.runInTransaction((tx) => {
        const a = tx.findRecordById("auctions", stale.id);
        // Re-verificación dentro del candado (§4.3.3): si una puja acaba de
        // extender el cierre, esta subasta ya no está vencida.
        if (a.getString("status") !== "activa") return;
        const ends = L.parseDT(a.getString("ends_at"));
        const now = new Date();
        if (ends.getTime() > now.getTime()) return;

        const cfg = L.getConfig(tx);
        a.set("status", "cerrada");
        a.set("closed_at", L.toPB(now));

        if (a.getInt("num_pujas") === 0) {
          tx.save(a);
          const vendedor = tx.findRecordById("users", a.getString("vendedor"));
          L.enqueueWhatsApp(tx, {
            phone: vendedor.getString("phone"), plantilla: "sin_venta",
            texto: L.msgs.sinVenta(cfg, a),
            params: L.tparams.sin_venta(a, "cerró sin pujas"),
            user: vendedor.id,
          });
          L.logEvent(tx, "cierre_sin_pujas", { auction: a.id });
          return;
        }

        const ganadorId = a.getString("lider");
        a.set("ganador", ganadorId);
        // Si se aprobó sin fijar la referencia, la fija el mercado: lo que la
        // comunidad acabó pagando. Así la garantía por impago tiene una base
        // real y auditable en vez de un cero que dejaría al vendedor
        // entregando su cartón a cambio de nada.
        if (a.getInt("valor_referencia") <= 0) {
          a.set("valor_referencia", a.getInt("precio_actual"));
          L.logEvent(tx, "valor_referencia_automatico", {
            auction: a.id,
            data: { valor_referencia: a.getInt("precio_actual"), motivo: "se aprobó sin fijarlo" },
          });
        }
        tx.save(a);

        const comprador = tx.findRecordById("users", ganadorId);
        const o = D.crearOrden(tx, cfg, a, comprador, a.getInt("precio_actual"), {});

        const vendedor = tx.findRecordById("users", a.getString("vendedor"));
        if (o.getString("status") === "pendiente_pago") {
          // Cartón con depósito previo: el reloj de pago ya corre.
          //
          // Estos dos avisos iban SIN params: en modo API, Meta rechaza una
          // plantilla sin parámetros, así que el ganador de un vendedor con
          // depósito previo nunca recibía cómo pagar —y el reloj de 7 días
          // corría igual— hasta que al día 3 llegaba el primer recordatorio.
          L.enqueueWhatsApp(tx, {
            phone: comprador.getString("phone"), plantilla: "carton_recibido_paga",
            texto: `¡Ganaste #${L.numStr(a)} — ${a.getString("titulo")}! El cartón ya está en ${L.lugar($app, o)}.\n\n` +
              L.instruccionesPago(cfg, o),
            params: L.tparams.carton_recibido_paga(cfg, o, a),
            order: o.id, user: comprador.id,
          });
          // La plantilla aprobada "carton_vendido" dice "lleva el cartón antes
          // del {{3}}" — aquí sería mentira, el cartón YA está depositado. Se
          // manda con un nombre no mapeado para que salga el texto libre, el
          // mismo patrón que usa "segunda_aceptada".
          L.enqueueWhatsApp(tx, {
            phone: vendedor.getString("phone"), plantilla: "carton_vendido_depositado",
            texto: `Tu subasta #${L.numStr(a)} — ${a.getString("titulo")} se vendió en ${L.fmtMoney(o.getInt("monto_final"))}. ` +
              `Tu cartón ya está depositado en ${L.lugar($app, o)}; recibirás ${L.fmtMoney(o.getFloat("payout_vendedor"))} al entregarse.`,
            order: o.id, user: vendedor.id,
          });
        } else {
          L.enqueueWhatsApp(tx, {
            phone: comprador.getString("phone"), plantilla: "ganaste_subasta",
            texto: L.msgs.ganaste(cfg, o, a),
            params: L.tparams.ganaste_subasta(cfg, o, a),
            order: o.id, user: comprador.id,
          });
          L.enqueueWhatsApp(tx, {
            phone: vendedor.getString("phone"), plantilla: "carton_vendido",
            texto: L.msgs.cartonVendido(cfg, o, a),
            params: L.tparams.carton_vendido(cfg, o, a),
            order: o.id, user: vendedor.id,
          });
        }

        L.logEvent(tx, "cierre_con_ganador", {
          auction: a.id, order: o.id, user: ganadorId,
          data: { monto: a.getInt("precio_actual"), pujas: a.getInt("num_pujas") },
        });
      });
    } catch (err) {
      console.log("[cierres] error en", stale.id, String(err));
    }
  }
});

// ---------- plazos (cada minuto; congelado en pausa §4.4) ----------

cronAdd("plazos", "* * * * *", () => {
  $app.store().set("hb_plazos", Date.now());
  const L = require(`${__hooks}/lib.js`);
  const D = require(`${__hooks}/domain.js`);

  const cfg0 = L.getConfig($app);
  if (cfg0.getBool("pausada")) return; // la pausa congela todos los plazos

  const now = L.toPB(new Date());

  // 1) Vendedor no llevó el cartón en 7 días → se cancela sola, strike de VENDEDOR (§3.3)
  const sinCarton = $app.findRecordsByFilter(
    "orders", "status = 'esperando_carton' && carton_deadline <= {:now}", "", 50, 0, { now: now },
  ).filter(Boolean);
  for (const stale of sinCarton) {
    try {
      $app.runInTransaction((tx) => {
        const o = tx.findRecordById("orders", stale.id);
        if (o.getString("status") !== "esperando_carton") return;
        if (L.parseDT(o.getString("carton_deadline")).getTime() > Date.now()) return;

        const cfg = L.getConfig(tx);
        o.set("status", "cancelada_por_vendedor");
        o.set("motivo", `el cartón no llegó a ${L.lugar($app, o)} en el plazo`);
        tx.save(o);

        const vendedor = tx.findRecordById("users", o.getString("vendedor"));
        vendedor.set("strikes_vendedor", vendedor.getInt("strikes_vendedor") + 1);
        tx.save(vendedor);

        const a = tx.findRecordById("auctions", o.getString("auction"));
        const comprador = tx.findRecordById("users", o.getString("comprador"));
        L.enqueueWhatsApp(tx, {
          phone: comprador.getString("phone"), plantilla: "cancelacion_vendedor",
          texto: L.msgs.cancelacionVendedor(cfg, o, a),
          params: L.tparams.cancelacion_vendedor(cfg, o, a),
          order: o.id, user: comprador.id,
        });
        L.enqueueWhatsApp(tx, {
          phone: vendedor.getString("phone"), plantilla: "strike_vendedor",
          texto: L.msgs.strikeVendedor(cfg, o, a),
          params: L.tparams.strike_vendedor(cfg, o, a),
          order: o.id, user: vendedor.id,
        });
        L.logEvent(tx, "cancelada_por_vendedor", {
          auction: a.id, order: o.id, user: vendedor.id,
          data: { strikes_vendedor: vendedor.getInt("strikes_vendedor") },
        });
      });
    } catch (err) {
      console.log("[plazos] carton error", stale.id, String(err));
    }
  }

  // 2) Plazo de pago vencido → impago (§3.5)… SALVO que haya un aviso previo
  // pendiente: la regla 9 dice que quien avisa ANTES de vencer recibe su
  // prórroga — si la moderación no alcanzó a apretar el botón, la otorga el
  // cron (mismo cálculo y tope que la ruta manual). Impago solo sin aviso o
  // con el tope de 14 días ya agotado.
  const vencidas = $app.findRecordsByFilter(
    "orders", "status = 'pendiente_pago' && pay_deadline <= {:now}", "", 50, 0, { now: now },
  ).filter(Boolean);
  for (const stale of vencidas) {
    try {
      $app.runInTransaction((tx) => {
        const o = tx.findRecordById("orders", stale.id);
        if (o.getString("status") !== "pendiente_pago") return;
        const payDeadline = L.parseDT(o.getString("pay_deadline"));
        if (payDeadline.getTime() > Date.now()) return;

        const cfg = L.getConfig(tx);

        if (o.getBool("prorroga_solicitada") && !o.getBool("prorroga")) {
          const dias = cfg.getInt("prorroga_dias") || 7;
          const maxDias = cfg.getInt("prorroga_max_dias") || 14;
          const recibido = L.parseDT(o.getString("carton_recibido_at"));
          let target = L.addDays(payDeadline, dias);
          // El tope global (14 d) es de cuando el plazo de pago era 7 para
          // todos: una tienda con "días para pagar: 14" nacía ya en el tope y
          // la prórroga de la regla 9 no se otorgaba nunca. Con el 7+7 de
          // siempre esto sigue dando 14.
          const topeDias = Math.max(maxDias,
            L.plazoZona(cfg, L.zonaDe(tx, o), "dias_pago", "plazo_pago_dias", 7) + dias);
          const tope = L.addDays(recibido, topeDias);
          if (target.getTime() > tope.getTime()) target = tope;

          if (target.getTime() > payDeadline.getTime()) {
            o.set("pay_deadline", L.toPB(target));
            o.set("prorroga", true);
            o.set("prorroga_solicitada", false);
            o.set("recordatorios", {});
            tx.save(o);

            const a = tx.findRecordById("auctions", o.getString("auction"));
            const comprador = tx.findRecordById("users", o.getString("comprador"));
            L.enqueueWhatsApp(tx, {
              phone: comprador.getString("phone"), plantilla: "prorroga_otorgada",
              texto: L.msgs.prorrogaOtorgada(cfg, o, a),
              params: L.tparams.prorroga_otorgada(cfg, o, a),
              order: o.id, user: comprador.id,
            });
            L.logEvent(tx, "prorroga_auto", {
              auction: a.id, order: o.id, user: comprador.id,
              data: { pay_deadline: o.getString("pay_deadline"), motivo: "aviso previo pendiente al vencer (regla 9)" },
            });
            return;
          }
          // tope agotado: el aviso ya no da más días → impago normal
        }

        D.aplicarImpago(tx, cfg, o, "plazo_vencido", "");
      });
    } catch (err) {
      console.log("[plazos] impago error", stale.id, String(err));
    }
  }

  // 3) Oferta al 2.º lugar expirada (24 h)
  const ofertas = $app.findRecordsByFilter(
    "orders", "status = 'oferta_2do_lugar' && oferta_expira <= {:now}", "", 50, 0, { now: now },
  ).filter(Boolean);
  for (const stale of ofertas) {
    try {
      $app.runInTransaction((tx) => {
        const o = tx.findRecordById("orders", stale.id);
        if (o.getString("status") !== "oferta_2do_lugar") return;
        if (L.parseDT(o.getString("oferta_expira")).getTime() > Date.now()) return;
        o.set("status", "cerrada_sin_venta");
        o.set("motivo", "segunda oportunidad expirada (24 h)");
        tx.save(o);

        const cfg = L.getConfig(tx);
        const a = tx.findRecordById("auctions", o.getString("auction"));
        const vendedor = tx.findRecordById("users", o.getString("vendedor"));
        L.enqueueWhatsApp(tx, {
          phone: vendedor.getString("phone"), plantilla: "sin_venta",
          texto: `La oferta al segundo lugar de #${L.numStr(a)} — ${a.getString("titulo")} expiró sin respuesta. Puedes re-listarla desde tu cuenta: ${L.baseURL(cfg)}/cuenta.html`,
          params: L.tparams.sin_venta(a, "la oferta al 2.º lugar expiró sin respuesta"),
          order: o.id, user: vendedor.id,
        });
        L.logEvent(tx, "segunda_oportunidad_expirada", { auction: a.id, order: o.id });
      });
    } catch (err) {
      console.log("[plazos] oferta error", stale.id, String(err));
    }
  }

  // 4) Pagada sin recoger en 30 días → payout al vendedor, cartón en resguardo (§3.6 propuesta)
  const sinRecoger = $app.findRecordsByFilter(
    "orders", "status = 'pagada' && recoleccion_deadline != '' && recoleccion_deadline <= {:now}", "", 50, 0, { now: now },
  ).filter(Boolean);
  for (const stale of sinRecoger) {
    try {
      $app.runInTransaction((tx) => {
        const o = tx.findRecordById("orders", stale.id);
        if (o.getString("status") !== "pagada") return;
        if (L.parseDT(o.getString("recoleccion_deadline")).getTime() > Date.now()) return;
        D.entregar(tx, L.getConfig(tx), o, "", true);
      });
    } catch (err) {
      console.log("[plazos] resguardo error", stale.id, String(err));
    }
  }

  // 5) Suspensiones cumplidas → cuenta activa de nuevo (re-verificado en
  // transacción: un save con copia vieja podía revertir un ban concurrente)
  const suspendidos = $app.findRecordsByFilter(
    "users", "estado = 'suspendido' && suspendido_hasta != '' && suspendido_hasta <= {:now}", "", 100, 0, { now: now },
  ).filter(Boolean);
  for (const stale of suspendidos) {
    try {
      $app.runInTransaction((tx) => {
        const u = tx.findRecordById("users", stale.id);
        if (u.getString("estado") !== "suspendido") return;
        const hasta = u.getString("suspendido_hasta");
        if (!hasta || L.parseDT(hasta).getTime() > Date.now()) return;
        u.set("estado", "activo");
        u.set("suspendido_hasta", "");
        tx.save(u);
      });
    } catch (err) {
      console.log("[plazos] suspension error", stale.id, String(err));
    }
  }

  // 6) Limpieza de OTPs viejos (>1 h)
  try {
    const viejos = $app.findRecordsByFilter(
      "otps", "created <= {:d}", "", 200, 0, { d: L.toPB(new Date(Date.now() - 3600 * 1000)) },
    ).filter(Boolean);
    for (const v of viejos) $app.delete(v);
  } catch (err) {
    console.log("[plazos] limpieza otps error", String(err));
  }
});

// ---------- recordatorios (cada 10 min; §3.3) ----------

cronAdd("recordatorios", "*/10 * * * *", () => {
  $app.store().set("hb_recordatorios", Date.now());
  const L = require(`${__hooks}/lib.js`);

  const cfg0 = L.getConfig($app);
  if (cfg0.getBool("pausada")) return;

  const dia = 24 * 3600 * 1000;

  // Cada orden se procesa en SU transacción con re-fetch y re-verificación:
  // guardar la copia del listado inicial podía revertir un pago confirmado o
  // una prórroga concurrentes (save escribe la fila completa). Además, el
  // campo json se lee vía getString+JSON.parse (L.getJSON): record.get() de
  // un json devuelve bytes en goja y las marcas nunca se veían.

  const candidatas = $app.findRecordsByFilter(
    "orders", "status = 'esperando_carton' || status = 'pendiente_pago' || status = 'pagada'", "", 500, 0,
  ).filter(Boolean);

  for (const stale of candidatas) {
    try {
      $app.runInTransaction((tx) => {
        const o = tx.findRecordById("orders", stale.id);
        const st = o.getString("status");
        const cfg = L.getConfig(tx);
        const nowMs = Date.now();
        const marcas = L.getJSON(o, "recordatorios");

        let marca = null, plantilla = null, texto = null, destinoCampo = null, tplParams = null;

        // El "faltan 4 días" se escribió cuando el plazo era 7 para todos. Una
        // tienda con 3 días de plazo mandaba ese aviso pegado al de "se
        // vendió" y ya no volvía a avisar nada hasta que el cron cancelaba la
        // venta con strike. Si la ventana no da para 4 días, el aviso va a la
        // mitad del camino; con los 7 de siempre sale al día 3, igual que hoy.
        const umbralAviso = (deadline, inicioStr) => {
          const ini = L.parseDT(inicioStr);
          const inicio = ini ? ini.getTime() : deadline - 7 * dia;
          const ventana = deadline - inicio;
          return ventana > 4 * dia ? deadline - 4 * dia : inicio + ventana / 2;
        };

        if (st === "esperando_carton") {
          const deadline = L.parseDT(o.getString("carton_deadline")).getTime();
          if (nowMs >= umbralAviso(deadline, o.getString("created")) && !marcas.c3) {
            const a = tx.findRecordById("auctions", o.getString("auction"));
            marca = "c3"; plantilla = "recordatorio_carton"; destinoCampo = "vendedor";
            texto = L.msgs.recordatorioCartonVendedor(cfg, o, a);
            tplParams = L.tparams.recordatorio_carton(cfg, o, a);
          }
        } else if (st === "pendiente_pago") {
          const deadline = L.parseDT(o.getString("pay_deadline")).getTime();
          let restante = null;
          if (nowMs >= deadline - 12 * 3600 * 1000 && !marcas.pUlt) {
            marca = "pUlt"; restante = "HOY";
          } else if (nowMs >= deadline - 1 * dia && !marcas.p6) {
            marca = "p6"; restante = "mañana";
          } else if (nowMs >= umbralAviso(deadline, o.getString("carton_recibido_at") || o.getString("created")) && !marcas.p3) {
            marca = "p3"; restante = `el ${L.fmtFechaCortaMX(new Date(deadline))}`;
          }
          if (marca) {
            const a = tx.findRecordById("auctions", o.getString("auction"));
            plantilla = "recordatorio_pago"; destinoCampo = "comprador";
            texto = L.msgs.recordatorioPago(cfg, o, a, restante);
            tplParams = L.tparams.recordatorio_pago(cfg, o, a, restante);
          }
        } else if (st === "pagada") {
          // Recolección (§3.6): recordatorio a 5 días y ÚLTIMO AVISO 1 día
          // antes de que el cartón pase a resguardo y se libere el payout
          const v = o.getString("recoleccion_deadline");
          if (v) {
            const deadline = L.parseDT(v).getTime();
            if (nowMs >= deadline - 1 * dia && !marcas.rcUlt) {
              marca = "rcUlt";
            } else if (nowMs >= deadline - 5 * dia && !marcas.rc5) {
              marca = "rc5";
            }
            if (marca) {
              const a = tx.findRecordById("auctions", o.getString("auction"));
              plantilla = marca === "rcUlt" ? "ultimo_aviso_resguardo" : "recordatorio_recoleccion";
              destinoCampo = "comprador";
              texto = marca === "rcUlt"
                ? L.msgs.ultimoAvisoResguardo(cfg, o, a)
                : L.msgs.recordatorioRecoleccion(cfg, o, a);
            }
          }
        }

        if (!marca) return;
        const destino = tx.findRecordById("users", o.getString(destinoCampo));
        L.enqueueWhatsApp(tx, {
          phone: destino.getString("phone"), plantilla: plantilla,
          texto: texto, params: tplParams || undefined,
          order: o.id, user: destino.id,
        });
        marcas[marca] = true;
        o.set("recordatorios", marcas);
        tx.save(o);
      });
    } catch (err) {
      console.log("[recordatorios] error", stale.id, String(err));
    }
  }
});

// ---------- purga de retención (audit "Después" 34; diaria 09:00 UTC) ----------
// El aviso de privacidad declara estos plazos: mensajes operativos resueltos y
// soporte atendido se purgan a los 90 días; las FOTOS de subastas que nunca
// se publicaron (rechazadas/canceladas) o cerraron sin pujas también — las de
// ventas entregadas se conservan (evidencia de condición, regla 14).

cronAdd("purga", "0 9 * * *", () => {
  $app.store().set("hb_purga", Date.now());
  const L = require(`${__hooks}/lib.js`);
  const corte = L.toPB(new Date(Date.now() - 90 * 24 * 3600 * 1000));

  try {
    const tasksViejas = $app.findRecordsByFilter(
      "tasks", "(status = 'enviado' || status = 'cancelado') && created <= {:c}", "", 500, 0, { c: corte },
    ).filter(Boolean);
    for (const t of tasksViejas) $app.delete(t);

    const soporteViejo = $app.findRecordsByFilter(
      "soporte", "atendido = true && created <= {:c}", "", 500, 0, { c: corte },
    ).filter(Boolean);
    for (const s of soporteViejo) $app.delete(s);

    const candidatas = $app.findRecordsByFilter(
      "auctions",
      "((status = 'rechazada' || status = 'cancelada') || (status = 'cerrada' && num_pujas = 0)) && updated <= {:c}",
      "", 200, 0, { c: corte },
    ).filter(Boolean);
    const muertas = candidatas.filter((a) => a.getStringSlice("fotos").length > 0);
    for (const a of muertas) {
      a.set("fotos", []);
      $app.save(a);
    }

    if (tasksViejas.length || soporteViejo.length || muertas.length) {
      L.logEvent($app, "purga_retencion", {
        data: { tasks: tasksViejas.length, soporte: soporteViejo.length, subastas_sin_fotos: muertas.length },
      });
    }
  } catch (err) {
    console.log("[purga] error", String(err));
  }
});

// ---------- worker de la cola outbox (§4.3.4) ----------
// Las transacciones solo encolan; ESTE worker es el único que habla con el
// exterior, con reintentos e idempotencia (status/intentos en la fila).
// En modo "manual" no envía nada: la bandeja del panel muestra los pendientes
// con link wa.me y la moderación los marca enviados.

cronAdd("outbox", "* * * * *", () => {
  $app.store().set("hb_outbox", Date.now()); // late ANTES del check de modo
  const L = require(`${__hooks}/lib.js`);

  const cfg = L.getConfig($app);
  const modo = cfg.getString("whatsapp_mode") || "manual";
  if (modo !== "api") return;

  const token = cfg.getString("wa_token");
  const phoneId = cfg.getString("wa_phone_id");
  if (!token || !phoneId) return;

  // Avisos que la moderación quiere revisar antes de que salgan (el del
  // código de recolección autoriza una entrega). Se quedan pendientes, que es
  // exactamente como se ven los del modo manual: en Panel → 💬 WhatsApp con
  // su wa.me listo para mandar.
  // Se excluyen en la CONSULTA, no saltándolas después: como se quedan
  // pendientes para siempre, siempre entrarían en el lote de 20 ordenado por
  // antigüedad y, en cuanto se juntaran unas cuantas, taparían a los
  // automáticos que vienen detrás.
  const aMano = String(cfg.getString("wa_manual") || "")
    .split(",").map((s) => s.trim()).filter(Boolean);

  let filtro = "status = 'pendiente' && next_retry <= {:now}";
  const params = { now: L.toPB(new Date()) };
  aMano.forEach((p, i) => {
    filtro += ` && plantilla != {:m${i}}`;
    params[`m${i}`] = p;
  });

  const lote = $app.findRecordsByFilter("tasks", filtro, "created", 20, 0, params).filter(Boolean);

  for (const stale of lote) {
    // 1) CLAIM en transacción: re-verificar elegibilidad y adelantar
    // next_retry como lease de 3 min. Un tick solapado (envíos lentos > 60s)
    // ya no ve la task como elegible → no hay WhatsApps duplicados; y si el
    // save posterior falla, el reintento espera el lease en vez de spamear.
    let reclamada = false;
    try {
      $app.runInTransaction((tx) => {
        const t = tx.findRecordById("tasks", stale.id);
        if (t.getString("status") !== "pendiente") return;
        if (L.parseDT(t.getString("next_retry")).getTime() > Date.now()) return;
        t.set("next_retry", L.toPB(new Date(Date.now() + 3 * 60 * 1000)));
        tx.save(t);
        reclamada = true;
      });
    } catch (err) {
      console.log("[outbox] claim error", stale.id, String(err));
    }
    if (!reclamada) continue;

    // 2) Envío FUERA de transacción (§4.3.4).
    // Si config.wa_templates mapea la plantilla de la task a un template
    // aprobado en Meta, se envía type:"template" (válido fuera de la ventana
    // de 24 h — obligatorio para OTP, "ganaste" y recordatorios). Sin mapeo,
    // texto libre (solo entra dentro de la ventana de servicio; si Meta lo
    // rechaza, la task queda en error visible en el panel con su wa.me).
    let resultado = null, errorMsg = null, wamid = "";
    try {
      const lada = cfg.getString("pais_lada") || "52";
      let mapeo = {};
      try { mapeo = JSON.parse(cfg.getString("wa_templates") || "{}"); } catch (_) { mapeo = {}; }
      const tpl = mapeo[stale.getString("plantilla")];

      let cuerpo;
      if (tpl && tpl.name) {
        const payload = L.getJSON(stale, "payload");
        const params = Array.isArray(payload.params) ? payload.params : [];
        const componentes = [];
        if (params.length) {
          componentes.push({
            type: "body",
            parameters: params.map((p) => ({ type: "text", text: String(p).slice(0, 500) })),
          });
        }
        // Plantillas de categoría AUTHENTICATION (el OTP): Meta exige además
        // el parámetro del botón de copiar código (mismo valor que {{1}}).
        if (tpl.tipo === "auth" && params.length) {
          componentes.push({
            type: "button", sub_type: "url", index: "0",
            parameters: [{ type: "text", text: String(params[0]) }],
          });
        }
        cuerpo = {
          messaging_product: "whatsapp",
          to: `${lada}${stale.getString("to_phone")}`,
          type: "template",
          template: {
            name: tpl.name,
            language: { code: tpl.lang || "es_MX" },
            components: componentes,
          },
        };
      } else {
        cuerpo = {
          messaging_product: "whatsapp",
          to: `${lada}${stale.getString("to_phone")}`,
          type: "text",
          text: { body: stale.getString("texto") },
        };
      }

      const res = $http.send({
        url: `https://graph.facebook.com/v20.0/${phoneId}/messages`,
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cuerpo),
        timeout: 30,
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resultado = "ok";
        // El id que Meta le pone al mensaje (wamid). Es la ÚNICA forma de
        // cruzar después su acuse de entrega con esta task: sin guardarlo, el
        // webhook recibe "el mensaje wamid.X falló" y no sabe cuál era.
        try { wamid = String(res.json.messages[0].id || ""); } catch (_) { wamid = ""; }
      } else {
        errorMsg = `HTTP ${res.statusCode}: ${JSON.stringify(res.json).slice(0, 300)}`;
      }
    } catch (err) {
      errorMsg = String(err).slice(0, 300);
    }

    // 3) Marcar en transacción corta con re-fetch
    try {
      $app.runInTransaction((tx) => {
        const t = tx.findRecordById("tasks", stale.id);
        if (t.getString("status") !== "pendiente") return; // alguien lo resolvió a mano
        if (resultado === "ok") {
          t.set("status", "enviado");
          t.set("last_error", "");
          // "enviado" significa que Meta lo aceptó, no que llegó. El acuse
          // real lo pone el webhook en `entrega` minutos después.
          if (wamid) { t.set("wa_msg_id", wamid); t.set("entrega", "aceptado"); }
        } else {
          const intentos = t.getInt("intentos") + 1;
          t.set("intentos", intentos);
          t.set("last_error", errorMsg);
          // El OTP caduca en minutos: el backoff (2, 4, 8… min) lo reintentaría
          // con un código ya muerto y tardaría horas en llegar al panel. Como
          // su falla típica es "fuera de la ventana de 24 h" —que no se
          // arregla esperando— pasa a error de inmediato y la moderación lo
          // manda por wa.me mientras el código sigue vivo.
          const esOtp = t.getString("plantilla") === "otp";
          if (esOtp || intentos >= 10) {
            t.set("status", "error"); // visible en el panel para reenvío manual
          } else {
            const backoffMin = Math.min(Math.pow(2, intentos), 60);
            t.set("next_retry", L.toPB(new Date(Date.now() + backoffMin * 60 * 1000)));
          }
        }
        tx.save(t);
      });
    } catch (err) {
      console.log("[outbox] no se pudo marcar task", stale.id, String(err));
    }
  }
});

// ---------- adjuntos que llegan por WhatsApp (cada minuto) ----------
// La gente manda el comprobante de pago como foto. El webhook solo deja la
// marca —Meta reintenta si tarda en contestarle— y aquí se baja de verdad:
// Graph da primero una URL temporal y luego el archivo, las dos con el token.
// Guardarlo es obligatorio, no una comodidad: Meta borra la media a los 30
// días, así que la única copia del comprobante que va a existir es esta.

cronAdd("media", "* * * * *", () => {
  $app.store().set("hb_media", Date.now());
  const L = require(`${__hooks}/lib.js`);

  const cfg = L.getConfig($app);
  if ((cfg.getString("whatsapp_mode") || "manual") !== "api") return;
  const token = cfg.getString("wa_token");
  if (!token) return;

  const EXT = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "application/pdf": "pdf",
  };

  const pend = $app.findRecordsByFilter("soporte", "media_status = 'pendiente'", "created", 8, 0).filter(Boolean);
  for (const stale of pend) {
    const intentos = stale.getInt("media_intentos") + 1;
    let archivo = null, fallo = "";
    try {
      const m = L.getJSON(stale, "payload");
      const media = m.image || m.document || m.video || m.audio || m.sticker || null;
      const mediaId = (media && media.id) ? String(media.id) : "";
      if (!mediaId) throw new Error("el mensaje no traía adjunto");

      // 1) Graph da la URL (dura minutos y exige el mismo token)
      const meta = $http.send({
        url: `https://graph.facebook.com/v20.0/${mediaId}`,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        timeout: 20,
      });
      if (meta.statusCode !== 200 || !meta.json || !meta.json.url) {
        throw new Error(`Graph ${meta.statusCode} al pedir la liga`);
      }

      // 2) El archivo. fileFromURL no sirve aquí: no manda la cabecera del token.
      const bin = $http.send({
        url: String(meta.json.url),
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        timeout: 60,
      });
      if (bin.statusCode !== 200 || !bin.body || !bin.body.length) {
        throw new Error(`Graph ${bin.statusCode} al bajar el archivo`);
      }

      const mime = String(meta.json.mime_type || (media && media.mime_type) || "").split(";")[0];
      const ext = EXT[mime] || "bin";
      archivo = $filesystem.fileFromBytes(bin.body, `wa-${L.diaMX(new Date())}-${mediaId.slice(-8)}.${ext}`);
    } catch (err) {
      fallo = String(err).slice(0, 280);
    }

    try {
      // Se relee dentro de la transacción: bajar el archivo tarda, y guardar la
      // foto que se leyó antes reescribiría la fila entera — el "✓ atendido"
      // que alguien picó mientras tanto se perdería.
      $app.runInTransaction((tx) => {
        const s = tx.findRecordById("soporte", stale.id);
        // Si otro tick ya se lo llevó, no se pisa: bajar un archivo puede pasar
        // del minuto que hay entre corridas, y entonces dos ticks ven la misma
        // fila pendiente. El segundo dejaría un archivo huérfano en disco.
        if (s.getInt("media_intentos") >= intentos) return;
        s.set("media_intentos", intentos);
        if (archivo) {
          s.set("adjuntos", [archivo]);
          s.set("media_status", "listo");
          s.set("media_error", "");
        } else if (intentos >= 3) {
          s.set("media_status", "error");
          s.set("media_error", fallo);
        } else {
          s.set("media_error", fallo); // sigue pendiente: se reintenta al minuto
        }
        tx.save(s);
      });
    } catch (err) {
      console.log("[media] no se pudo guardar", stale.id, String(err));
    }
  }
});

// ---------- corte del día para el dueño (21:00 de México) ----------
// El único aviso de la app que no le habla a un miembro: le habla a quien
// tiene que pagar. Dice a quién, cuánto y por qué subasta, porque un total
// suelto no se puede pagar. Sale por la misma cola que todo lo demás, así que
// si no llega se ve en la bandeja como cualquier otro.

cronAdd("resumen", "0 3 * * *", () => {
  $app.store().set("hb_resumen", Date.now());
  const L = require(`${__hooks}/lib.js`);

  try {
    const cfg = L.getConfig($app);
    if (!cfg.getBool("resumen_diario")) return;
    // A las 03:00 UTC son las 21:00 en México: el día que se resume es el que
    // está terminando, no el de mañana.
    L.mandarResumen($app, cfg, L.resumenDiarioTexto($app, cfg));
  } catch (err) {
    console.log("[resumen] error", String(err));
  }
});
