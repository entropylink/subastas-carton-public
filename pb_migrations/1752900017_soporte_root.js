/// <reference path="../pb_data/types.d.ts" />
//
// La bandeja de WhatsApp pasa a ser SOLO del root (decisión del dueño,
// 31/jul/2026, al cerrar la fase 2 de multi-zona).
//
// El motivo es que no se puede zonificar: un mensaje que entra por WhatsApp
// —"oye, ¿cómo pago?"— no trae consigo de qué tienda es, así que no hay forma
// honesta de repartir la bandeja entre moderadores. Y ahí dentro se ven
// teléfonos y conversaciones de TODAS las zonas. Entre enseñárselo a todos o
// a nadie más que al dueño, gana lo segundo.
//
// Lo mismo con `tasks`: es la cola de avisos salientes, con el teléfono y el
// texto de cada mensaje de cada zona.
//
// Al Red Rabbit no le hace falta para operar: su trabajo son la cola de
// subastas, las órdenes, las entregas y los pagos de su tienda.
migrate((app) => {
  const ROOT = '@request.auth.rol = "root"';

  const soporte = app.findCollectionByNameOrId("soporte");
  soporte.listRule = ROOT;
  soporte.viewRule = ROOT;
  soporte.updateRule = `${ROOT} && @request.body.de_phone:isset = false && @request.body.texto:isset = false && @request.body.payload:isset = false`;
  app.save(soporte);

  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.listRule = ROOT;
  tasks.viewRule = ROOT;
  app.save(tasks);
}, (app) => {
  const MOD = '(@request.auth.rol = "moderador" || @request.auth.rol = "root")';

  const soporte = app.findCollectionByNameOrId("soporte");
  soporte.listRule = MOD;
  soporte.viewRule = MOD;
  soporte.updateRule = `${MOD} && @request.body.de_phone:isset = false && @request.body.texto:isset = false && @request.body.payload:isset = false`;
  app.save(soporte);

  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.listRule = MOD;
  tasks.viewRule = MOD;
  app.save(tasks);
});
