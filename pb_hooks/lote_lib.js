/// <reference path="../pb_data/types.d.ts" />
//
// Cotizar un LOTE. El 💎 de una carta no sirve aquí: "Lote de 24 auras" no es
// el nombre de nada, y sumar a mano 24 precios en Scryfall es justo el trabajo
// que la app existe para no hacer.
//
// La entrada es la lista tal como la escribe un vendedor (o como viene en las
// notas de la subasta): nombres sueltos, con cantidad al frente, con edición
// entre paréntesis, con viñetas o comas. Lo que no se reconoce se devuelve
// aparte en vez de descontarse en silencio — un total al que le faltan cartas
// sin avisar es peor que no tener total.

// Separadores de línea razonables + comas cuando la lista viene en un renglón
function lineasDe(texto) {
  const t = String(texto || "").replace(/\r/g, "");
  const porLinea = t.split("\n").map((s) => s.trim()).filter(Boolean);
  // Una sola línea con comas ("Sol Ring, Rhystic Study, …") también es lista
  if (porLinea.length === 1 && porLinea[0].split(",").length > 2) {
    return porLinea[0].split(",").map((s) => s.trim()).filter(Boolean);
  }
  return porLinea;
}

const ENCABEZADOS = /^(deck|sideboard|commander|companion|maybeboard|considering|about|tokens?|lote|cartas?|contenido|incluye)\s*:?\s*(\(\d+\))?\s*$/i;
const CONDICIONES = /\b(NM|LP|MP|HP|DMG|PLAYED|SEALED|MINT|EX|GD|VG)\b/gi;

