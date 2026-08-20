/// <reference path="../pb_data/types.d.ts" />
//
// Ocultamiento de campos según quién mira (onRecordEnrich corre en cada
// serialización de un record hacia el API, incluidos list/view/realtime):
//
// - orders.codigo_recoleccion: SOLO comprador y moderación. El vendedor ve la
//   orden (le pertenece) pero con el código podría interceptar la entrega.
// - orders.oferta_token: solo moderación y el 2.º postor destinatario.
// - payouts.com_moderador / com_tienda: el corte interno 5/3 es asunto
//   tienda–moderación (§2 del plan); el beneficiario solo ve su monto.
//
// La moderación se pregunta vía L.esModerador (acepta "moderador" y "root").
// Aquí vivía un `rol === "moderador"` literal que dejó al recién creado rol
// root SIN ver el corte 5/3 de los payouts — y como el ocultamiento es
// invisible por diseño, el síntoma parecía un bug de serialización de
// PocketBase: base y esquema perfectos, respuesta sin los campos. Una hora
// de arqueología para encontrar que el ladrón era este vigilante.

onRecordEnrich((e) => {
  const L = require(`${__hooks}/lib.js`);
  const auth = e.requestInfo ? e.requestInfo.auth : null;
  // Ser moderación NO basta desde la fase 2: hay que serlo DE ESTA ZONA. Si no,
  // un moderador de otra tienda vería el código de recolección de un cartón
  // que no le toca entregar.
  const esMod = !!auth && (
    auth.collection().name === "_superusers" ||
    (auth.collection().name === "users" && L.esModerador(auth) &&
     L.puedeZona(auth, e.record.getString("zona")))
  );
  const uid = auth ? auth.id : "";

  if (!esMod && uid !== e.record.getString("comprador")) {
    e.record.hide("codigo_recoleccion");
  }
  if (!esMod && uid !== e.record.getString("oferta_user")) {
    e.record.hide("oferta_token");
  }
  e.next();
}, "orders");

onRecordEnrich((e) => {
  const L = require(`${__hooks}/lib.js`);
  const auth = e.requestInfo ? e.requestInfo.auth : null;
  const esMod = !!auth && (
    auth.collection().name === "_superusers" ||
    (auth.collection().name === "users" && L.esModerador(auth) &&
     L.puedeZona(auth, e.record.getString("zona")))
  );
  if (!esMod) {
    // El corte 5/3 es asunto de ESA tienda con la moderación
    e.record.hide("com_moderador", "com_tienda");
  }
  e.next();
}, "payouts");

// El teléfono y la CLABE de un miembro son de él, del dueño y de la
// moderación de la tienda donde opera. La migración que cerró el LISTADO de
// usuarios a root dio por hecho que este enrich existía, y no existía: la
// ficha individual seguía abierta a cualquier moderador y, peor, un solo
// `GET /api/collections/auctions/records?expand=vendedor` devolvía el WhatsApp
// de gente de otra ciudad sin necesidad de saber ningún id. Con la bandeja de
// soporte cerrada al dueño por decisión explícita, esta era la puerta de atrás
// al mismo dato.
onRecordEnrich((e) => {
  const L = require(`${__hooks}/lib.js`);
  const auth = e.requestInfo ? e.requestInfo.auth : null;
  if (!auth) { e.record.hide("phone", "clabe"); e.next(); return; }
  if (auth.collection().name === "_superusers" || auth.id === e.record.id) { e.next(); return; }
  if (auth.collection().name !== "users") { e.record.hide("phone", "clabe"); e.next(); return; }
  if (L.esRoot(auth)) { e.next(); return; }

  let puede = false;
  if (L.esModerador(auth)) {
    // Solo si esa persona ha operado en alguna de SUS tiendas — el mismo
    // criterio que usa /api/x/mod/usuarios/buscar.
    const zf = L.filtroZonas(auth);
    if (!zf) {
      puede = true; // moderador sin restricción de zona (instalación de una sola tienda)
    } else {
      try {
        const suyas = $app.findRecordsByFilter(
          "auctions", L.yFiltro("(vendedor = {:u} || lider = {:u} || ganador = {:u})", zf),
          "", 1, 0, { u: e.record.id },
        ).filter(Boolean);
        if (suyas.length) {
          puede = true;
        } else {
          const ord = $app.findRecordsByFilter(
            "orders", L.yFiltro("(comprador = {:u} || vendedor = {:u})", zf),
            "", 1, 0, { u: e.record.id },
          ).filter(Boolean);
          puede = ord.length > 0;
        }
      } catch (_) { puede = false; }
    }
  }
  if (!puede) e.record.hide("phone", "clabe");
  e.next();
}, "users");
