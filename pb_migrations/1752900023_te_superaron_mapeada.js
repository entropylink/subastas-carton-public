/// <reference path="../pb_data/types.d.ts" />
//
// El misterio de "los 'te superaron' no llegan siempre", resuelto con los
// acuses de entrega (9/ago/2026): TODOS los caídos fallaban con 131047
// ("Re-engagement message") — el error de TEXTO LIBRE fuera de la ventana de
// 24 h. Y en efecto: la plantilla `te_superaron` está APPROVED en Meta desde
// el principio (verificado contra Graph), pero su llave NUNCA estuvo en el
// JSON de config.wa_templates — se pegó una versión vieja del mapeo. Sin
// mapeo, el worker manda texto libre: a quien tenía la ventana abierta le
// llegaba, al resto no. De ahí el "a veces sí, a veces no" y su correlación
// con la sesión (iniciar sesión ES escribirle al negocio).
//
// Se arregla por migración y no con un paste en el panel para que quede en
// código: versionado, reversible y aplicado en el deploy, sin depender de que
// alguien copie bien un JSON — que es exactamente como se rompió.
migrate((app) => {
  const cfg = app.findFirstRecordByFilter("config", "id != ''");
  if (!cfg) return;

  let mapa = {};
  try { mapa = JSON.parse(cfg.getString("wa_templates") || "{}"); } catch (_) { mapa = {}; }

  // Solo en instalaciones que YA usan plantillas: en una base fresca el mapeo
  // está vacío a propósito (modo manual) y agregar una sola llave haría que
  // ese único aviso saliera como plantilla mientras el resto va como texto.
  if (Object.keys(mapa).length && !mapa.te_superaron) {
    mapa.te_superaron = { name: "te_superaron", lang: "es_MX" };
    cfg.set("wa_templates", JSON.stringify(mapa));
    app.save(cfg);
  }

  // Y la basura que dejó el otro bug de anoche: el resumen encolado al propio
  // número del negocio (mandarse a sí mismo = error #100 de Meta, siempre).
  // Sin esto, esa task seguiría reintentando hasta agotar sus 10 intentos.
  const soporte = String(cfg.getString("soporte_phone") || "").replace(/\D/g, "");
  if (soporte) {
    const atoradas = app.findRecordsByFilter(
      "tasks", "plantilla = 'resumen_diario' && to_phone = {:p} && status = 'pendiente'",
      "", 20, 0, { p: soporte },
    ).filter(Boolean);
    for (const t of atoradas) {
      t.set("status", "cancelado");
      t.set("last_error", "cancelada por migración: era un envío del negocio a sí mismo");
      app.save(t);
    }
  }
}, (app) => {
  const cfg = app.findFirstRecordByFilter("config", "id != ''");
  if (!cfg) return;
  let mapa = {};
  try { mapa = JSON.parse(cfg.getString("wa_templates") || "{}"); } catch (_) { return; }
  if (mapa.te_superaron) {
    delete mapa.te_superaron;
    cfg.set("wa_templates", JSON.stringify(mapa));
    app.save(cfg);
  }
});