function parseListaCartas(texto) {
  const out = [];
  for (let linea of lineasDe(texto)) {
    if (ENCABEZADOS.test(linea)) continue;
    // "Lote de auras:", "Contenido:", "Incluye:" — ningún nombre de carta
    // termina en dos puntos, así que eso siempre es un encabezado
    if (/:\s*$/.test(linea)) continue;
    if (linea.startsWith("//") || linea.startsWith("#")) continue;
    // viñetas y numeración de lista ("- ", "• ", "1) ")
    linea = linea.replace(/^[-•*·]\s*/, "").replace(/^\d+\)\s*/, "").trim();
    if (!linea) continue;

    // Comilla curva del teclado del teléfono y guiones raros: el catálogo usa
    // los rectos, y "Thassa’s Oracle" no es "Thassa's Oracle" para un match
    // exacto.
    linea = linea.replace(/[‘’ʼ´`]/g, "'").replace(/[‐-―]/g, "-").trim();

    let cantidad = 1, set = "", numero = "", foil = false;
    const mc = linea.match(/^(\d+)\s*x?\s+(.+)$/i);
    if (mc) { cantidad = Math.min(99, parseInt(mc[1], 10) || 1); linea = mc[2]; }
    // La cantidad también se escribe al FINAL ("Llanowar Elves x4", "Sol Ring
    // (x2)", "Brainstorm *3"). Antes se quedaba pegada al nombre: la línea no
    // casaba con nada y, cuando casaba, el lote se cotizaba como si fuera una
    // sola pieza.
    if (cantidad === 1) {
      const mf = linea.match(/^(.*?)[\s(]*[x*×]\s*(\d{1,2})\s*\)?\s*$/i);
      if (mf && mf[1].trim().length >= 2) {
        cantidad = Math.min(99, parseInt(mf[2], 10) || 1);
        linea = mf[1].trim();
      }
    }
    if (/\bfoil\b/i.test(linea) && !/\b(no|non|sin)[\s-]*foil\b/i.test(linea)) foil = true;
    linea = linea.replace(/\s*\*[A-Z]+\*\s*$/i, "").trim();

    // "(C21) 263" al final: edición y número de coleccionista
    const ms = linea.match(/^(.*?)\s*[\(\[]([A-Za-z0-9]{2,6})[\)\]]\s*(\S+)?\s*$/);
    if (ms && ms[1].trim()) {
      linea = ms[1].trim();
      set = String(ms[2]).toLowerCase();
      numero = ms[3] ? String(ms[3]) : "";
    } else {
      // La edición escrita con todas sus letras —"Ancient Tomb (Ultimate
      // Masters)"— no es un código de 2-6 caracteres, así que se quedaba
      // dentro del nombre y tumbaba hasta la búsqueda difusa.
      const mn = linea.match(/^(.*?)\s*[\(\[][^\)\]]{3,40}[\)\]]\s*$/);
      if (mn && mn[1].trim().length >= 2) linea = mn[1].trim();
    }
    let nombre = linea.replace(CONDICIONES, " ").replace(/\bfoil\b/gi, " ")
      .replace(/\s{2,}/g, " ").trim();
    // Cartas partidas escritas sin espacios: "Wear/Tear" es "Wear // Tear"
    if (nombre.indexOf("//") < 0) nombre = nombre.replace(/^(\S+)\s*\/\s*(\S+)$/, "$1 // $2");
    if (!nombre || nombre.length < 2) continue;
    out.push({ nombre: nombre, cantidad: cantidad, set: set, numero: numero, foil: foil });
  }
  return out;
}

// Devuelve el desglose y el total. Nunca lanza por fallas de red: lo que no se
// pudo cotizar viaja en `no_encontradas` para que la moderación lo vea.
function cotizarLote(app, texto, tc) {
  const items = parseListaCartas(texto);
  if (!items.length) return { total_usd: 0, total_mxn: 0, cartas: [], no_encontradas: [], lineas: 0 };

  const L = require(`${__hooks}/lib.js`);
  const cartas = [];
  const noEnc = [];
  const pendientes = [];   // no casaron exacto: van a la búsqueda difusa
  const interpretadas = []; // lo que la app adivinó, para que se pueda revisar

  for (let i = 0; i < items.length; i += 75) {
    const trozo = items.slice(i, i + 75);
    const cuerpo = JSON.stringify({
      identifiers: trozo.map((it) => {
        if (it.set && it.numero) return { set: it.set, collector_number: it.numero };
        // Con la edición pero sin número, Scryfall acepta nombre+edición: es
        // más preciso que el nombre suelto y evita cotizar la impresión
        // equivocada de una carta que existe en veinte ediciones.
        if (it.set) return { name: it.nombre, set: it.set };
        return { name: it.nombre };
      }),
    });
    // Scryfall limita por ritmo. Un 429 aquí tiraba el lote ENTERO a "no
    // encontradas" —el peor resultado posible, porque parece que la lista está
    // mal escrita— así que se reintenta; el viaje del intento fallido ya sirve
    // de espera.
    let res = null, corte = false;
    for (let intento = 0; intento < 3; intento++) {
      try {
        sleep(intento === 0 ? 100 : 500 * intento); // el ritmo que pide Scryfall
        res = $http.send({
          url: "https://api.scryfall.com/cards/collection",
          method: "POST",
          headers: {
            "User-Agent": "SubastasCarton/1.0 (subastas.entropy.com.mx)",
            Accept: "application/json", "Content-Type": "application/json",
          },
          body: cuerpo,
          timeout: 20,
        });
      } catch (err) {
        res = null;
        if (intento === 2) { for (const it of trozo) noEnc.push(it.nombre + " (sin conexión)"); corte = true; }
        continue;
      }
      if (res.statusCode === 200 && res.json && Array.isArray(res.json.data)) break;
      if (res.statusCode !== 429 || intento === 2) {
        for (const it of trozo) noEnc.push(it.nombre + " (fuente no respondió)");
        corte = true;
        break;
      }
    }
    if (corte || !res || res.statusCode !== 200 || !res.json || !Array.isArray(res.json.data)) continue;

    // Índice por nombre (y cara frontal de las de dos caras) y por set+número.
    // El acento y la comilla curva no deben decidir si una carta se cotiza:
    // se indexa también en plano.
    const porNombre = {};
    const porSetNum = {};
    const guardar = (clave, c) => { if (clave) porNombre[clave] = porNombre[clave] || c; };
    for (const c of res.json.data) {
      const n = String(c.name || "");
      guardar(n.toLowerCase(), c);
      guardar(L.plano(n), c);
      const caras = n.split(" // ");
      if (caras.length > 1) { guardar(caras[0].toLowerCase(), c); guardar(L.plano(caras[0]), c); }
      porSetNum[String(c.set || "").toLowerCase() + "|" + String(c.collector_number || "")] = c;
    }

    // El número fija la IMPRESIÓN, pero el NOMBRE fija la CARTA: un número mal
    // copiado apunta a otra carta del mismo set y se cotizaba tan tranquilo.
    // "Sol Ring (2X2) 79" traía Imperial Seal — $158 USD en vez de $1.89, unos
    // $2,900 MXN de más en un solo renglón, y ese total va derecho al valor de
    // referencia. Si el nombre no cuadra, la línea se manda a la búsqueda por
    // nombre+edición, que sí resuelve bien.
    const cara = (s) => L.plano(String(s || "").split(" // ")[0].trim());
    for (const it of trozo) {
      let c = null;
      if (it.set && it.numero) {
        const porNum = porSetNum[it.set + "|" + it.numero];
        if (porNum && (cara(porNum.name) === cara(it.nombre) || L.plano(porNum.name) === L.plano(it.nombre))) c = porNum;
      }
      if (!c) c = porNombre[it.nombre.toLowerCase()] || porNombre[L.plano(it.nombre)];
      if (!c) { pendientes.push(it); continue; }
      // Una impresión concreta (la española, una promo rara) puede no traer
      // precio aunque la carta sí valga: se cotiza la de referencia.
      const cotE = L.precioConRespaldo(c, it.foil);
      const usd = cotE.usd;
      if (usd <= 0) { noEnc.push(c.name + " (sin precio listado)"); continue; }
      cartas.push({
        nombre: cotE.carta.name,
        set_code: String(cotE.carta.set || "").toUpperCase(),
        numero: String(cotE.carta.collector_number || ""),
        cantidad: it.cantidad,
        foil: !!it.foil,
        usd: usd,
        subtotal_usd: Math.round(usd * it.cantidad * 100) / 100,
      });
    }
  }

  // Segunda vuelta: lo que no casó exacto pasa por la búsqueda difusa, que sí
  // perdona la coma que falta ("Jace the Mind Sculptor"), el acento
  // ("Lim-Dul's Vault") y hasta el idioma ("Anillo Solar" → Sol Ring). Con
  // tope: son peticiones de una en una y una lista larga de basura no puede
  // dejar colgada la cotización.
  const TOPE_DIFUSAS = 40;
  for (let i = 0; i < pendientes.length; i++) {
    const it = pendientes[i];
    // Que el tope se vea: "no encontrada" a secas manda a corregir una línea
    // que en realidad ni se llegó a consultar.
    if (i >= TOPE_DIFUSAS) { noEnc.push(it.nombre + " (no se consultó: tope de " + TOPE_DIFUSAS + " por cotización)"); continue; }
    const est = {};
    const r = L.resolverCarta(it.nombre, it.set, 4, est);
    if (!r) {
      // Distinguir "no la reconocí" de "la fuente me está frenando" importa:
      // lo primero se arregla corrigiendo la lista, lo segundo esperando un
      // momento, y confundirlos manda a la moderación a buscar una falta de
      // ortografía que no existe.
      noEnc.push(it.nombre + (est.frenado ? " (la fuente nos frenó; reintenta en un momento)" : ""));
      continue;
    }
    // Puede volver una impresión distinta a la que se pidió: la que sí cotiza
    const cot = L.precioConRespaldo(r.carta, it.foil);
    const usd = cot.usd;
    if (usd <= 0) { noEnc.push(r.carta.name + " (sin precio listado)"); continue; }
    cartas.push({
      nombre: cot.carta.name,
      set_code: String(cot.carta.set || "").toUpperCase(),
      numero: String(cot.carta.collector_number || ""),
      cantidad: it.cantidad,
      foil: !!it.foil,
      usd: usd,
      subtotal_usd: Math.round(usd * it.cantidad * 100) / 100,
      interpretada: true,
    });
    interpretadas.push({ escrito: it.nombre, entendido: cot.carta.name });
  }

  cartas.sort((a, b) => b.subtotal_usd - a.subtotal_usd);
  let total = 0;
  for (const c of cartas) total += c.subtotal_usd;
  total = Math.round(total * 100) / 100;

  // Cuántas son relleno: un lote donde casi todo vale menos de un dólar no se
  // vende por la suma de sus partes, y quien fija la referencia debe saberlo.
  let bulk = 0, piezas = 0;
  for (const c of cartas) { piezas += c.cantidad; if (c.usd < 1) bulk += c.cantidad; }

  return {
    total_usd: total,
    total_mxn: Math.round(total * tc),
    cartas: cartas,
    no_encontradas: noEnc,
    interpretadas: interpretadas,
    lineas: items.length,
    piezas: piezas,
    bulk: bulk,
  };
}

module.exports = { parseListaCartas, cotizarLote };
