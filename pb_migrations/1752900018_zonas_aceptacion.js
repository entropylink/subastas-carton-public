/// <reference path="../pb_data/types.d.ts" />
//
// FASE 3 de multi-zona (plan.md §15): el reglamento de cada tienda, aceptado
// la primera vez que entras a subastar o a pujar ahí.
//
// Cada zona tiene sus reglas (comisión, plazos, dónde se entrega), así que
// aceptar las de Cuernavaca no dice nada sobre las de otra tienda. La
// constancia se guarda por separado —zona, versión y fecha— porque de eso se
// trata: si mañana alguien reclama, hay que poder decir qué aceptó, cuándo y
// en qué versión.
//
// La aceptación general de la app (users.acepto_at / acepto_version) sigue
// igual y no se toca: esto se suma, no la reemplaza.
migrate((app) => {
  const zonas = app.findCollectionByNameOrId("zonas");
  const users = app.findCollectionByNameOrId("users");

  const acept = new Collection({
    type: "base",
    name: "aceptaciones",
    fields: [
      { name: "user", type: "relation", collectionId: users.id, maxSelect: 1, required: true, cascadeDelete: true },
      { name: "zona", type: "relation", collectionId: zonas.id, maxSelect: 1, required: true, cascadeDelete: true },
      { name: "version", type: "text", max: 30 },
      { name: "ip", type: "text", max: 60 },
      { name: "created", type: "autodate", onCreate: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_acept_user_zona_ver ON aceptaciones (user, zona, version)",
      "CREATE INDEX idx_acept_user ON aceptaciones (user)",
    ],
    // Cada quien ve sus propias constancias; la moderación, las de sus zonas.
    listRule: '@request.auth.id != "" && (user = @request.auth.id || @request.auth.rol = "root" || @request.auth.zonas_moderadas.id ?= zona)',
    viewRule: '@request.auth.id != "" && (user = @request.auth.id || @request.auth.rol = "root" || @request.auth.zonas_moderadas.id ?= zona)',
    createRule: null,  // solo el servidor: la constancia la escribe la ruta
    updateRule: null,  // una constancia no se edita
    deleteRule: null,
  });
  app.save(acept);

  // La versión del reglamento de cada zona arranca en la general vigente
  for (const z of app.findRecordsByFilter("zonas", "id != ''", "", 200, 0).filter(Boolean)) {
    if (!z.getString("reglas_version")) {
      z.set("reglas_version", "v2-jul2026");
      app.save(z);
    }
  }

  // Y AQUÍ lo que evita un desastre en producción: quien ya aceptó el
  // reglamento de la app lo aceptó cuando ese reglamento ERA el de Cuernavaca
  // / Red Rabbit. Se les siembra su constancia en la zona de casa para que
  // nadie se tope con un "acepta las reglas" a media puja por un cambio
  // interno nuestro. A las zonas nuevas sí tendrán que entrar leyendo.
  const zCasa = app.findRecordsByFilter("zonas", "activa = true", "+orden", 1, 0).filter(Boolean)[0];
  if (zCasa) {
    const col = app.findCollectionByNameOrId("aceptaciones");
    const ver = zCasa.getString("reglas_version") || "v2-jul2026";
    for (const u of app.findRecordsByFilter("users", "acepto_at != ''", "", 5000, 0).filter(Boolean)) {
      const r = new Record(col);
      r.set("user", u.id);
      r.set("zona", zCasa.id);
      r.set("version", ver);
      try { app.save(r); } catch (_) { /* ya la tenía */ }
    }
  }
}, (app) => {
  app.delete(app.findCollectionByNameOrId("aceptaciones"));
});
