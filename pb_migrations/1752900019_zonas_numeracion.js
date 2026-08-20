/// <reference path="../pb_data/types.d.ts" />
//
// FASE 4 de multi-zona (plan.md §15): cada tienda con su propia serie.
//
// Hasta hoy el contador de subastas vivía en Config y era uno solo. Con varias
// tiendas eso mezcla: la #37 de una y la #38 de otra parecerían la misma
// secuencia. Cada zona lleva su propio contador y empieza en #001, como
// empezó Cuernavaca.
//
// El contador de Cuernavaca se hereda tal cual: sus subastas ya publicadas
// conservan su número y la siguiente sigue donde iba. Nadie ve un salto.
migrate((app) => {
  const zonas = app.findCollectionByNameOrId("zonas");
  zonas.fields.add(new NumberField({ name: "next_numero", onlyInt: true, min: 1 }));
  app.save(zonas);

  // El número deja de ser único en TODA la app y pasa a serlo dentro de cada
  // tienda: si no, la #001 de la segunda zona choca con la #001 de Cuernavaca
  // y la subasta no se puede publicar. (Encontrado corriendo la suite: el
  // hook devolvía un 400 genérico y el motivo real —"numero: Value must be
  // unique"— solo salía en el log del servidor.)
  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.indexes = auctions.indexes
    .filter((ix) => String(ix).indexOf("idx_auctions_numero") < 0)
    .concat(["CREATE UNIQUE INDEX idx_auctions_zona_numero ON auctions (zona, numero) WHERE numero > 0"]);
  app.save(auctions);

  let siguiente = 1;
  try {
    const cfg = app.findFirstRecordByFilter("config", "id != ''");
    siguiente = cfg.getInt("next_numero") || 1;
  } catch (_) { /* sin config: arranca en 1 */ }

  const todas = app.findRecordsByFilter("zonas", "id != ''", "+orden", 200, 0).filter(Boolean);
  for (let i = 0; i < todas.length; i++) {
    const z = todas[i];
    // La zona de casa continúa la numeración que ya llevaba; las demás
    // empiezan en 1 (su propia historia empieza ahora).
    z.set("next_numero", i === 0 ? siguiente : 1);
    app.save(z);
  }
}, (app) => {
  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.indexes = auctions.indexes
    .filter((ix) => String(ix).indexOf("idx_auctions_zona_numero") < 0)
    .concat(["CREATE UNIQUE INDEX idx_auctions_numero ON auctions (numero) WHERE numero > 0"]);
  app.save(auctions);

  const zonas = app.findCollectionByNameOrId("zonas");
  zonas.fields.removeByName("next_numero");
  app.save(zonas);
});
