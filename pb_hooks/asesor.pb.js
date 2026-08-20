/// <reference path="../pb_data/types.d.ts" />
//
// Asesor de Subastas — módulo PRIVADO del dueño (asesor/README.md).
// Cron diario de precios + refresco manual. Todo root-only.

// Diario a las 9:10 UTC (3:10 a.m. CDMX): Scryfall ya publicó sus precios
// del día y no le estorba a nadie. Sin latido en /api/x/salud a propósito:
// es un módulo personal, no debe despertar a UptimeRobot.
cronAdd("asesor_precios", "10 9 * * *", () => {
  const A = require(`${__hooks}/asesor_lib.js`);
  try {
    const r = A.refrescarPreciosAsesor($app);
    if (r.total) console.log("[asesor] cron:", JSON.stringify(r));
  } catch (err) {
    console.log("[asesor] cron fallo:", String(err));
  }
});

routerAdd("POST", "/api/x/asesor/refrescar", (e) => {
  const L = require(`${__hooks}/lib.js`);
  const A = require(`${__hooks}/asesor_lib.js`);
  if (!L.esRoot(e.auth)) throw new ForbiddenError("Solo root.");
  return e.json(200, A.refrescarPreciosAsesor($app));
}, $apis.requireAuth("users"));
