/// <reference path="../pb_data/types.d.ts" />
//
// Asesor de Subastas (asesor/README.md): módulo PRIVADO del dueño.
// Inventario personal + historial de precios de mercado (Scryfall).
//
// Reglas rol = "root" en TODO, lectura incluida: es el cajón personal de
// Link — ni los moderadores Red Rabbit lo ven, ni por API directa. El día
// que esto se venda como feature por vendedor, se agrega un campo user y
// las reglas cambian a user = @request.auth.id.
migrate((app) => {
  const ROOT = '@request.auth.rol = "root"';

  const cartas = new Collection({
    type: "base",
    name: "asesor_cartas",
    fields: [
      { name: "nombre", type: "text", required: true, max: 200 },
      // El nombre EXACTO con que Scryfall la reconoció (el escrito puede
      // traer erratas; este es el que usa el refresco por lotes)
      { name: "scryfall_nombre", type: "text", max: 200 },
      { name: "cantidad", type: "number", onlyInt: true, min: 1 },
      { name: "condicion", type: "select", maxSelect: 1, values: ["NM", "LP", "MP", "HP", "DMG", "Sealed", "Otro"] },
      { name: "estado", type: "select", maxSelect: 1, values: ["en_coleccion", "listada", "vendida"] },
      { name: "precio_usd", type: "number", min: 0 },
      { name: "precio_prev7", type: "number", min: 0 }, // para el cambio 7d sin N+1
      { name: "precio_at", type: "date" },
      { name: "no_encontrada", type: "bool" },
      { name: "notas", type: "text", max: 500 },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: ["CREATE INDEX idx_asesor_cartas_nombre ON asesor_cartas (nombre)"],
    listRule: ROOT, viewRule: ROOT, createRule: ROOT, updateRule: ROOT, deleteRule: ROOT,
  });
  app.save(cartas);

  const precios = new Collection({
    type: "base",
    name: "asesor_precios",
    fields: [
      { name: "carta", type: "relation", collectionId: cartas.id, maxSelect: 1, required: true },
      { name: "usd", type: "number", min: 0 },
      { name: "created", type: "autodate", onCreate: true },
    ],
    indexes: ["CREATE INDEX idx_asesor_precios_carta ON asesor_precios (carta)"],
    listRule: ROOT, viewRule: ROOT, createRule: null, updateRule: null, deleteRule: ROOT,
  });
  app.save(precios);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("asesor_precios"));
  app.delete(app.findCollectionByNameOrId("asesor_cartas"));
});
