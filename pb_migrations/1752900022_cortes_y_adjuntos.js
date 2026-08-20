/// <reference path="../pb_data/types.d.ts" />
//
// Cuatro cosas que pidió el dueño el 8/ago/2026, todas de la misma tanda:
//
//   1. `soporte.adjuntos` — hoy, cuando alguien manda un comprobante de pago
//      por WhatsApp, la bandeja dice "[image no textual]" y ya. El archivo se
//      queda en los servidores de Meta (30 días y se borra) y aquí no hay
//      forma de verlo. Se guarda de verdad, en la app.
//
//      Va PROTEGIDO (protected: true): un comprobante de pago trae nombre,
//      banco y cuenta de una persona. Sin eso, el archivo queda servido por
//      URL a quien la tenga, saltándose que la bandeja sea root-only.
//
//   2. `tasks.wa_msg_id` / `tasks.entrega` — la app daba por "enviado" todo lo
//      que Meta aceptaba, y aceptar no es entregar: Meta estrangula la entrega
//      por persona según qué tanto interactúa contigo, y avisa DESPUÉS por el
//      mismo webhook. Ese aviso se estaba tirando a la basura, así que un
//      "te superaron" que nunca llegó se veía idéntico a uno entregado. Con el
//      wamid guardado se puede cruzar el acuse con su mensaje.
//
//   3. `contacto_phone` — el número de la Cloud API no tiene app de WhatsApp:
//      nadie puede mandarle un comprobante ni una duda. El número humano al
//      que sí se le escribe es otro, y hasta hoy no existía en ningún lado.
//      Con override por tienda, como la CLABE.
//
//   4. `cortes_mov` — el libro de los cortes. La app calcula sola el 5/3 de
//      cada venta, pero fuera de la app pasan cosas: se le liquida a la tienda,
//      el dueño saca lo suyo, se vende algo en mostrador. Sin dónde anotarlo,
//      el número que enseña el panel es el de las ventas de la app, no el
//      saldo real. Aquí van los movimientos a mano, con signo: lo que se
//      genera suma, lo que se liquida resta.
migrate((app) => {
  const ROOT = '@request.auth.rol = "root"';

  // ---- 1) adjuntos que llegan por WhatsApp ----
  const soporte = app.findCollectionByNameOrId("soporte");
  soporte.fields.add(new FileField({
    name: "adjuntos",
    maxSelect: 5,
    maxSize: 8000000,
    // Lo que de verdad manda la gente por WhatsApp: fotos del comprobante,
    // capturas y, de vez en cuando, el PDF del banco.
    mimeTypes: ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"],
    thumbs: ["300x300", "1000x0"],
    protected: true,
  }));
  // La descarga NO ocurre en el webhook: Meta reintenta si tardamos, y bajar
  // un archivo de Graph son dos peticiones más. El webhook solo deja la marca
  // y un cron se lo lleva.
  soporte.fields.add(new SelectField({
    name: "media_status",
    maxSelect: 1,
    values: ["pendiente", "listo", "error"],
  }));
  soporte.fields.add(new TextField({ name: "media_error", max: 300 }));
  soporte.fields.add(new NumberField({ name: "media_intentos", onlyInt: true, min: 0 }));
  app.save(soporte);

  // ---- 2) acuse de entrega de Meta ----
  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.fields.add(new TextField({ name: "wa_msg_id", max: 120 }));
  tasks.fields.add(new SelectField({
    name: "entrega",
    maxSelect: 1,
    // Los mismos nombres que usa Meta, traducidos. Vacío = todavía sin acuse.
    values: ["aceptado", "entregado", "leido", "fallido"],
  }));
  tasks.indexes.push("CREATE INDEX idx_tasks_wamid ON tasks (wa_msg_id) WHERE wa_msg_id != ''");
  app.save(tasks);

  // ---- 3) teléfono humano de contacto ----
  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new TextField({ name: "contacto_phone", max: 15 }));
  // El corte del día al WhatsApp del dueño. Nace encendido: es lo que pidió,
  // y un interruptor que hay que ir a buscar para estrenar la función no sirve
  // de nada. Se apaga desde Config.
  config.fields.add(new BoolField({ name: "resumen_diario" }));
  app.save(config);

  const cfgRec = app.findFirstRecordByFilter("config", "id != ''");
  if (cfgRec) {
    cfgRec.set("resumen_diario", true);
    app.save(cfgRec);
  }

  const zonas = app.findCollectionByNameOrId("zonas");
  zonas.fields.add(new TextField({ name: "contacto_phone", max: 15 }));
  app.save(zonas);

  // ---- 4) libro de cortes ----
  //
  // Un solo renglón por movimiento, con las dos partes firmadas. Se eligió una
  // tabla con signo en vez de dos (una de cargos y otra de abonos) porque el
  // saldo es entonces una suma y no una resta entre tablas que se pueden
  // desincronizar: lo generado va en positivo, lo liquidado en negativo, y el
  // saldo de cada quien es literalmente la suma de su columna.
  const cortes = new Collection({
    type: "base",
    name: "cortes_mov",
    fields: [
      { name: "zona", type: "relation", collectionId: zonas.id, maxSelect: 1 },
      {
        name: "tipo", type: "select", maxSelect: 1, required: true,
        values: [
          "venta_externa",       // se vendió fuera de la app: genera corte
          "liquidacion_tienda",  // ya le pagué a la tienda lo suyo
          "liquidacion_dueno",   // ya saqué lo mío
          "ajuste",              // corrección a mano, con su motivo
        ],
      },
      { name: "fecha", type: "date", required: true },
      { name: "concepto", type: "text", required: true, max: 160 },
      { name: "metodo", type: "select", maxSelect: 1, values: ["spei", "efectivo"] },
      { name: "base", type: "number", min: 0 },   // el remate de la venta externa
      // Firmados a propósito: + lo que se genera, − lo que se liquida.
      { name: "com_tienda", type: "number" },
      { name: "com_moderador", type: "number" },
      { name: "nota", type: "text", max: 300 },
      { name: "actor", type: "relation", collectionId: app.findCollectionByNameOrId("users").id, maxSelect: 1 },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: ["CREATE INDEX idx_cortes_zona_fecha ON cortes_mov (zona, fecha)"],
    // El corte es del dueño: cuánto lleva ganado la tienda y cuánto él no es
    // asunto del Red Rabbit, que opera pero no reparte. Escribir, solo por las
    // rutas (validan el signo y que los porcentajes cuadren).
    listRule: ROOT,
    viewRule: ROOT,
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });
  app.save(cortes);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("cortes_mov"));

  const zonas = app.findCollectionByNameOrId("zonas");
  zonas.fields.removeByName("contacto_phone");
  app.save(zonas);

  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("contacto_phone");
  config.fields.removeByName("resumen_diario");
  app.save(config);

  const tasks = app.findCollectionByNameOrId("tasks");
  tasks.fields.removeByName("wa_msg_id");
  tasks.fields.removeByName("entrega");
  app.save(tasks);

  const soporte = app.findCollectionByNameOrId("soporte");
  for (const f of ["adjuntos", "media_status", "media_error", "media_intentos"]) {
    soporte.fields.removeByName(f);
  }
  app.save(soporte);
});
