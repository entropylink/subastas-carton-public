/// <reference path="../pb_data/types.d.ts" />
//
// Ajustes de la revisión adversarial:
// - orders.com_moderador / com_tienda: el desglose interno 5/3 se CONGELA al
//   crear la orden (antes se recalculaba con la config vigente al entregar,
//   y un cambio de comisión en vuelo descuadraba el libro).
// - config.wa_app_secret: verificación de firma X-Hub-Signature-256 del
//   webhook de WhatsApp (opcional; sin él, el webhook queda abierto).
migrate((app) => {
  const orders = app.findCollectionByNameOrId("orders");
  orders.fields.add(new NumberField({ name: "com_moderador", min: 0 }));
  orders.fields.add(new NumberField({ name: "com_tienda", min: 0 }));
  app.save(orders);

  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new TextField({ name: "wa_app_secret", max: 100 }));
  app.save(config);
}, (app) => {
  const orders = app.findCollectionByNameOrId("orders");
  orders.fields.removeByName("com_moderador");
  orders.fields.removeByName("com_tienda");
  app.save(orders);

  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("wa_app_secret");
  app.save(config);
});
