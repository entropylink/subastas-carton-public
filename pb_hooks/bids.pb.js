/// <reference path="../pb_data/types.d.ts" />
//
// Pujas — regla de robustez §4.3.3: la puja y el cierre compiten por el mismo
// candado. Todo ocurre dentro de runInTransaction sobre la fila de la subasta;
// la validación re-verifica status y ends_at con la hora del servidor.

routerAdd("POST", "/api/x/subastas/{id}/pujar", (e) => {
  const L = require(`${__hooks}/lib.js`);

  const auth = e.auth;
  const bloqueo = L.bloqueoUsuario(auth);
  if (bloqueo) throw new ForbiddenError(`No puedes pujar: ${bloqueo}.`);

  const id = e.request.pathValue("id");
  const body = e.requestInfo().body;
  const monto = Math.trunc(Number(body.monto));

  if (!Number.isFinite(monto) || monto <= 0) {
    throw new BadRequestError("Monto inválido.");
  }
  if (monto > 1000000) {
    throw new BadRequestError("Monto fuera de rango. Si es en serio, contacta a la moderación.");
  }

  let result = {};

  $app.runInTransaction((tx) => {
    const a = tx.findRecordById("auctions", id);

    if (a.getString("status") !== "activa") {
      throw new BadRequestError("Esta subasta no está activa.");
    }
    if (a.getString("vendedor") === auth.id) {
      throw new ForbiddenError("Nadie puja en sus propias subastas (regla 15).");
    }
    // Cada tienda tiene sus reglas: la primera vez que pujas en una zona
    // nueva hay que leerlas y aceptarlas (fase 3 de multi-zona).
    L.exigirAceptacionZona(tx, auth, L.zonaDe(tx, a));
    if (a.getString("lider") === auth.id) {
      // Evita subirse el precio a sí mismo y el truco de "enterrar" al
      // segundo lugar bajo una pila de pujas propias
      throw new BadRequestError("Ya vas ganando esta subasta.");
    }

    const now = new Date();
    const endsAt = L.parseDT(a.getString("ends_at"));
    if (now.getTime() >= endsAt.getTime()) {
      // La hora oficial es la del servidor (regla 5): puja tardía no cuenta,
      // aunque el cron de cierre aún no haya pasado.
      throw new BadRequestError("La subasta ya cerró. Una puja posterior al cierre no cuenta.");
    }

    // Cada subasta define su propia escalera: el monto de inicio más
    // múltiplos de SU incremento (de 5 en 5, de 17 en 17, lo que el vendedor
    // haya fijado). Así la app nunca sugiere una cantidad que luego rechaza.
    const numPujas = a.getInt("num_pujas");
    const inicio = a.getInt("monto_inicio");
    const inc = a.getInt("incremento");
    const minimo = numPujas > 0 ? a.getInt("precio_actual") + inc : inicio;

    if (monto < minimo) {
      throw new BadRequestError(`La puja mínima válida es ${L.fmtMoney(minimo)}.`);
    }
    if (inc > 0 && (monto - inicio) % inc !== 0) {
      throw new BadRequestError(
        `Esta subasta sube de ${L.fmtMoney(inc)} en ${L.fmtMoney(inc)}. ` +
        `Montos válidos: ${L.fmtMoney(minimo)}, ${L.fmtMoney(minimo + inc)}, ${L.fmtMoney(minimo + 2 * inc)}…`,
      );
    }

    // Insertar la puja (insert-only)
    const bidsCol = tx.findCollectionByNameOrId("bids");
    const bid = new Record(bidsCol);
    bid.set("auction", a.id);
    bid.set("user", auth.id);
    bid.set("alias", auth.getString("alias") || "Usuario");
    bid.set("monto", monto);
    bid.set("anulada", false); // explícito: el filtro de recálculo no depende de NULL
    tx.save(bid);

    const liderPrevio = a.getString("lider");
    a.set("precio_actual", monto);
    a.set("lider", auth.id);
    a.set("num_pujas", numPujas + 1);

    // Anti-snipe (regla 4): puja en los últimos 3 min → cierre = ahora + 3 min,
    // con tope de 30 min de extensión acumulada. Usa los parámetros CONGELADOS
    // al aprobar la subasta (regla 16); config solo como respaldo de legado.
    const cfg = L.getConfig(tx);
    const ventanaMs = (a.getInt("as_ventana") || cfg.getInt("antisnipe_ventana") || 180) * 1000;
    const extensionMs = (a.getInt("as_extension") || cfg.getInt("antisnipe_extension") || 180) * 1000;
    const topeMs = (a.getInt("as_tope") || cfg.getInt("antisnipe_tope") || 1800) * 1000;

    let extendida = false;
    if (endsAt.getTime() - now.getTime() <= ventanaMs) {
      const acumMs = a.getInt("extension_acumulada") * 1000;
      let delta = (now.getTime() + extensionMs) - endsAt.getTime();
      if (delta > 0) {
        const margen = topeMs - acumMs;
        if (margen > 0) {
          if (delta > margen) delta = margen; // agotado el tope: cierre duro
          const nuevoEnds = new Date(endsAt.getTime() + delta);
          a.set("ends_at", L.toPB(nuevoEnds));
          a.set("extension_acumulada", Math.round((acumMs + delta) / 1000));
          extendida = true;
        }
      }
    }

    tx.save(a);

    // Aviso de sobrepuja (audit UX-26): en el chat del grupo todos veían las
    // pujas; aquí el líder desplazado se enteraría hasta abrir la página.
    // Un mensaje por desplazamiento se autolimita (el líder no puede
    // auto-sobrepujarse).
    if (liderPrevio && liderPrevio !== auth.id) {
      try {
        const previo = tx.findRecordById("users", liderPrevio);
        L.enqueueWhatsApp(tx, {
          phone: previo.getString("phone"), plantilla: "te_superaron",
          texto: L.msgs.teSuperaron(cfg, null, a, monto),
          params: L.tparams.te_superaron(cfg, a, monto),
          user: previo.id,
        });
      } catch (_) { /* líder previo no localizable */ }
    }

    L.logEvent(tx, "puja", {
      auction: a.id,
      user: auth.id,
      actor: auth.id,
      data: { monto: monto, extendida: extendida, ends_at: a.getString("ends_at"), ip: e.realIP() },
    });

    result = {
      ok: true,
      monto: monto,
      ends_at: a.getString("ends_at"),
      extendida: extendida,
      siguiente_minima: monto + a.getInt("incremento"),
    };
  });

  return e.json(200, result);
}, $apis.requireAuth("users"));
