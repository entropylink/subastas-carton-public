/// <reference path="../pb_data/types.d.ts" />
//
// Cierra tres fugas que dejó la fase 2, encontradas por la revisión adversarial
// (dos de ellas reproducidas en vivo contra el binario):
//
// 1. CUALQUIER MIEMBRO PODÍA HACERSE MODERADOR DE UNA ZONA. La regla de
//    actualización de `users` bloquea rol, teléfono, strikes y estado… pero se
//    escribió antes de que existiera `zonas_moderadas`, así que ese campo pasaba
//    por un PATCH normal. Y como la regla de zona (`zonas_moderadas.id ?= zona`)
//    ni siquiera pide rol=moderador, con ponérselo bastaba para leer las
//    órdenes, la cola y los payouts —con el corte interno— de esa tienda.
//
// 2. LA AGENDA COMPLETA A UN GET DE DISTANCIA. `users` nunca se zonificó: un
//    moderador de cualquier tienda listaba a TODA la comunidad con su WhatsApp
//    y su CLABE. Es exactamente el dato por el que se cerró la bandeja al root.
//    Listar pasa a ser root-only; ver un usuario concreto sigue abierto a la
//    moderación porque el panel lo necesita para pintar comprador y vendedor
//    (expand), y ahí el teléfono y la CLABE los tapa enrich.
//
// 3. LA CAJA NEGRA ERA GLOBAL. `events` guarda montos, IP, códigos anulados y
//    los ids de órdenes de todas las zonas — la llave para atacar por id. Pasa
//    a root-only; el Red Rabbit ve los eventos de SUS órdenes por una ruta que
//    valida la zona (/api/x/mod/eventos).
//
// Las reglas se escriben ENTERAS: leer collection.listRule desde la JSVM no
// devuelve texto plano y un read-modify-write se pierde en silencio.
migrate((app) => {
  const ROOT = '@request.auth.rol = "root"';
  const MOD = '(@request.auth.rol = "moderador" || @request.auth.rol = "root")';

  const users = app.findCollectionByNameOrId("users");
  users.updateRule = 'id = @request.auth.id' +
    ' && @request.body.rol:isset = false' +
    ' && @request.body.phone:isset = false' +
    ' && @request.body.strikes:isset = false' +
    ' && @request.body.strikes_vendedor:isset = false' +
    ' && @request.body.suspendido_hasta:isset = false' +
    ' && @request.body.estado:isset = false' +
    ' && @request.body.zonas_moderadas:isset = false';
  // Enumerar la comunidad entera es del dueño; el panel busca usuarios por una
  // ruta que sí filtra por zona.
  users.listRule = `id = @request.auth.id || ${ROOT}`;
  users.viewRule = `id = @request.auth.id || ${MOD}`;
  app.save(users);

  const events = app.findCollectionByNameOrId("events");
  events.listRule = ROOT;
  events.viewRule = ROOT;
  app.save(events);
}, (app) => {
  const MOD = '(@request.auth.rol = "moderador" || @request.auth.rol = "root")';

  const users = app.findCollectionByNameOrId("users");
  users.updateRule = 'id = @request.auth.id' +
    ' && @request.body.rol:isset = false' +
    ' && @request.body.phone:isset = false' +
    ' && @request.body.strikes:isset = false' +
    ' && @request.body.strikes_vendedor:isset = false' +
    ' && @request.body.suspendido_hasta:isset = false' +
    ' && @request.body.estado:isset = false';
  users.listRule = `id = @request.auth.id || ${MOD}`;
  users.viewRule = `id = @request.auth.id || ${MOD}`;
  app.save(users);

  const events = app.findCollectionByNameOrId("events");
  events.listRule = MOD;
  events.viewRule = MOD;
  app.save(events);
});
