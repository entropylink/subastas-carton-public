/// <reference path="../pb_data/types.d.ts" />
//
// Asesor: cuánto se JUEGA una carta, que no es lo mismo que cuánto vale.
//
// edhrec_rank es el puesto de la carta por inclusiones en mazos de Commander
// (1 = Sol Ring, la más jugada de todas; ~32,500 cartas rankeadas). Es el
// mejor indicador público de si alguien del grupo la va a querer.
//
// Ojo con leerlo como valor: Cultivate es la #20 más jugada del mundo y
// cuesta $0.33 USD. Por eso el tier del asesor cruza demanda CON precio —
// una carta que todos juegan pero que vale seis pesos no se subasta sola,
// se va en lote.
//
// legal_standard sirve para el reloj de la rotación: lo que hoy es legal en
// Standard deja de serlo el 1/ene/2027 y tiende a perder valor antes.
migrate((app) => {
  const c = app.findCollectionByNameOrId("asesor_cartas");
  c.fields.add(new NumberField({ name: "edhrec_rank" })); // 0/vacío = sin ranking
  c.fields.add(new BoolField({ name: "legal_standard" }));
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("asesor_cartas");
  for (const n of ["edhrec_rank", "legal_standard"]) c.fields.removeByName(n);
  app.save(c);
});
