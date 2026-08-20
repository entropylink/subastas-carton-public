/// <reference path="../pb_data/types.d.ts" />
//
// Asesor: la EDICIÓN importa. Un Sol Ring de Commander 2021 y uno de
// Double Masters son la misma carta y precios distintos, y lo que se
// subasta es un cartón concreto, no un nombre.
//
// Con scryfall_id lleno la carta queda FIJADA a esa impresión: el refresco
// diario pide {id} en vez de {name} y sigue el precio de ESE cartón. Vacío
// = "cualquier edición" (Scryfall elige la representativa), que es como
// quedaron las importadas antes de esto — siguen funcionando igual.
migrate((app) => {
  const c = app.findCollectionByNameOrId("asesor_cartas");
  c.fields.add(new TextField({ name: "scryfall_id", max: 40 }));
  c.fields.add(new TextField({ name: "set_code", max: 10 }));
  c.fields.add(new TextField({ name: "set_nombre", max: 120 }));
  c.fields.add(new TextField({ name: "numero", max: 20 }));   // nº de coleccionista
  c.fields.add(new TextField({ name: "rareza", max: 20 }));
  c.fields.add(new TextField({ name: "imagen", max: 400 }));  // la foto de ESA impresión
  c.fields.add(new BoolField({ name: "foil" }));              // sigue el precio foil
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("asesor_cartas");
  for (const n of ["scryfall_id", "set_code", "set_nombre", "numero", "rareza", "imagen", "foil"]) {
    c.fields.removeByName(n);
  }
  app.save(c);
});
