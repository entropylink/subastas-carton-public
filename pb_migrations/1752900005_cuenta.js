/// <reference path="../pb_data/types.d.ts" />
//
// Número de cuenta para transferencias del MISMO banco (más corto y sin
// comisión que la CLABE interbancaria). Opcional; complementa a clabe_pago.
migrate((app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new TextField({ name: "cuenta_pago", max: 20 }));
  app.save(config);
}, (app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("cuenta_pago");
  app.save(config);
});
