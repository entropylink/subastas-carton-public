/// <reference path="../pb_data/types.d.ts" />
//
// Asesor de Subastas — lógica compartida entre el cron y la ruta manual
// (ver asesor/README.md). Va en archivo propio, no en lib.js, para que el
// módulo completo (migración + este archivo + asesor.pb.js + asesor.html)
// sea separable el día que se venda como feature.
//
// No termina en .pb.js a propósito: PocketBase solo auto-ejecuta *.pb.js;
// esto se carga con require() desde los handlers (que corren en VMs
// ejecutoras y no ven funciones a nivel de archivo de su propio .pb.js).

const L = require(`${__hooks}/lib.js`);

// La foto de la impresión. Las de dos caras no traen image_uris arriba: la
// imagen vive en cada cara, y la que sirve para reconocerla es la frontal.
function imagenDe(carta) {
  const arriba = carta.image_uris || {};
  if (arriba.normal || arriba.large) return String(arriba.normal || arriba.large);
  const caras = carta.card_faces || [];
  if (caras.length && caras[0].image_uris) {
    return String(caras[0].image_uris.normal || caras[0].image_uris.large || "");
  }
  return "";
}

// Refresca precios de mercado del inventario del asesor vía Scryfall.
//
// Un solo endpoint, por LOTES de 75 nombres exactos (/cards/collection):
// 324 cartas = 5 requests — nada de scraping ni loops de 10 minutos como el
// proyecto StarCity original; Scryfall actualiza sus precios una vez al día.
// Tolerante por diseño: un lote que falle se salta (los precios viejos se
// quedan) y el resultado reporta cuántas se actualizaron de cuántas.
// Lo que se le pide a Scryfall NO es el nombre tal cual está guardado. Los
// exports de colección traen el acabado pegado al nombre —"(Borderless)",
// "(Extended Art)", "(Showcase)", "(Retro Frame)", "(White Border)"— y eso no
// es parte del nombre de la carta: Scryfall no encuentra NADA. Eran 10 de cada
// 12 no reconocidas del inventario.
//
// El acabado no se pierde: la impresión concreta vive en scryfall_id y en
// set_code, no en el nombre.
function nombrePedido(c) {
  const crudo = (c.getString("scryfall_nombre") || c.getString("nombre") || "").trim();
  const podado = L.normalizarNombre(crudo)
    .replace(/\s*[\(\[][^\)\]]{2,40}[\)\]]\s*$/, "").trim();
  return podado.length >= 2 ? podado : crudo;
}

// Guarda el precio y los datos de la impresión en una carta ya emparejada.
// Vive aparte porque lo usan las dos vueltas: la del catálogo y la difusa.
function aplicarPrecio(app, c, carta, hace7, hace20h, out) {
  const sid = c.getString("scryfall_id");
  const precios = carta.prices || {};
  // Un foil no vale lo que su versión normal: si la carta está marcada
  // como foil, el precio que se sigue es el foil.
  const usd = c.getBool("foil")
    ? (parseFloat(precios.usd_foil || precios.usd_etched || precios.usd || "0") || 0)
    : (parseFloat(precios.usd || precios.usd_foil || "0") || 0);

  // Punto de comparación a 7 días: el registro más reciente ANTERIOR a
  // hace 7 días; si el historial es más joven que eso, el más viejo que
  // haya (mejor un cambio "desde que la sigo" que fingir un 0%).
  let prev7 = usd;
  const viejo = app.findRecordsByFilter(
    "asesor_precios", "carta = {:c} && created <= {:d}", "-created", 1, 0,
    { c: c.id, d: hace7 },
  ).filter(Boolean);
  if (viejo.length) {
    prev7 = viejo[0].getFloat("usd");
  } else {
    const primero = app.findRecordsByFilter(
      "asesor_precios", "carta = {:c}", "created", 1, 0, { c: c.id },
    ).filter(Boolean);
    if (primero.length) prev7 = primero[0].getFloat("usd");
  }

  // Se relee la carta antes de escribir: guardar el record que se leyó al
  // principio reescribe la fila ENTERA con valores viejos, y el refresco
  // de 500 cartas tarda lo suficiente para que en medio se marque una
  // como vendida —o como "listada" al mandarla a subasta— y se pierda.
  let saltada = false;
  app.runInTransaction((tx) => {
    let f;
    try { f = tx.findRecordById("asesor_cartas", c.id); }
    catch (_) { saltada = true; return; }        // se borró mientras corría
    // Si le cambiaron la edición en medio, lo que respondió Scryfall es
    // de la impresión anterior: mejor nada que un precio de otro cartón.
    if (f.getString("scryfall_id") !== sid) { saltada = true; return; }
    f.set("precio_usd", usd);
    f.set("precio_prev7", prev7);
    f.set("precio_at", L.toPB(new Date()));
    // El nombre canónico se guarda SIEMPRE: así la próxima corrida casa
    // directo y ni siquiera hace falta podar ni adivinar.
    f.set("scryfall_nombre", String(carta.name || ""));
    f.set("no_encontrada", false);
    // Datos de la impresión que respondió. En las fijadas confirma lo que
    // ya se sabía; en las de "cualquier edición" deja ver cuál está
    // usando Scryfall para cotizar (sin fijarlas: scryfall_id no se toca).
    f.set("set_code", String(carta.set || "").toUpperCase());
    f.set("set_nombre", String(carta.set_name || ""));
    f.set("numero", String(carta.collector_number || ""));
    f.set("rareza", String(carta.rarity || ""));
    f.set("imagen", imagenDe(carta));
    // Demanda real y reloj de rotación (para el tier y el orden del asesor)
    f.set("edhrec_rank", Number(carta.edhrec_rank) || 0);
    f.set("legal_standard", !!(carta.legalities && carta.legalities.standard === "legal"));
    tx.save(f);
  });
  if (saltada) return;

  // Historial: máximo un punto por día salvo que el precio cambie (la
  // ruta manual no debe engordar la gráfica con puntos repetidos).
  const ultimo = app.findRecordsByFilter(
    "asesor_precios", "carta = {:c}", "-created", 1, 0, { c: c.id },
  ).filter(Boolean);
  const repetido = ultimo.length &&
    ultimo[0].getFloat("usd") === usd &&
    L.parseDT(ultimo[0].getString("created")).getTime() > hace20h.getTime();
  if (!repetido) {
    const col = app.findCollectionByNameOrId("asesor_precios");
    const p = new Record(col);
    p.set("carta", c.id);
    p.set("usd", usd);
    app.save(p);
  }
  out.actualizadas++;
}

