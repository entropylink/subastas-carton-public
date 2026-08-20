/// <reference path="../pb_data/types.d.ts" />
//
// Bloqueantes del audit (AUDIT.md B2 y B5):
// - users.acepto_at / acepto_version: constancia de aceptación de reglas y
//   aviso de privacidad (checkbox prometido en plan §7).
// - config.otp_global_10min: tope global de OTPs configurable desde el panel
//   (fijo en código saturaba la noche del anuncio).
// - config.wa_templates: mapeo JSON plantilla→{name,lang,tipo} de las
//   plantillas aprobadas en Meta para el modo API.
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new DateField({ name: "acepto_at" }));
  users.fields.add(new TextField({ name: "acepto_version", max: 30 }));
  app.save(users);

  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new NumberField({ name: "otp_global_10min", onlyInt: true, min: 1 }));
  config.fields.add(new TextField({ name: "wa_templates", max: 4000 }));
  app.save(config);

  const cfg = app.findRecordsByFilter("config", "id != ''", "-updated", 1, 0)[0];
  if (cfg) {
    cfg.set("otp_global_10min", 30);
    app.save(cfg);
  }
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("acepto_at");
  users.fields.removeByName("acepto_version");
  app.save(users);

  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("otp_global_10min");
  config.fields.removeByName("wa_templates");
  app.save(config);
});
