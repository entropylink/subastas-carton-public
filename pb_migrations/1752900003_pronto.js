/// <reference path="../pb_data/types.d.ts" />
//
// Backlog "Pronto" del audit (AUDIT.md 🟠):
// - payouts.pagado_via (spei/efectivo) + status "cancelado" (deshacer entrega)
// - otps.ip: límites de OTP por IP y por día
// - config.cancelacion_horas: la ventana de la regla 13 en horas (24) en vez
//   del día calendario (incoherente alrededor de la medianoche)
// - users: índice único de alias (case-insensitive) contra suplantación
migrate((app) => {
  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.fields.add(new SelectField({
    name: "pagado_via", maxSelect: 1, values: ["spei", "efectivo"],
  }));
  const st = payouts.fields.getByName("status");
  st.values = ["pendiente", "pagado", "cancelado"];
  app.save(payouts);

  const otps = app.findCollectionByNameOrId("otps");
  otps.fields.add(new TextField({ name: "ip", max: 60 }));
  app.save(otps);

  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new NumberField({ name: "cancelacion_horas", onlyInt: true, min: 1 }));
  app.save(config);

  const cfg = app.findRecordsByFilter("config", "id != ''", "-updated", 1, 0)[0];
  if (cfg) {
    cfg.set("cancelacion_horas", 24);
    app.save(cfg);
  }

  const users = app.findCollectionByNameOrId("users");
  users.indexes.push("CREATE UNIQUE INDEX idx_users_alias ON users (LOWER(alias)) WHERE alias != ''");
  app.save(users);
}, (app) => {
  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.fields.removeByName("pagado_via");
  const st = payouts.fields.getByName("status");
  st.values = ["pendiente", "pagado"];
  app.save(payouts);

  const otps = app.findCollectionByNameOrId("otps");
  otps.fields.removeByName("ip");
  app.save(otps);

  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("cancelacion_horas");
  app.save(config);

  const users = app.findCollectionByNameOrId("users");
  users.indexes = users.indexes.filter((i) => !i.includes("idx_users_alias"));
  app.save(users);
});