function refrescarPreciosAsesor(app) {
  const cartas = app.findRecordsByFilter(
    "asesor_cartas", "estado != 'vendida'", "nombre", 2000, 0,
  ).filter(Boolean);
  const out = { total: cartas.length, actualizadas: 0, no_encontradas: 0, lotes_fallidos: 0 };
  const pendientes = [];   // no casaron por nombre exacto: van a la difusa
  if (!cartas.length) return out;

  const hace7 = L.toPB(new Date(Date.now() - 7 * 24 * 3600 * 1000));
  const hace20h = new Date(Date.now() - 20 * 3600 * 1000);

  for (let i = 0; i < cartas.length; i += 75) {
    const lote = cartas.slice(i, i + 75);
    let res = null;
    try {
      res = $http.send({
        url: "https://api.scryfall.com/cards/collection",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "SubastasCarton-Asesor/1.0 (subastas.entropy.com.mx)",
          Accept: "application/json",
        },
        body: JSON.stringify({
          // Carta FIJADA a una edición → se pide por id (el precio de ESE
          // cartón). Sin fijar → por nombre, y Scryfall elige la impresión
          // representativa, como toda la vida.
          identifiers: lote.map((c) => {
            const sid = c.getString("scryfall_id");
            if (sid) return { id: sid };
            return { name: nombrePedido(c) };
          }),
        }),
        timeout: 20,
      });
    } catch (err) {
      console.log("[asesor] lote sin respuesta:", String(err));
      out.lotes_fallidos++;
      continue;
    }
    if (res.statusCode !== 200 || !res.json || !Array.isArray(res.json.data)) {
      console.log("[asesor] lote rechazado:", res.statusCode);
      out.lotes_fallidos++;
      continue;
    }

    // Índice por id (cartas fijadas a una edición) y por nombre en
    // minúsculas; las de dos caras se indexan también por su cara frontal
    // ("Fable of the Mirror-Breaker").
    //
    // Una impresión que se pidió por {id} NO entra al índice por nombre: si
    // el inventario tiene "Sol Ring" suelto y otro fijado a la Invention de
    // $80, ambos caen en el mismo lote y la fijada le robaría la clave
    // "sol ring" a la suelta, que acabaría cotizando el cartón equivocado.
    const pedidasPorId = {};
    for (const c of lote) {
      const sid = c.getString("scryfall_id");
      if (sid) pedidasPorId[sid] = true;
    }
    const porId = {};
    const porNombre = {};
    // También en plano (sin acentos): Scryfall devuelve "Andúril, Flame of the
    // West" y el inventario la tiene escrita "Anduril". La encontraba y la
    // perdía aquí, al emparejar — el peor sitio para perderla, porque parece
    // que la fuente no la conoce.
    const guardar = (clave, carta) => { if (clave && !porNombre[clave]) porNombre[clave] = carta; };
    for (const carta of res.json.data) {
      const id = String(carta.id || "");
      if (id) porId[id] = carta;
      if (pedidasPorId[id]) continue;
      const nombre = String(carta.name || "");
      guardar(nombre.toLowerCase(), carta);
      guardar(L.plano(nombre), carta);
      const caras = nombre.split(" // ");
      if (caras.length > 1) { guardar(caras[0].toLowerCase(), carta); guardar(L.plano(caras[0]), carta); }
    }

    for (const c of lote) {
      const sid = c.getString("scryfall_id");
      const pedido = nombrePedido(c);
      const carta = sid
        ? porId[sid]
        : (porNombre[pedido.toLowerCase()] || porNombre[L.plano(pedido)]);
      if (!carta) { pendientes.push(c); continue; }
      aplicarPrecio(app, c, carta, hace7, hace20h, out);
    }
  }

  // Segunda vuelta: lo que el catálogo no reconoció pasa por la búsqueda
  // difusa, que perdona el acento que no se escribió, la coma que falta y las
  // palabras de más. Es de una en una y con el ritmo que pide Scryfall, así
  // que va con tope; lo que no alcance se dice, no se descuenta en silencio.
  const TOPE_DIFUSAS = 60;
  for (let i = 0; i < pendientes.length; i++) {
    const c = pendientes[i];
    if (i >= TOPE_DIFUSAS) {
      out.sin_consultar = (out.sin_consultar || 0) + 1;
      out.no_encontradas++;
      continue;
    }
    let r = null;
    try { r = L.resolverCarta(nombrePedido(c), "", 4); } catch (_) { r = null; }
    if (!r) {
      if (!c.getBool("no_encontrada")) { c.set("no_encontrada", true); app.save(c); }
      out.no_encontradas++;
      continue;
    }
    aplicarPrecio(app, c, r.carta, hace7, hace20h, out);
    out.deducidas = (out.deducidas || 0) + 1;
  }

  return out;
}

module.exports = { refrescarPreciosAsesor };
