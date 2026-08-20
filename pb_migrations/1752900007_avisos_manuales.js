/// <reference path="../pb_data/types.d.ts" />
//
// Avisos que se mandan siempre a mano, aunque el modo sea Cloud API.
//
// No todo mensaje gana con salir solo: el del código de recolección es el que
// autoriza la entrega del cartón, y la moderación prefiere revisarlo antes de
// que salga. Es una lista, no un interruptor, para poder sumar otros después
// sin tocar código.
migrate((app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new TextField({ name: "wa_manual", max: 500 }));
  app.save(config);

  const filas = app.findRecordsByFilter("config", "id != ''", "", 1, 0);
  if (filas.length) {
    filas[0].set("wa_manual", "pago_confirmado_codigo");
    app.save(filas[0]);
  }
}, (app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("wa_manual");
  app.save(config);
});
