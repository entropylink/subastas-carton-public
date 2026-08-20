/// <reference path="../pb_data/types.d.ts" />
//
// SOLO DESARROLLO (config.dev_mode = true): permite vencer plazos de una orden
// para probar impagos, ofertas expiradas y resguardo sin esperar días.
// En producción dev_mode va en OFF y esta ruta responde 403.

routerAdd("POST", "/api/x/dev/vencer", (e) => {
  const L = require(`${__hooks}/lib.js`);
  if (!L.esModerador(e.auth)) throw new ForbiddenError("Solo moderación.");
  const cfg = L.getConfig($app);
  if (!cfg.getBool("dev_mode")) throw new ForbiddenError("Solo disponible en modo desarrollo.");

  const body = e.requestInfo().body;
  const campo = String(body.campo || "");
  const segundos = Number.isFinite(Number(body.en_segundos)) ? Number(body.en_segundos) : -60;
  const nuevo = L.toPB(new Date(Date.now() + segundos * 1000));

  if (body.order) {
    const permitidos = ["carton_deadline", "pay_deadline", "oferta_expira", "recoleccion_deadline"];
    if (!permitidos.includes(campo)) throw new BadRequestError(`Campo inválido (${permitidos.join(", ")}).`);
    const o = $app.findRecordById("orders", String(body.order));
    o.set(campo, nuevo);
    $app.save(o);
    L.logEvent($app, "dev_vencer", { order: o.id, actor: e.auth.id, data: { campo: campo, valor: nuevo } });
    return e.json(200, { ok: true, valor: nuevo });
  }
  if (body.auction) {
    if (campo !== "ends_at") throw new BadRequestError("En subastas solo se ajusta ends_at.");
    const a = $app.findRecordById("auctions", String(body.auction));
    a.set("ends_at", nuevo);
    $app.save(a);
    L.logEvent($app, "dev_vencer", { auction: a.id, actor: e.auth.id, data: { campo: campo, valor: nuevo } });
    return e.json(200, { ok: true, valor: nuevo });
  }
  throw new BadRequestError("Indica order o auction.");
}, $apis.requireAuth("users"));
