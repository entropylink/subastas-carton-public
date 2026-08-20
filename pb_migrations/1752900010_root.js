/// <reference path="../pb_data/types.d.ts" />
//
// Dos niveles de moderación:
//
//   root      — el dueño de la app (nadie más). Todo.
//   moderador — los del Red Rabbit. Toda la operación diaria (cola, órdenes,
//               entregas, pagos, bandeja), pero sin tocar la app en sí:
//               ni roles, ni teléfonos, ni Config (tokens/webhooks), ni
//               pausa, ni borrados, ni anonimizaciones.
//
// Tres piezas:
//  1. El select de rol admite "root".
//  2. Las reglas de colecciones que decían rol = "moderador" aceptan también
//     root — sin esto, subir al dueño a root lo dejaría fuera de su propio
//     panel (las reglas del API viven aparte de los hooks). Se escriben
//     COMPLETAS y explícitas: leer collection.listRule desde el JSVM no
//     devuelve un string plano, así que un replace "si contiene" se salta
//     todo en silencio — nos pasó.
//  3. Config baja a ROOT-ONLY también a nivel de regla: con la regla vieja,
//     cualquier moderador podía leer la colección por la API directa
//     (pb.collection("config")...) y llevarse el token de la Cloud API y el
//     App Secret, aunque el panel jamás se los enseñara.
//
// Los moderadores existentes suben a root: a la fecha de esta migración los
// únicos son las cuentas del dueño (el segundo moderador aún no se registra; cuando entre,
// será "moderador" = Red Rabbit).
migrate((app) => {
  const MOD = '(@request.auth.rol = "moderador" || @request.auth.rol = "root")';

  const users = app.findCollectionByNameOrId("users");
  const rol = users.fields.getByName("rol");
  rol.values = ["miembro", "moderador", "root"];
  users.listRule = `id = @request.auth.id || ${MOD}`;
  users.viewRule = `id = @request.auth.id || ${MOD}`;
  app.save(users);

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.listRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  auctions.viewRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  app.save(auctions);

  const orders = app.findCollectionByNameOrId("orders");
  orders.listRule = `comprador = @request.auth.id || vendedor = @request.auth.id || oferta_user = @request.auth.id || ${MOD}`;
  orders.viewRule = `comprador = @request.auth.id || vendedor = @request.auth.id || ${MOD}`;
  app.save(orders);

  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.listRule = `beneficiario = @request.auth.id || ${MOD}`;
  payouts.viewRule = `beneficiario = @request.auth.id || ${MOD}`;
  app.save(payouts);

  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.listRule = MOD;
  tasks.viewRule = MOD;
  app.save(tasks);

  const events = app.findCollectionByNameOrId("events");
  events.listRule = MOD;
  events.viewRule = MOD;
  app.save(events);

  const soporte = app.findCollectionByNameOrId("soporte");
  soporte.listRule = MOD;
  soporte.viewRule = MOD;
  soporte.updateRule = `${MOD} && @request.body.de_phone:isset = false && @request.body.texto:isset = false && @request.body.payload:isset = false`;
  app.save(soporte);

  const config = app.findCollectionByNameOrId("config");
  config.listRule = '@request.auth.rol = "root"';
  config.viewRule = '@request.auth.rol = "root"';
  app.save(config);

  for (const u of app.findRecordsByFilter("users", 'rol = "moderador"', "", 500, 0)) {
    u.set("rol", "root");
    app.save(u);
  }
}, (app) => {
  const MOD = '@request.auth.rol = "moderador"';

  for (const u of app.findRecordsByFilter("users", 'rol = "root"', "", 500, 0)) {
    u.set("rol", "moderador");
    app.save(u);
  }

  const users = app.findCollectionByNameOrId("users");
  users.listRule = `id = @request.auth.id || ${MOD}`;
  users.viewRule = `id = @request.auth.id || ${MOD}`;
  const rol = users.fields.getByName("rol");
  rol.values = ["miembro", "moderador"];
  app.save(users);

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.listRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  auctions.viewRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  app.save(auctions);

  const orders = app.findCollectionByNameOrId("orders");
  orders.listRule = `comprador = @request.auth.id || vendedor = @request.auth.id || oferta_user = @request.auth.id || ${MOD}`;
  orders.viewRule = `comprador = @request.auth.id || vendedor = @request.auth.id || ${MOD}`;
  app.save(orders);

  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.listRule = `beneficiario = @request.auth.id || ${MOD}`;
  payouts.viewRule = `beneficiario = @request.auth.id || ${MOD}`;
  app.save(payouts);

  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.listRule = MOD;
  tasks.viewRule = MOD;
  app.save(tasks);

  const events = app.findCollectionByNameOrId("events");
  events.listRule = MOD;
  events.viewRule = MOD;
  app.save(events);

  const soporte = app.findCollectionByNameOrId("soporte");
  soporte.listRule = MOD;
  soporte.viewRule = MOD;
  soporte.updateRule = `${MOD} && @request.body.de_phone:isset = false && @request.body.texto:isset = false && @request.body.payload:isset = false`;
  app.save(soporte);

  const config = app.findCollectionByNameOrId("config");
  config.listRule = MOD;
  config.viewRule = MOD;
  app.save(config);
});
