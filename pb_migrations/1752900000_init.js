/// <reference path="../pb_data/types.d.ts" />
//
// Migración inicial — Subastas Locales de Cartón
// Crea todas las colecciones del plan (§4.2) con sus reglas de acceso e índices,
// y siembra el registro único de configuración.
//
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");

  // ---- users (colección auth existente): campos del dominio ----
  users.fields.add(new TextField({
    name: "phone",
    max: 10,
    pattern: "^[0-9]{10}$",
  }));
  users.fields.add(new TextField({ name: "alias", max: 30 }));
  users.fields.add(new SelectField({
    name: "rol",
    maxSelect: 1,
    values: ["miembro", "moderador"],
  }));
  users.fields.add(new TextField({
    name: "clabe",
    max: 18,
    pattern: "^[0-9]{18}$",
  }));
  users.fields.add(new NumberField({ name: "strikes", onlyInt: true, min: 0 }));
  users.fields.add(new NumberField({ name: "strikes_vendedor", onlyInt: true, min: 0 }));
  users.fields.add(new DateField({ name: "suspendido_hasta" }));
  users.fields.add(new SelectField({
    name: "estado",
    maxSelect: 1,
    values: ["activo", "suspendido", "ban"],
  }));

  users.indexes.push("CREATE UNIQUE INDEX idx_users_phone ON users (phone) WHERE phone != ''");

  // Cada quien ve/edita solo su registro; moderación ve todos.
  // Los campos administrativos no se pueden tocar desde el cliente.
  users.listRule = 'id = @request.auth.id || @request.auth.rol = "moderador"';
  users.viewRule = 'id = @request.auth.id || @request.auth.rol = "moderador"';
  users.createRule = null;
  users.updateRule = 'id = @request.auth.id' +
    ' && @request.body.rol:isset = false' +
    ' && @request.body.phone:isset = false' +
    ' && @request.body.strikes:isset = false' +
    ' && @request.body.strikes_vendedor:isset = false' +
    ' && @request.body.suspendido_hasta:isset = false' +
    ' && @request.body.estado:isset = false';
  users.deleteRule = null;

  app.save(users);

  const usersId = users.id;

  // ---- auctions ----
  const auctions = new Collection({
    type: "base",
    name: "auctions",
    fields: [
      { name: "vendedor", type: "relation", collectionId: usersId, maxSelect: 1, required: true },
      { name: "titulo", type: "text", required: true, min: 3, max: 120 },
      { name: "fotos", type: "file", maxSelect: 8, maxSize: 8000000,
        mimeTypes: ["image/jpeg", "image/png", "image/webp"],
        thumbs: ["300x300", "1000x0"] },
      { name: "estado_carta", type: "select", maxSelect: 1, required: true,
        values: ["NM", "LP", "MP", "HP", "DMG", "Played", "Sealed", "Otro"] },
      { name: "notas", type: "text", max: 500 },
      { name: "ends_at", type: "date", required: true },
      { name: "monto_inicio", type: "number", required: true, onlyInt: true, min: 1 },
      { name: "incremento", type: "number", required: true, onlyInt: true, min: 1 },
      { name: "valor_referencia", type: "number", onlyInt: true, min: 0 },
      { name: "extension_acumulada", type: "number", onlyInt: true, min: 0 }, // segundos
      { name: "status", type: "select", maxSelect: 1, required: true,
        values: ["enviada", "activa", "cerrada", "rechazada", "cancelada"] },
      { name: "numero", type: "number", onlyInt: true, min: 0 },
      { name: "texto_formato", type: "text", max: 2000 },
      { name: "moderacion_nota", type: "text", max: 500 },
      { name: "requiere_deposito", type: "bool" },
      { name: "carton_depositado", type: "bool" },
      { name: "precio_actual", type: "number", onlyInt: true, min: 0 },
      { name: "lider", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "num_pujas", type: "number", onlyInt: true, min: 0 },
      { name: "ganador", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "closed_at", type: "date" },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: [
      "CREATE INDEX idx_auctions_status_ends ON auctions (status, ends_at)",
      "CREATE UNIQUE INDEX idx_auctions_numero ON auctions (numero) WHERE numero > 0",
    ],
    // Público: solo publicadas/cerradas. El vendedor ve las suyas; moderación todo.
    listRule: 'status = "activa" || status = "cerrada" || vendedor = @request.auth.id || @request.auth.rol = "moderador"',
    viewRule: 'status = "activa" || status = "cerrada" || vendedor = @request.auth.id || @request.auth.rol = "moderador"',
    createRule: '@request.auth.id != ""', // el hook fuerza vendedor/status y valida suspensión/pausa
    updateRule: 'vendedor = @request.auth.id && (status = "enviada" || status = "rechazada")', // el hook re-fuerza campos
    deleteRule: 'vendedor = @request.auth.id && (status = "enviada" || status = "rechazada")',
  });
  app.save(auctions);

  // Self-relation: re-listados
  const auctions2 = app.findCollectionByNameOrId("auctions");
  auctions2.fields.add(new RelationField({
    name: "relist_of",
    collectionId: auctions2.id,
    maxSelect: 1,
  }));
  app.save(auctions2);

  // ---- bids (insert-only, historial público con alias) ----
  const bids = new Collection({
    type: "base",
    name: "bids",
    fields: [
      { name: "auction", type: "relation", collectionId: auctions2.id, maxSelect: 1, required: true },
      { name: "user", type: "relation", collectionId: usersId, maxSelect: 1, required: true },
      { name: "alias", type: "text", max: 30 },
      { name: "monto", type: "number", required: true, onlyInt: true, min: 1 },
      { name: "created", type: "autodate", onCreate: true },
    ],
    indexes: [
      "CREATE INDEX idx_bids_auction_monto ON bids (auction, monto)",
    ],
    listRule: "",
    viewRule: "",
    createRule: null, // solo vía ruta transaccional
    updateRule: null,
    deleteRule: null,
  });
  app.save(bids);

  // ---- orders (máquina de estados §4.2) ----
  const orders = new Collection({
    type: "base",
    name: "orders",
    fields: [
      { name: "auction", type: "relation", collectionId: auctions2.id, maxSelect: 1, required: true },
      { name: "comprador", type: "relation", collectionId: usersId, maxSelect: 1, required: true },
      { name: "vendedor", type: "relation", collectionId: usersId, maxSelect: 1, required: true },
      { name: "monto_final", type: "number", required: true, onlyInt: true, min: 1 },
      { name: "comision", type: "number", min: 0 },
      { name: "payout_vendedor", type: "number", min: 0 },
      { name: "tipo", type: "select", maxSelect: 1, required: true,
        values: ["normal", "segunda_oportunidad"] },
      { name: "metodo", type: "select", maxSelect: 1, values: ["spei", "efectivo"] },
      { name: "status", type: "select", maxSelect: 1, required: true,
        values: ["esperando_carton", "pendiente_pago", "pagada", "entregada",
                 "entregada_por_resguardo", "en_disputa", "reembolso_pendiente",
                 "reembolsada", "impago", "impago_garantia", "oferta_2do_lugar",
                 "cerrada_sin_venta", "cancelada", "cancelada_por_vendedor"] },
      { name: "carton_deadline", type: "date" },
      { name: "carton_recibido_at", type: "date" },
      { name: "pay_deadline", type: "date" },
      { name: "prorroga", type: "bool" },
      { name: "prorroga_solicitada", type: "bool" },
      { name: "pagada_at", type: "date" },
      { name: "recoleccion_deadline", type: "date" },
      { name: "codigo_recoleccion", type: "text", max: 6 },
      { name: "oferta_token", type: "text", max: 60 },
      { name: "oferta_expira", type: "date" },
      { name: "oferta_monto", type: "number", onlyInt: true, min: 0 },
      { name: "oferta_user", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "entregada_at", type: "date" },
      { name: "motivo", type: "text", max: 500 },
      { name: "notas", type: "text", max: 1000 },
      { name: "recordatorios", type: "json", maxSize: 5000 },
      { name: "closed_dia_mx", type: "text", max: 10 }, // YYYY-MM-DD del cierre en America/Mexico_City (regla 13)
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: [
      "CREATE INDEX idx_orders_status ON orders (status)",
      "CREATE UNIQUE INDEX idx_orders_codigo ON orders (codigo_recoleccion) WHERE codigo_recoleccion != ''",
      "CREATE INDEX idx_orders_comprador ON orders (comprador)",
      "CREATE INDEX idx_orders_vendedor ON orders (vendedor)",
    ],
    listRule: 'comprador = @request.auth.id || vendedor = @request.auth.id || @request.auth.rol = "moderador"',
    viewRule: 'comprador = @request.auth.id || vendedor = @request.auth.id || @request.auth.rol = "moderador"',
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });
  app.save(orders);

  const orders2 = app.findCollectionByNameOrId("orders");
  orders2.fields.add(new RelationField({
    name: "parent_order",
    collectionId: orders2.id,
    maxSelect: 1,
  }));
  app.save(orders2);

  // ---- payouts (el libro del dinero) ----
  const payouts = new Collection({
    type: "base",
    name: "payouts",
    fields: [
      { name: "order", type: "relation", collectionId: orders2.id, maxSelect: 1, required: true },
      { name: "beneficiario", type: "relation", collectionId: usersId, maxSelect: 1, required: true },
      { name: "monto", type: "number", required: true, min: 0 },
      { name: "tipo", type: "select", maxSelect: 1, required: true,
        values: ["venta", "garantia", "reembolso"] },
      { name: "status", type: "select", maxSelect: 1, required: true,
        values: ["pendiente", "pagado"] },
      { name: "com_moderador", type: "number", min: 0 }, // corte interno 5%
      { name: "com_tienda", type: "number", min: 0 },    // corte interno 3%
      { name: "pagador", type: "select", maxSelect: 1, values: ["tienda", "moderador", "miembro"] },
      { name: "pagador_detalle", type: "text", max: 120 },
      { name: "evidencia", type: "text", max: 300 },
      { name: "pagado_at", type: "date" },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: ["CREATE INDEX idx_payouts_status ON payouts (status)"],
    listRule: 'beneficiario = @request.auth.id || @request.auth.rol = "moderador"',
    viewRule: 'beneficiario = @request.auth.id || @request.auth.rol = "moderador"',
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });
  app.save(payouts);

  // ---- tasks (cola outbox: todo efecto externo vive aquí) ----
  const tasks = new Collection({
    type: "base",
    name: "tasks",
    fields: [
      { name: "tipo", type: "select", maxSelect: 1, required: true, values: ["enviar_whatsapp"] },
      { name: "to_phone", type: "text", max: 15 },
      { name: "plantilla", type: "text", max: 60 },
      { name: "texto", type: "text", max: 3000 },
      { name: "payload", type: "json", maxSize: 20000 },
      { name: "status", type: "select", maxSelect: 1, required: true,
        values: ["pendiente", "enviado", "error", "cancelado"] },
      { name: "intentos", type: "number", onlyInt: true, min: 0 },
      { name: "next_retry", type: "date" },
      { name: "last_error", type: "text", max: 500 },
      { name: "order", type: "relation", collectionId: orders2.id, maxSelect: 1 },
      { name: "user", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    indexes: ["CREATE INDEX idx_tasks_status_retry ON tasks (status, next_retry)"],
    listRule: '@request.auth.rol = "moderador"',
    viewRule: '@request.auth.rol = "moderador"',
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });
  app.save(tasks);

  // ---- events (caja negra append-only) ----
  const events = new Collection({
    type: "base",
    name: "events",
    fields: [
      { name: "tipo", type: "text", required: true, max: 60 },
      { name: "auction", type: "relation", collectionId: auctions2.id, maxSelect: 1 },
      { name: "order", type: "relation", collectionId: orders2.id, maxSelect: 1 },
      { name: "user", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "actor", type: "relation", collectionId: usersId, maxSelect: 1 },
      { name: "data", type: "json", maxSize: 20000 },
      { name: "created", type: "autodate", onCreate: true },
    ],
    indexes: [
      "CREATE INDEX idx_events_auction ON events (auction)",
      "CREATE INDEX idx_events_order ON events (`order`)",
    ],
    listRule: '@request.auth.rol = "moderador"',
    viewRule: '@request.auth.rol = "moderador"',
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });
  app.save(events);

  // ---- otps (solo servidor) ----
  const otps = new Collection({
    type: "base",
    name: "otps",
    fields: [
      { name: "phone", type: "text", required: true, max: 10 },
      { name: "code_hash", type: "text", required: true, max: 100 },
      { name: "expires", type: "date", required: true },
      { name: "intentos", type: "number", onlyInt: true, min: 0 },
      { name: "created", type: "autodate", onCreate: true },
    ],
    indexes: ["CREATE INDEX idx_otps_phone ON otps (phone)"],
    listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
  });
  app.save(otps);

  // ---- soporte (bandeja de mensajes entrantes del WhatsApp oficial) ----
  const soporte = new Collection({
    type: "base",
    name: "soporte",
    fields: [
      { name: "de_phone", type: "text", max: 15 },
      { name: "nombre", type: "text", max: 100 },
      { name: "texto", type: "text", max: 4000 },
      { name: "payload", type: "json", maxSize: 20000 },
      { name: "atendido", type: "bool" },
      { name: "created", type: "autodate", onCreate: true },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    listRule: '@request.auth.rol = "moderador"',
    viewRule: '@request.auth.rol = "moderador"',
    createRule: null,
    updateRule: '@request.auth.rol = "moderador" && @request.body.de_phone:isset = false && @request.body.texto:isset = false && @request.body.payload:isset = false',
    deleteRule: null,
  });
  app.save(soporte);

  // ---- config (registro único; solo moderación, vía rutas) ----
  const config = new Collection({
    type: "base",
    name: "config",
    fields: [
      { name: "nombre_app", type: "text", max: 60 },
      { name: "pausada", type: "bool" },
      { name: "pausada_desde", type: "date" },
      { name: "reapertura", type: "date" },
      { name: "aviso_pausa", type: "text", max: 500 },
      { name: "dev_mode", type: "bool" },
      { name: "whatsapp_mode", type: "select", maxSelect: 1, values: ["manual", "api"] },
      { name: "wa_token", type: "text", max: 500 },
      { name: "wa_phone_id", type: "text", max: 60 },
      { name: "wa_verify_token", type: "text", max: 100 },
      { name: "soporte_phone", type: "text", max: 15 },
      { name: "canal_url", type: "text", max: 300 },
      { name: "clabe_pago", type: "text", max: 18 },
      { name: "banco_pago", type: "text", max: 60 },
      { name: "titular_pago", type: "text", max: 100 },
      { name: "horario_red_rabbit", type: "text", max: 300 },
      { name: "base_url", type: "text", max: 200 },
      { name: "pais_lada", type: "text", max: 4 },
      { name: "antisnipe_ventana", type: "number", onlyInt: true, min: 0 },   // seg
      { name: "antisnipe_extension", type: "number", onlyInt: true, min: 0 }, // seg
      { name: "antisnipe_tope", type: "number", onlyInt: true, min: 0 },      // seg
      { name: "plazo_carton_dias", type: "number", onlyInt: true, min: 1 },
      { name: "plazo_pago_dias", type: "number", onlyInt: true, min: 1 },
      { name: "prorroga_dias", type: "number", onlyInt: true, min: 1 },
      { name: "prorroga_max_dias", type: "number", onlyInt: true, min: 1 },
      { name: "recoleccion_dias", type: "number", onlyInt: true, min: 1 },
      { name: "oferta_2do_horas", type: "number", onlyInt: true, min: 1 },
      { name: "comision_pct", type: "number", min: 0 },
      { name: "garantia_pct", type: "number", min: 0 },
      { name: "corte_moderador_pct", type: "number", min: 0 },
      { name: "corte_tienda_pct", type: "number", min: 0 },
      { name: "suspension_dias", type: "number", onlyInt: true, min: 1 },
      { name: "strikes_ban", type: "number", onlyInt: true, min: 1 },
      { name: "next_numero", type: "number", onlyInt: true, min: 1 },
      { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
    ],
    listRule: '@request.auth.rol = "moderador"',
    viewRule: '@request.auth.rol = "moderador"',
    createRule: null,
    updateRule: null, // solo vía ruta /api/x/mod/config (protege next_numero y pausa)
    deleteRule: null,
  });
  app.save(config);

  // Registro único de configuración con los valores del plan
  const cfg = new Record(app.findCollectionByNameOrId("config"));
  cfg.set("nombre_app", "Subastas Locales de Cartón");
  cfg.set("pausada", false);
  cfg.set("dev_mode", true); // apagar en producción (ruta /api/x/mod/config)
  cfg.set("whatsapp_mode", "manual");
  cfg.set("pais_lada", "52");
  cfg.set("antisnipe_ventana", 180);
  cfg.set("antisnipe_extension", 180);
  cfg.set("antisnipe_tope", 1800);
  cfg.set("plazo_carton_dias", 7);
  cfg.set("plazo_pago_dias", 7);
  cfg.set("prorroga_dias", 7);
  cfg.set("prorroga_max_dias", 14);
  cfg.set("recoleccion_dias", 30);
  cfg.set("oferta_2do_horas", 24);
  cfg.set("comision_pct", 8);
  cfg.set("garantia_pct", 65);
  cfg.set("corte_moderador_pct", 5);
  cfg.set("corte_tienda_pct", 3);
  cfg.set("suspension_dias", 30);
  cfg.set("strikes_ban", 3);
  cfg.set("next_numero", 1);
  cfg.set("horario_red_rabbit", "Lun–Sáb 11:00–19:00 (confirmar en el local)");
  app.save(cfg);
}, (app) => {
  // down: eliminar colecciones creadas y campos agregados a users
  const names = ["config", "soporte", "otps", "events", "tasks", "payouts", "orders", "bids", "auctions"];
  for (const n of names) {
    try {
      const c = app.findCollectionByNameOrId(n);
      app.delete(c);
    } catch (_) { /* ya no existe */ }
  }
  try {
    const users = app.findCollectionByNameOrId("users");
    for (const f of ["phone", "alias", "rol", "clabe", "strikes", "strikes_vendedor", "suspendido_hasta", "estado"]) {
      users.fields.removeByName(f);
    }
    users.indexes = users.indexes.filter((i) => !i.includes("idx_users_phone"));
    users.listRule = "id = @request.auth.id";
    users.viewRule = "id = @request.auth.id";
    users.updateRule = "id = @request.auth.id";
    app.save(users);
  } catch (_) { /* noop */ }
});
