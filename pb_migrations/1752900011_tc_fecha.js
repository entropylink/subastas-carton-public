/// <reference path="../pb_data/types.d.ts" />
//
// Sello de CUÁNDO se refrescó el tipo de cambio por última vez. Con él, el
// 💎 de la cola actualiza la tasa solo (máximo una vez al día, de
// open.er-api.com) en lugar de esperar a que la moderación se acuerde.
migrate((app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new DateField({ name: "tipo_cambio_at" }));
  app.save(config);
}, (app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("tipo_cambio_at");
  app.save(config);
});
