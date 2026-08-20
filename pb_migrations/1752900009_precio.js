/// <reference path="../pb_data/types.d.ts" />
//
// Tipo de cambio USD→MXN para sugerir el valor de referencia: los precios de
// mercado de las cartas vienen en dólares (Scryfall/TCGplayer) y la garantía
// se calcula en pesos. Lo fija la moderación desde el panel y conviene
// refrescarlo de vez en cuando; no se consulta a ningún banco en vivo para
// que una fuente caída no estorbe una aprobación.
migrate((app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new NumberField({ name: "tipo_cambio_usd", min: 0 }));
  app.save(config);

  const filas = app.findRecordsByFilter("config", "id != ''", "", 1, 0);
  if (filas.length) {
    filas[0].set("tipo_cambio_usd", 18.5);
    app.save(filas[0]);
  }
}, (app) => {
  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("tipo_cambio_usd");
  app.save(config);
});
