/// <reference path="../pb_data/types.d.ts" />
//
// FASE 1 de multi-zona (plan.md §15): los cimientos, invisibles.
//
// Hasta hoy la app supone una sola tienda: "Red Rabbit" está escrito duro en
// los mensajes que la gente recibe y el horario vive en una config única. Esta
// migración mete el concepto de ZONA sin cambiar nada de lo que se ve:
//
//   · crea la colección `zonas`;
//   · crea la zona "Cuernavaca — Red Rabbit" copiando lo que hoy dice Config;
//   · agrega `zona` a subastas, órdenes y payouts;
//   · le asigna esa zona a TODO lo que ya existe.
//
// Después de correr esto la app se comporta exactamente igual, porque la única
// zona que hay dice lo mismo que decía la config. Lo que cambia es que ya se
// puede agregar la segunda.
//
// Las zonas son de LECTURA PÚBLICA a propósito: dónde se entrega y en qué
// horario es información que cualquiera necesita antes de pujar. Escribirlas
// es solo del root.
migrate((app) => {
  const ROOT = '@request.auth.rol = "root"';

  const zonas = new Collection({
    type: "base",
    name: "zonas",
    fields: [
      // "Cuernavaca" — cómo se llama la pestaña
      { name: "nombre", type: "text", required: true, max: 60 },
      // "Red Rabbit" — el negocio donde se entrega y se paga en efectivo
      { name: "tienda", type: "text", required: true, max: 80 },
      { name: "direccion", type: "text", max: 200 },
      { name: "horario", type: "text", max: 300 },
      { name: "activa", type: "bool" },
      { name: "orden", type: "number", onlyInt: true }, // en qué orden salen las pestañas

      // Dinero y plazos propios de la tienda. Se llenan desde ahora para que
      // queden a la vista, pero hasta la fase 4 quien manda sigue siendo
      // Config: dos fuentes de verdad para el dinero es justo lo que no se
      // debe hacer a medias.
      { name: "clabe_pago", type: "text", max: 18 },
      { name: "cuenta_pago", type: "text", max: 20 },
      { name: "banco_pago", type: "text", max: 60 },
      { name: "titular_pago", type: "text", max: 100 },
      { name: "com_moderador_pct", type: "number", min: 0, max: 100 },
      { name: "com_tienda_pct", type: "number", min: 0, max: 100 },
      { name: "dias_carton", type: "number", onlyInt: true, min: 1 },   // que el vendedor lo lleve
      { name: "dias_pago", type: "number", onlyInt: true, min: 1 },     // que el comprador pague
      { name: "dias_resguardo", type: "number", onlyInt: true, min: 1 },

      // Lo que esta tienda agrega al reglamento general (fase 3)
      { name: "reglas_extra", type: "editor" },
      { name: "reglas_version", type: "text", max: 30 },

      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: ["CREATE UNIQUE INDEX idx_zonas_nombre ON zonas (nombre)"],
    listRule: "", viewRule: "",              // públicas: dónde se entrega no es secreto
    createRule: ROOT, updateRule: ROOT, deleteRule: ROOT,
  });
  app.save(zonas);

  // La zona de casa, con lo que hoy vive en Config
  const cfg = app.findFirstRecordByFilter("config", "id != ''");
  const z = new Record(zonas);
  z.set("nombre", "Cuernavaca");
  z.set("tienda", "Red Rabbit");
  z.set("horario", (cfg && cfg.getString("horario_red_rabbit")) || "");
  z.set("activa", true);
  z.set("orden", 1);
  if (cfg) {
    z.set("clabe_pago", cfg.getString("clabe_pago"));
    z.set("cuenta_pago", cfg.getString("cuenta_pago"));
    z.set("banco_pago", cfg.getString("banco_pago"));
    z.set("titular_pago", cfg.getString("titular_pago"));
  }
  z.set("com_moderador_pct", 5);
  z.set("com_tienda_pct", 3);
  z.set("dias_carton", 7);
  z.set("dias_pago", 7);
  z.set("dias_resguardo", 30);
  app.save(z);

  // El campo en las tres colecciones que llevan una operación concreta. No es
  // `required`: si algún día llega un registro sin zona, el código cae a la
  // zona por defecto en vez de tronar en la cara de alguien que está pujando.
  for (const nombre of ["auctions", "orders", "payouts"]) {
    const c = app.findCollectionByNameOrId(nombre);
    c.fields.add(new RelationField({
      name: "zona", collectionId: zonas.id, maxSelect: 1, cascadeDelete: false,
    }));
    app.save(c);
    // Todo lo que ya existe es de Cuernavaca
    app.db().newQuery(`UPDATE ${nombre} SET zona = {:z} WHERE zona = '' OR zona IS NULL`)
      .bind({ z: z.id }).execute();
  }
}, (app) => {
  for (const nombre of ["auctions", "orders", "payouts"]) {
    const c = app.findCollectionByNameOrId(nombre);
    c.fields.removeByName("zona");
    app.save(c);
  }
  app.delete(app.findCollectionByNameOrId("zonas"));
});
