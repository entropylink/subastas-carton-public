/// <reference path="../pb_data/types.d.ts" />
//
// Librería compartida de los hooks — Subastas Locales de Cartón
// Se importa con: const L = require(`${__hooks}/lib.js`)
//
// Convenciones:
// - Todas las fechas se guardan en UTC (formato PocketBase). La zona de la
//   comunidad es America/Mexico_City = UTC-6 fijo (CDMX no tiene horario de
//   verano desde 2022).
// - Las funciones que reciben `app` aceptan tanto $app como el txApp de una
//   transacción — los callers dentro de runInTransaction SIEMPRE pasan txApp.

const MX_OFFSET_MS = -6 * 3600 * 1000;
const MESES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

// Versión vigente del reglamento + aviso de privacidad. Se guarda en
// users.acepto_version al aceptar; si el reglamento cambia de fondo, subir
// esta versión (los cambios nunca aplican a subastas ya iniciadas — regla 16).
// v2: regla 12 — la garantía se acuerda con la moderación y la cubre quien
// quiera el cartón, voluntariamente; nadie está obligado a comprarlo.
const REGLAS_VERSION = "v2-jul2026";

// ---------- fechas ----------

// PocketBase serializa fechas como "2026-07-19 23:00:00.000Z"; Date de goja
// no siempre parsea el espacio, así que lo normalizamos.
function parseDT(s) {
  if (!s) return null;
  if (s instanceof Date) return s;
  return new Date(String(s).replace(" ", "T"));
}

// IMPORTANTE: PocketBase guarda fechas como "2026-07-19 23:00:00.000Z" (con
// ESPACIO). Los filtros comparan strings lexicográficamente, así que los
// parámetros de fecha DEBEN usar el mismo formato — con "T", ' ' < 'T' hace
// que "campo <= {:now}" sea cierto para todo el día UTC (hallazgo verificado
// empíricamente contra el binario).
function toPB(date) {
  return date.toISOString().replace("T", " ");
}

// Lee un campo json como objeto JS. record.get() de un campo json devuelve
// JSONRaw (bytes) en goja — hay que pasar por getString + JSON.parse.
function getJSON(record, campo) {
  try {
    const s = record.getString(campo);
    if (!s) return {};
    const v = JSON.parse(s);
    return (v && typeof v === "object") ? v : {};
  } catch (_) {
    return {};
  }
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 3600 * 1000);
}

function addHours(date, hours) {
  return new Date(date.getTime() + hours * 3600 * 1000);
}

// "YYYY-MM-DD" del instante dado, visto desde America/Mexico_City.
function diaMX(date) {
  const d = new Date(date.getTime() + MX_OFFSET_MS);
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}-${m}-${day}`;
}

// "08 de Ago del 2026, a las 23:59:59 horas" (hora de America/Mexico_City)
function fmtFechaMX(date) {
  const d = new Date(date.getTime() + MX_OFFSET_MS);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mes = MESES[d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${day} de ${mes} del ${d.getUTCFullYear()}, a las ${hh}:${mm}:${ss} horas`;
}

// "08/Ago 18:30" corto, para recordatorios
function fmtFechaCortaMX(date) {
  const d = new Date(date.getTime() + MX_OFFSET_MS);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${day}/${MESES[d.getUTCMonth()]} ${hh}:${mm}`;
}

// ---------- dinero ----------

function round2(n) {
  return Math.round(n * 100) / 100;
}

function fmtMoney(n) {
  const neg = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const entero = Math.floor(abs);
  const cent = Math.round((abs - entero) * 100);
  let s = String(entero).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (cent > 0) s += "." + String(cent).padStart(2, "0");
  return `${neg}$${s}`;
}

// ---------- config ----------

function getConfig(app) {
  const rows = app.findRecordsByFilter("config", "id != ''", "-updated", 1, 0);
  if (!rows.length) throw new Error("config no inicializada");
  return rows[0];
}

function baseURL(cfg) {
  return (cfg.getString("base_url") || "http://127.0.0.1:8090").replace(/\/+$/, "");
}

// Enlace directo a una subasta, para el texto que se copia y pega en
// WhatsApp. Antes se mandaba el atajo /s/{id} (que redirige aquí mismo): un
// salto de más en el mensaje que más se copia y pega de toda la app, y que
// además WhatsApp puede tropezar al armar la vista previa de un link que
// redirige — el usuario lo ve "roto" aunque el servidor sí responda bien. El
// link directo no depende de esa redirección para nada.
function linkSubasta(cfg, a) {
  return `${baseURL(cfg)}/subasta.html?id=${a.id}`;
}

// ---------- eventos (caja negra) ----------

function logEvent(app, tipo, refs) {
  refs = refs || {};
  const col = app.findCollectionByNameOrId("events");
  const r = new Record(col);
  r.set("tipo", tipo);
  if (refs.auction) r.set("auction", refs.auction);
  if (refs.order) r.set("order", refs.order);
  if (refs.user) r.set("user", refs.user);
  if (refs.actor) r.set("actor", refs.actor);
  if (refs.data) r.set("data", refs.data);
  app.save(r);
}

// ---------- cola outbox (patrón §4.3.4: encolar dentro de la transacción,
// enviar fuera, con reintentos) ----------

function enqueueWhatsApp(app, opts) {
  // opts: { phone, plantilla, texto, params?, order?, user? }
  // params: parámetros de la plantilla de Meta (ver tparams) — solo se usan
  // en modo API cuando config.wa_templates mapea la plantilla.
  if (!opts.phone) return; // usuario sin teléfono: nada que enviar
  const col = app.findCollectionByNameOrId("tasks");
  const r = new Record(col);
  r.set("tipo", "enviar_whatsapp");
  r.set("to_phone", opts.phone);
  r.set("plantilla", opts.plantilla || "");
  r.set("texto", opts.texto || "");
  r.set("status", "pendiente");
  r.set("intentos", 0);
  r.set("next_retry", toPB(new Date()));
  if (opts.params && opts.params.length) r.set("payload", { params: opts.params });
  if (opts.order) r.set("order", opts.order);
  if (opts.user) r.set("user", opts.user);
  app.save(r);
}

// ---------- tipo de cambio USD→MXN (alimenta el 💎 de la cola) ----------
// Se refresca solo, máximo una vez al día, desde open.er-api.com (gratis,
// sin llave, tasas diarias). Si la fuente falla se sigue con el último valor
// guardado: una fuente caída jamás estorba una aprobación. El campo del
// panel sigue siendo editable — una corrección manual vale hasta el
// siguiente refresco diario.
function tipoCambio(app) {
  const cfg = getConfig(app);
  let tc = cfg.getFloat("tipo_cambio_usd") || 18.5;

  const desde = parseDT(cfg.getString("tipo_cambio_at"));
  if (desde && (Date.now() - desde.getTime()) < 24 * 3600 * 1000) return tc;

  try {
    const res = $http.send({
      url: "https://open.er-api.com/v6/latest/USD",
      method: "GET",
      headers: { Accept: "application/json" },
      timeout: 6,
    });
    const mxn = (res.statusCode === 200 && res.json && res.json.rates)
      ? parseFloat(res.json.rates.MXN) : 0;
    if (!(mxn > 0 && mxn < 1000)) {
      console.log("[tipoCambio] respuesta rara:", res.statusCode, typeof res.json,
        res.json ? String(JSON.stringify(res.json)).slice(0, 160) : "(sin json)");
    }
    if (mxn > 0 && mxn < 1000) {
      tc = Math.round(mxn * 100) / 100;
      // app.save() reescribe la fila ENTERA, y `cfg` es una foto tomada ANTES
      // de una petición que tarda segundos: guardarla revertía lo que alguien
      // hubiera cambiado mientras tanto. El caso feo era la pausa — el root
      // pausaba, un moderador daba al 💎, y la app se despausaba sola. Se
      // relee la fila fresca y solo se tocan los dos campos del tipo de cambio.
      app.runInTransaction((tx) => {
        const fresh = getConfig(tx);
        fresh.set("tipo_cambio_usd", tc);
        fresh.set("tipo_cambio_at", toPB(new Date()));
        tx.save(fresh);
        logEvent(tx, "tipo_cambio_actualizado", { data: { tc: tc } });
      });
    }
  } catch (err) {
    // Sin red se queda el último valor — pero que el motivo quede en la
    // bitácora del proceso, no tragado: un catch mudo nos costó una tarde.
    console.log("[tipoCambio] sin refresco:", String(err));
  }
  return tc;
}

// ---------- reconocer el nombre de una carta (Scryfall) ----------
//
// La gente no escribe los nombres como los tiene el catálogo: se come la coma
// ("Jace the Mind Sculptor"), los acentos ("Lim-Dul's Vault"), usa la comilla
// curva del teclado del teléfono ("Thassa’s Oracle"), escribe el nombre en
// español ("Anillo Solar") o le cuelga la edición y el estado al final
// ("Tarmogoyf MODERN HORIZONS 2"). El endpoint de colección de Scryfall exige
// el nombre EXACTO, así que todo eso caía en "no encontrada": el lote salía
// cotizado de menos —o sin cotizar— y la carta suelta se quedaba sin precio.
//
// El respaldo es la búsqueda difusa, que sí perdona coma, acento e idioma. Lo
// que no perdona es la basura: pedirle "Lote de" contesta tan campante
// "Depala, Pilot Exemplar". Por eso hay dos clases de consulta:
//
//   1. Lo que la persona ESCRIBIÓ: se acepta lo que conteste. Por ahí entran
//      los nombres en español y los mal acentuados.
//   2. Los recortes que la app se INVENTA podando palabras: solo valen si el
//      nombre que vuelve comparte una palabra de verdad con el recorte. Ese
//      candado es lo que hace que "Lote de 24 auras" siga sin resolver a nada,
//      que es la respuesta correcta.

const ACENTOS = {
  "á": "a", "à": "a", "ä": "a", "â": "a", "ã": "a", "å": "a",
  "é": "e", "è": "e", "ë": "e", "ê": "e",
  "í": "i", "ì": "i", "ï": "i", "î": "i",
  "ó": "o", "ò": "o", "ö": "o", "ô": "o", "õ": "o",
  "ú": "u", "ù": "u", "ü": "u", "û": "u",
  "ñ": "n", "ç": "c", "æ": "ae", "ø": "o", "ß": "ss",
};

function plano(s) {
  const t = String(s || "").toLowerCase();
  let r = "";
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    r += (ACENTOS[c] !== undefined) ? ACENTOS[c] : c;
  }
  return r;
}

// Comillas y guiones que mete el teclado del teléfono y el catálogo no tiene
function normalizarNombre(s) {
  return String(s || "")
    .replace(/[‘’ʼ´`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// Scryfall pide explícitamente 50-100 ms entre peticiones. Resolver un título
// puede costar varias (se van podando palabras) y un lote las encadena, así
// que el ritmo se respeta AQUÍ, en el único sitio por el que salen todas: si
// no, la fuente contesta 429 y una carta perfectamente reconocible acaba en
// "sin cotizar", que parece un error de quien escribió la lista.
// Scryfall documenta 50-100 ms entre peticiones, pero medido contra la API
// real ese ritmo YA provoca 429 en ráfaga (3 de 12 peticiones a 100 ms). Se va
// a 250 ms: resolver un título cuesta a lo mucho segundo y medio, que nadie
// nota al aprobar, y a cambio la fuente no nos frena nunca — que es cuando de
// verdad se pierde una cotización.
const RITMO_SCRYFALL_MS = 250;

// Cuando Scryfall frena, no frena ESA petición: frena unos segundos. Medido
// contra la API real, insistir de inmediato mantiene su ventana llena y alarga
// el castigo — 12 peticiones seguidas dejaron 7 s de 429 seguidos, y una carta
// perfectamente reconocible acabó en "sin cotizar" como si el vendedor la
// hubiera escrito mal. Al primer 429 se espera de verdad; si aun así insiste,
// se abandona y quien llama deja de empujar.
const ESPERAS_429_MS = [1500, 3000];

function scryfallFuzzy(q, set, estado) {
  const url = "https://api.scryfall.com/cards/named?fuzzy=" + encodeURIComponent(q) +
    (set ? "&set=" + encodeURIComponent(set) : "");
  for (let i = 0; i <= ESPERAS_429_MS.length; i++) {
    try {
      sleep(i === 0 ? RITMO_SCRYFALL_MS : ESPERAS_429_MS[i - 1]);
      const res = $http.send({
        url: url,
        method: "GET",
        // Scryfall rechaza clientes sin User-Agent identificable
        headers: { "User-Agent": "SubastasCarton/1.0 (subastas.entropy.com.mx)", Accept: "application/json" },
        timeout: 8,
      });
      // La fuente contestó algo: distingue "no existe esa carta" de "no hubo
      // red", que para quien está aprobando son dos problemas muy distintos.
      if (estado) estado.contacto = true;
      if (res.statusCode === 200 && res.json && res.json.name) {
        if (estado) estado.frenado = false;
        return res.json;
      }
      if (res.statusCode !== 429) return null; // 404 es respuesta, no tropiezo
      if (estado) estado.frenado = true;
    } catch (_) { /* sin red: lo resuelve quien llama mirando estado.contacto */ }
  }
  console.log("[scryfall] sigue frenandonos tras esperar; se abandona:", q);
  return null;
}

// ¿Lo que volvió tiene algo que ver con lo que se preguntó?
function pareceLaMisma(recorte, nombre) {
  const n = plano(nombre);
  const palabras = plano(recorte).replace(/,/g, " ").split(/\s+/);
  for (const w of palabras) if (w.length >= 4 && n.indexOf(w) >= 0) return true;
  return false;
}

// Devuelve { carta, consulta, interpretado } o null. `interpretado` es la
// bandera honesta: la app adivinó, y quien la use debe enseñar qué adivinó.
function resolverCarta(crudo, set, maxIntentos, estado) {
  const st = estado || {};
  st.contacto = false;
  const q = normalizarNombre(crudo);
  if (q.length < 3) return null;
  const tope = maxIntentos || 6;
  const pal = q.split(" ");

  const intentos = [{ t: q, set: set || "", recorte: false }];
  // La edición pudo no ser una edición (o la carta no salió en ella)
  if (set) intentos.push({ t: q, set: "", recorte: false });
  for (const sep of [" - ", " – ", ": ", " | "]) {
    const i = q.indexOf(sep);
    if (i > 0) intentos.push({ t: q.slice(0, i).trim(), set: "", recorte: true });
  }
  for (let n = pal.length - 1; n >= 1; n--) intentos.push({ t: pal.slice(0, n).join(" "), set: "", recorte: true });
  for (let n = 1; n < pal.length; n++) intentos.push({ t: pal.slice(n).join(" "), set: "", recorte: true });

  const vistos = {};
  let usados = 0;
  for (const it of intentos) {
    const k = "k:" + plano(it.t) + "|" + it.set;
    if (!it.t || vistos[k] || it.t.length < 4) continue;
    vistos[k] = true;
    if (++usados > tope) break;
    const c = scryfallFuzzy(it.t, it.set, st);
    // Si la fuente nos está frenando, seguir podando palabras solo la mantiene
    // frenada más tiempo: se abandona y quien llama lo dice honestamente.
    if (st.frenado) break;
    if (!c) continue;
    if (it.recorte && !pareceLaMisma(it.t, c.name)) continue;
    return { carta: c, consulta: it.t, interpretado: !!it.recorte };
  }
  return null;
}

// Un foil no vale lo que el normal
function precioUSD(carta, foil) {
  const p = (carta && carta.prices) || {};
  return foil
    ? (parseFloat(p.usd_foil || p.usd_etched || p.usd || "0") || 0)
    : (parseFloat(p.usd || p.usd_foil || "0") || 0);
}

// Preguntar en español devuelve LA IMPRESIÓN EN ESPAÑOL, que casi nunca trae
// precio de TCGplayer — y lo mismo pasa con ediciones raras. La carta ya está
// identificada, así que se vuelve a pedir por su nombre en inglés, que trae la
// impresión de referencia. Sin esto "Anillo Solar" se reconocía como Sol Ring
// y aun así contestaba "sin precio listado", que es el peor de los dos mundos.
//
// Devuelve la carta que de verdad se cotizó, para que la pantalla enseñe esa
// edición y no la que se pidió.
function precioConRespaldo(carta, foil, estado) {
  const usd = precioUSD(carta, foil);
  if (usd > 0) return { usd: usd, carta: carta };
  const otra = scryfallFuzzy(carta.name, "", estado);
  if (otra && otra.id !== carta.id) {
    const usd2 = precioUSD(otra, foil);
    if (usd2 > 0) return { usd: usd2, carta: otra };
  }
  return { usd: 0, carta: carta };
}

// Login invertido: reconoce el código que el usuario manda por WhatsApp.
// Devuelve true si el mensaje confirmó un código pendiente de ESE número.
//
// Se busca por el remitente, nunca por lo que el texto diga: reenviarle a la
// app el código de otra persona no sirve de nada, porque el mensaje tendría
// que salir de su cuenta de WhatsApp.
function confirmarOtpEntrante(app, phone, texto) {
  if (!/^[0-9]{10}$/.test(String(phone || ""))) return false;

  // El mensaje trae más números que el código (el teléfono, una fecha). Se
  // parte en rachas de dígitos y solo cuentan las de largo 6 exacto — así un
  // "5512345670" no aporta un "777232" falso. Nada de lookbehind: el motor
  // de PocketBase no lo soporta.
  const candidatos = String(texto || "").split(/\D+/).filter((t) => t.length === 6);
  if (!candidatos.length) return false;

  // Solo el más reciente, igual que /otp/verificar: si valiera uno viejo, el
  // acceso se confirmaría contra un código que verificar ya no mira.
  const pendientes = app.findRecordsByFilter(
    "otps", "phone = {:p} && confirmado = false", "-created", 1, 0, { p: phone },
  ).filter(Boolean);
  if (!pendientes.length) return false;

  const otp = pendientes[0];
  if (parseDT(otp.getString("expires")).getTime() < Date.now()) return false;
  if (otp.getInt("intentos") >= 5) return false;

  for (const c of candidatos) {
    if (otp.getString("code_hash") === $security.sha256(c + phone)) {
      otp.set("confirmado", true);
      app.save(otp);
      return true;
    }
  }
  // Mandar códigos al tanteo desde el propio WhatsApp también se topa
  otp.set("intentos", otp.getInt("intentos") + 1);
  app.save(otp);
  return false;
}

// Borra una subasta y todo lo que cuelga de ella. El esquema no tiene
// cascadeDelete, así que el orden importa: lo que apunta a las órdenes antes
// que las órdenes, y las órdenes antes que la subasta. Devuelve el conteo de
// lo borrado para poder decirlo en pantalla y dejarlo en la caja negra.
function borrarSubastaConRastro(tx, a) {
  const n = { pujas: 0, ordenes: 0, payouts: 0, avisos: 0, eventos: 0 };

  const ordenes = tx.findRecordsByFilter("orders", "auction = {:a}", "", 500, 0, { a: a.id }).filter(Boolean);
  for (const o of ordenes) {
    for (const p of tx.findRecordsByFilter("payouts", "order = {:o}", "", 200, 0, { o: o.id }).filter(Boolean)) {
      tx.delete(p); n.payouts++;
    }
    for (const t of tx.findRecordsByFilter("tasks", "order = {:o}", "", 500, 0, { o: o.id }).filter(Boolean)) {
      tx.delete(t); n.avisos++;
    }
    for (const ev of tx.findRecordsByFilter("events", "order = {:o}", "", 500, 0, { o: o.id }).filter(Boolean)) {
      tx.delete(ev); n.eventos++;
    }
    tx.delete(o); n.ordenes++;
  }

  for (const b of tx.findRecordsByFilter("bids", "auction = {:a}", "", 1000, 0, { a: a.id }).filter(Boolean)) {
    tx.delete(b); n.pujas++;
  }
  for (const ev of tx.findRecordsByFilter("events", "auction = {:a}", "", 1000, 0, { a: a.id }).filter(Boolean)) {
    tx.delete(ev); n.eventos++;
  }
  // Un re-listado apunta aquí con relist_of; sin limpiarlo quedaría señalando
  // a una fila que ya no existe.
  for (const r of tx.findRecordsByFilter("auctions", "relist_of = {:a}", "", 200, 0, { a: a.id }).filter(Boolean)) {
    r.set("relist_of", "");
    tx.save(r);
  }

  tx.delete(a);
  return n;
}

function waLink(cfg, phone, texto) {
  const lada = cfg.getString("pais_lada") || "52";
  let url = `https://wa.me/${lada}${phone}`;
  if (texto) url += `?text=${encodeURIComponent(texto)}`;
  return url;
}

// El WhatsApp HUMANO: al que se le manda el comprobante de pago, la duda, el
// "ya lo dejé en la tienda".
//
// No es `soporte_phone`. Ese es el número de la Cloud API, y del otro lado no
// hay una app de WhatsApp que alguien abra: sirve para que la app mande avisos
// y para que el acceso funcione al revés (el usuario le manda su código y el
// webhook lo reconoce), pero mandarle una foto es hablarle a un buzón. Los dos
// números conviven a propósito y hacen cosas distintas.
//
// El de la tienda manda sobre el general, igual que la CLABE: quien compró en
// otra ciudad le escribe a quien le va a entregar.
function contactoPhone(cfg, zona) {
  const z = zona ? zona.getString("contacto_phone") : "";
  return String(z || cfg.getString("contacto_phone") || "").replace(/\D/g, "");
}

// ---------- reglas de dinero del plan ----------

// Comisión 8% sobre el remate; desglose interno 5% moderador / 3% tienda.
// El corte de cada tienda puede ser distinto: si la zona trae sus porcentajes,
// mandan ellos; si no, los generales de Config. Ojo — este desglose se
// CONGELA en la orden al crearla, así que un cambio de comisión no reescribe
// lo ya vendido.
function cortesZona(cfg, zona) {
  // Todo o nada: una zona con MEDIA configuración cobraba la suma de su corte
  // más el heredado, mientras el reglamento que el vendedor acepta anunciaba
  // otro número. Si a la tienda le falta cualquiera de los dos, mandan los
  // generales de Config.
  const zMod = zona ? zona.getFloat("com_moderador_pct") : 0;
  const zTienda = zona ? zona.getFloat("com_tienda_pct") : 0;
  if (zMod > 0 && zTienda > 0) {
    return { mod: zMod, tienda: zTienda, total: zMod + zTienda, propia: true };
  }
  const cMod = cfg.getFloat("corte_moderador_pct") || 5;
  const cTienda = cfg.getFloat("corte_tienda_pct") || 3;
  return { mod: cMod, tienda: cTienda, total: cfg.getFloat("comision_pct") || 8, propia: false };
}

function desglose(cfg, remate, zona) {
  const c = cortesZona(cfg, zona);
  const pctMod = c.mod;
  const pctTienda = c.tienda;
  const pct = c.total;
  const comision = round2(remate * pct / 100);
  const comMod = round2(remate * pctMod / 100);
  return {
    comision: comision,
    payout: round2(remate - comision),
    com_moderador: comMod,
    com_tienda: round2(comision - comMod), // el 3% absorbe el redondeo
    _pctTienda: pctTienda,
  };
}

// Garantía por impago (§3.5): 92% × min(remate, 65% × valor_referencia)
function garantiaMonto(cfg, remate, valorReferencia, zona) {
  const gPct = cfg.getFloat("garantia_pct") || 65;
  const cPct = cortesZona(cfg, zona).total; // la MISMA comisión que se cobra
  // Sin valor de referencia (se aprobó sin fijarlo) la referencia ES el remate:
  // lo que la comunidad pagó por el cartón. Sin este respaldo min(remate, 0)
  // daba CERO y el vendedor entregaba su carta a cambio de nada.
  const ref = (valorReferencia > 0) ? valorReferencia : remate;
  const base = Math.min(remate, ref * gPct / 100);
  return round2(base * (100 - cPct) / 100);
}

// ---------- el corte: cuánto lleva la tienda y cuánto el dueño ----------
//
// Dos fuentes que hay que sumar sin revolverlas:
//
//   · los payouts de venta, que la app calcula sola (el 5/3 se CONGELA en la
//     orden al crearla), separados por cómo pagó el comprador. Ese corte por
//     método no es cosmético: el efectivo está físicamente en la caja de la
//     tienda y el SPEI en la cuenta única, así que son dos bolsas distintas y
//     cuadrarlas juntas esconde justo el descuadre que uno anda buscando.
//
//   · los movimientos a mano (`cortes_mov`), que es donde vive lo que pasó
//     fuera de la app: lo que ya se le liquidó a la tienda, lo que el dueño ya
//     sacó, y las ventas de mostrador que también generan corte.
//
// El saldo de cada quien es la suma de su columna: lo generado en positivo,
// lo ya liquidado en negativo. Por eso `cortes_mov` guarda cantidades con
// signo — el saldo es una suma y no una resta entre tablas que se pueden
// desincronizar.
function cortesResumen(app, zf) {
  const bloque = () => ({ spei: 0, efectivo: 0, total: 0 });
  const out = {
    tienda: { cobrado: bloque(), por_liberar: bloque(), manual: 0, liquidado: 0, saldo: 0 },
    dueno: { cobrado: bloque(), por_liberar: bloque(), manual: 0, liquidado: 0, saldo: 0 },
  };

  // El método de pago vive en la orden, no en el payout. Se traen de un jalón
  // y se indexan: un findRecordById por payout convertía esta pantalla en
  // cientos de consultas.
  const metodo = {};
  for (const o of app.findRecordsByFilter("orders", yFiltro("id != ''", zf), "", 5000, 0).filter(Boolean)) {
    metodo[o.id] = o.getString("metodo") === "efectivo" ? "efectivo" : "spei";
  }

  for (const p of app.findRecordsByFilter("payouts", yFiltro("tipo = 'venta'", zf), "", 5000, 0).filter(Boolean)) {
    const via = metodo[relId(p, "order")] || "spei";
    const donde = p.getString("status") === "pagado" ? "cobrado" : "por_liberar";
    out.tienda[donde][via] += p.getFloat("com_tienda");
    out.dueno[donde][via] += p.getFloat("com_moderador");
  }

  try {
    for (const m of app.findRecordsByFilter("cortes_mov", yFiltro("id != ''", zf), "", 5000, 0).filter(Boolean)) {
      const t = m.getFloat("com_tienda");
      const d = m.getFloat("com_moderador");
      if (t >= 0) out.tienda.manual += t; else out.tienda.liquidado += -t;
      if (d >= 0) out.dueno.manual += d; else out.dueno.liquidado += -d;
    }
  } catch (_) { /* base sin la migración de cortes: el resto del libro sigue sirviendo */ }

  for (const parte of [out.tienda, out.dueno]) {
    for (const k of ["cobrado", "por_liberar"]) {
      parte[k].spei = round2(parte[k].spei);
      parte[k].efectivo = round2(parte[k].efectivo);
      parte[k].total = round2(parte[k].spei + parte[k].efectivo);
    }
    parte.manual = round2(parte.manual);
    parte.liquidado = round2(parte.liquidado);
    // Lo que de verdad falta repartir: lo ya cobrado (el dinero existe) más lo
    // de fuera de la app, menos lo que ya se entregó. Lo "por liberar" no
    // entra: es de ventas que todavía no se cierran.
    parte.saldo = round2(parte.cobrado.total + parte.manual - parte.liquidado);
  }
  return out;
}

// El texto del corte del día. Vive aquí y no dentro del cron para que el
// botón "mándamelo ahora" del panel produzca EXACTAMENTE el mismo mensaje que
// llega a las 21:00 — si no, el que se prueba nunca es el que se manda.
// Devuelve { texto, params }: el texto para la pantalla y el modo manual, y
// los parámetros PLANOS (sin saltos de línea, que Meta rechaza) por si el
// mapeo tiene la plantilla `resumen_diario` — como texto libre solo llega si
// el dueño le escribió al negocio en las últimas 24 h (131047).
function resumenDiarioTexto(app, cfg, ahora) {
  const hoy = ahora || new Date();
  const dia = diaMX(hoy);
  const ini = new Date(`${dia}T00:00:00.000Z`).getTime() - MX_OFFSET_MS;
  const desde = toPB(new Date(ini));
  const hasta = toPB(new Date(ini + 24 * 3600 * 1000));
  const suma = (arr, f) => arr.reduce((s, r) => s + f(r), 0);

  const cobradas = app.findRecordsByFilter(
    "orders", "pagada_at >= {:a} && pagada_at < {:b}", "", 500, 0, { a: desde, b: hasta },
  ).filter(Boolean);

  const pendientes = app.findRecordsByFilter(
    "payouts", "status = 'pendiente' && tipo = 'venta'", "created", 200, 0,
  ).filter(Boolean);

  // Ocho renglones y el resto contado: un WhatsApp con cuarenta líneas no se
  // lee, y lo que hace falta para pagar cabe en el panel.
  const TOPE = 8;
  const lineas = [];
  for (const p of pendientes.slice(0, TOPE)) {
    let alias = "vendedor", numero = "s/n", titulo = "";
    try { alias = app.findRecordById("users", relId(p, "beneficiario")).getString("alias") || alias; }
    catch (_) { /* cuenta borrada */ }
    try {
      const o = app.findRecordById("orders", relId(p, "order"));
      const a = app.findRecordById("auctions", relId(o, "auction"));
      numero = numStr(a);
      titulo = a.getString("titulo");
    } catch (_) { /* orden o subasta borrada */ }
    lineas.push({ numero: numero, titulo: titulo, alias: alias, monto: p.getFloat("monto") });
  }

  const otros = app.findRecordsByFilter("payouts", "status = 'pendiente'", "", 500, 0).filter(Boolean);
  const cortes = cortesResumen(app, "");
  const proximas = app.findRecordsByFilter(
    "auctions", "status = 'activa' && ends_at <= {:b}", "", 200, 0,
    { b: toPB(new Date(hoy.getTime() + 24 * 3600 * 1000)) },
  ).filter(Boolean);

  const r = {
    dia: fmtFechaCortaMX(new Date(ini)).split(" ")[0],
    cobrado: suma(cobradas, (o) => o.getInt("monto_final")),
    cobrado_n: cobradas.length,
    cobrado_spei: suma(cobradas.filter((o) => o.getString("metodo") !== "efectivo"), (o) => o.getInt("monto_final")),
    cobrado_efectivo: suma(cobradas.filter((o) => o.getString("metodo") === "efectivo"), (o) => o.getInt("monto_final")),
    por_pagar: lineas,
    por_pagar_total: suma(pendientes, (p) => p.getFloat("monto")),
    por_pagar_mas: Math.max(0, pendientes.length - TOPE),
    garantias: suma(otros.filter((p) => p.getString("tipo") === "garantia"), (p) => p.getFloat("monto")),
    reembolsos: suma(otros.filter((p) => p.getString("tipo") === "reembolso"), (p) => p.getFloat("monto")),
    saldo_tienda: cortes.tienda.saldo,
    saldo_dueno: cortes.dueno.saldo,
    cierran_hoy: proximas.length ? String(proximas.length) : "",
  };
  return { texto: msgs.resumenDiario(cfg, r), params: tparams.resumen_diario(r) };
}

// A quién va el corte: a los teléfonos del root. El corte ES suyo — el Red
// Rabbit opera la tienda, pero no reparte. Sin duplicar si tiene dos cuentas
// con el mismo número.
function mandarResumen(app, cfg, res) {
  // El número de la Cloud API NO recibe: mandarse a sí mismo es error #100 de
  // Meta, siempre. Una de las cuentas root usa justo ese número, y la primera
  // noche del resumen se estrelló contra esto.
  const propio = String(cfg.getString("soporte_phone") || "").replace(/\D/g, "");
  const vistos = {};
  let n = 0;
  for (const r of app.findRecordsByFilter("users", "rol = 'root'", "", 10, 0).filter(Boolean)) {
    const tel = r.getString("phone");
    if (!tel || vistos[tel] || tel === propio) continue;
    vistos[tel] = true;
    enqueueWhatsApp(app, {
      phone: tel, plantilla: "resumen_diario",
      texto: res.texto, params: res.params, user: r.id,
    });
    n++;
  }
  return n;
}

// ---------- código de recolección ----------

function genCodigo(app) {
  for (let i = 0; i < 50; i++) {
    const code = $security.randomStringWithAlphabet(6, "0123456789");
    const dup = app.findRecordsByFilter("orders", "codigo_recoleccion = {:c}", "", 1, 0, { c: code });
    if (!dup.length) return code;
  }
  throw new Error("no se pudo generar código único");
}

// ---------- formato del anuncio (§3.1, carácter por carácter) ----------

function textoFormato(cfg, a) {
  const num = String(a.getInt("numero")).padStart(3, "0");
  const ends = parseDT(a.getString("ends_at"));
  // El enlace lleva el id, no el número: con varias tiendas cada una tiene su
  // propia serie y "/s/001" apuntaba a la #001 de la tienda de casa. El
  // anuncio sigue diciendo #NNN, que es lo que la gente lee.
  const url = linkSubasta(cfg, a);
  return (
    `🔥 SUBASTA #${num} — ${a.getString("titulo")}\n` +
    `\n` +
    `Fecha y hora de término: ${fmtFechaMX(ends)}\n` +
    `\n` +
    `• Monto de Inicio de subasta: ${a.getInt("monto_inicio")} pesos\n` +
    `• Monto mínimo de puja : ${a.getInt("incremento")} pesos\n` +
    `• Estado: ${a.getString("estado_carta")}\n` +
    `\n` +
    `📷 Fotos y pujas: ${url}`
  );
}

// ---------- validación del formulario de subasta ----------

function validarFechasSubasta(record) {
  const ends = parseDT(record.getString("ends_at"));
  if (!ends || isNaN(ends.getTime())) {
    throw new BadRequestError("Falta la fecha y hora de término.");
  }
  const now = Date.now();
  if (ends.getTime() < now + 60 * 60 * 1000) {
    throw new BadRequestError("La fecha de término debe ser al menos 1 hora en el futuro.");
  }
  if (ends.getTime() > now + 60 * 24 * 3600 * 1000) {
    throw new BadRequestError("La fecha de término no puede pasar de 60 días.");
  }
}

// Campos de config editables desde el panel (next_numero y pausa tienen flujo propio)
const CONFIG_EDITABLE = [
  "nombre_app", "dev_mode", "whatsapp_mode", "wa_token", "wa_phone_id", "wa_verify_token", "wa_app_secret",
  "wa_templates", "wa_manual", "otp_global_10min", "login_invertido", "tipo_cambio_usd",
  "resumen_diario",
  "soporte_phone", "contacto_phone", "canal_url", "clabe_pago", "cuenta_pago", "banco_pago", "titular_pago",
  "horario_red_rabbit", "base_url", "pais_lada",
  "antisnipe_ventana", "antisnipe_extension", "antisnipe_tope",
  "plazo_carton_dias", "plazo_pago_dias", "prorroga_dias", "prorroga_max_dias",
  "recoleccion_dias", "oferta_2do_horas", "comision_pct", "garantia_pct",
  "corte_moderador_pct", "corte_tienda_pct", "suspension_dias", "strikes_ban",
  "cancelacion_horas",
];

// ---------- zonas (multi-tienda, plan.md §15) ----------
//
// Cada subasta pertenece a una zona, y la orden y el payout la heredan. Lo que
// la zona decide HOY es dónde se entrega y en qué horario — el dinero y los
// plazos siguen saliendo de Config hasta la fase 4, porque dos fuentes de
// verdad para el dinero es exactamente lo que no se hace a medias.
//
// Todo cae con gracia: sin zona (registros viejos, o una zona borrada) se usa
// la zona por defecto, y si tampoco hay, lo que dice Config. Nadie ve un error
// por esto: quien está pujando no tiene por qué enterarse de nuestras fases.
function zonaPorDefecto(app) {
  try {
    // findRecordsByFilter, no findFirstRecordByFilter: el tercer argumento de
    // aquella son los PARÁMETROS del filtro, no el orden — y aquí el orden
    // importa, porque es el que decide cuál zona es "la de casa".
    const z = app.findRecordsByFilter("zonas", "activa = true", "+orden", 1, 0).filter(Boolean);
    return z.length ? z[0] : null;
  } catch (_) { return null; }
}

// Acepta una subasta, una orden o un payout: todos llevan el campo `zona`.
function zonaDe(app, rec) {
  try {
    const id = relId(rec, "zona");
    if (id) return app.findRecordById("zonas", id);
  } catch (_) { /* zona borrada: cae a la de por defecto */ }
  return zonaPorDefecto(app);
}

// El id de un campo RELACIÓN. No basta getString(): según cómo se declaró el
// campo, PocketBase puede guardarlo como lista y devolver "" — visto con la
// colección `aceptaciones`, cuyos registros tenían la zona correcta en la base
// pero llegaban vacíos al leerlos desde el hook.
function relId(rec, campo) {
  if (!rec) return "";
  try {
    const sl = rec.getStringSlice(campo);
    if (sl && sl.length) return String(sl[0]);
  } catch (_) { /* no es lista: se prueba como texto */ }
  try { return rec.getString(campo) || ""; } catch (_) { return ""; }
}

// ¿Este usuario administra esta zona? El root, todas. Un moderador, solo las
// que tenga marcadas en su perfil. Cualquier otro, ninguna — pero ojo con lo
// que eso significa abajo, en exigirZona.
function puedeZona(user, zonaId) {
  if (!user) return false;
  if (esRoot(user)) return true;
  if (user.getString("rol") !== "moderador") return false;
  if (!zonaId) return true; // recurso sin zona (legado): no se le niega a nadie
  const suyas = user.getStringSlice("zonas_moderadas") || [];
  for (const z of suyas) if (z === zonaId) return true;
  return false;
}

// Plazos de la tienda: los suyos si los definió, si no los generales.
function plazoZona(cfg, zona, campoZona, campoCfg, pordefecto) {
  const v = zona ? zona.getInt(campoZona) : 0;
  return v || cfg.getInt(campoCfg) || pordefecto;
}

// ---------- validación de una tienda (zona) ----------
//
// Un corte va COMPLETO o no va: con medio configurar, la app cobraba una cifra,
// el reglamento que el vendedor acepta anunciaba otra y la garantía usaba una
// tercera. Sin los dos porcentajes, la tienda hereda el 5/3 general.
function validarZona(rec) {
  const mod = rec.getFloat("com_moderador_pct") || 0;
  const tienda = rec.getFloat("com_tienda_pct") || 0;
  if ((mod > 0) !== (tienda > 0)) {
    throw new BadRequestError(
      "El corte de la tienda va completo o no va: pon los DOS porcentajes " +
      "(moderación y tienda) o deja los dos vacíos para usar el 5/3 general.");
  }
  if (mod + tienda > 50) {
    throw new BadRequestError("Ese corte suma más del 50 %: revísalo.");
  }
}

// ---------- aceptación del reglamento de cada zona (fase 3) ----------
//
// Cada tienda tiene sus reglas: comisión, plazos y dónde se entrega. Aceptar
// las de Cuernavaca no dice nada sobre las de otra, así que la primera vez que
// alguien puja o subasta en una zona nueva tiene que leerlas y aceptarlas.
function versionZona(zona) {
  return (zona && zona.getString("reglas_version")) || REGLAS_VERSION;
}

function aceptoZona(app, userId, zona) {
  if (!zona) return true; // sin zona no hay reglamento que aceptar
  try {
    const hay = app.findRecordsByFilter(
      "aceptaciones", "user = {:u} && zona = {:z} && version = {:v}", "", 1, 0,
      { u: userId, z: zona.id, v: versionZona(zona) },
    ).filter(Boolean);
    return hay.length > 0;
  } catch (_) {
    return false;
  }
}

// Corta la operación con un 428 que el frontend reconoce para enseñar el
// reglamento de esa tienda y volver a intentar. No es un error del usuario:
// es un paso que le falta.
function exigirAceptacionZona(app, user, zona) {
  if (!user || !zona) return;
  if (aceptoZona(app, user.id, zona)) return;
  // El 428 ("falta un requisito previo") ES el mensaje: no se le cuelgan datos
  // porque PocketBase reescribe el `data` de un ApiError como si fueran
  // errores de validación por campo — `requiere_aceptar: true` llega al
  // cliente convertido en {code:"validation_invalid_value"}, y el id de la
  // zona se pierde. El frontend ya sabe en qué subasta está: de ahí saca la
  // zona. Verificado contra el binario, no deducido.
  throw new ApiError(428, `Antes de operar en ${zona.getString("nombre")} tienes que aceptar el reglamento de esa tienda.`);
}

// Fragmento de filtro para las consultas de moderación que barren tablas (el
// libro, las liquidaciones): devuelve "" para el root —que ve todo— y una
// condición por zona para el moderador. Los ids salen de la propia base y
// además se saneen: nada de armar filtros con texto de fuera.
function filtroZonas(user, campo) {
  campo = campo || "zona";
  if (!user || esRoot(user)) return "";
  if (user.getString("rol") !== "moderador") return "";
  const suyas = (user.getStringSlice("zonas_moderadas") || [])
    .filter((z) => /^[a-zA-Z0-9]+$/.test(z));
  if (!suyas.length) return `${campo} = "sin-zonas"`; // no administra nada
  return "(" + suyas.map((z) => `${campo} = "${z}"`).join(" || ") + ")";
}

// Junta dos fragmentos de filtro con && (ignorando los vacíos)
function yFiltro(a, b) {
  if (!a) return b || "";
  if (!b) return a;
  return `(${a}) && ${b}`;
}

// Candado para las rutas de MODERACIÓN: un moderador no toca lo que no es de
// su tienda. A los usuarios normales no les aplica — a ellos los filtra ser
// el comprador o el vendedor, y un moderador de Cuernavaca que COMPRA en otra
// zona debe poder pagar su propia orden como cualquier hijo de vecino.
function exigirZona(user, rec) {
  if (!user || esRoot(user)) return;
  if (user.getString("rol") !== "moderador") return;
  const z = relId(rec, "zona");
  if (!z) return;
  if (!puedeZona(user, z)) {
    throw new ForbiddenError("Eso pertenece a otra zona; no la administras.");
  }
}

// El nombre del lugar donde se entrega ("Red Rabbit")
function lugar(app, rec) {
  const z = zonaDe(app, rec);
  return (z && z.getString("tienda")) || "el punto de entrega";
}

// Su horario, con el de Config como último recurso
function horarioLugar(app, rec, cfg) {
  const z = zonaDe(app, rec);
  const h = z && z.getString("horario");
  return h || (cfg && cfg.getString("horario_red_rabbit")) || "horario publicado";
}

// ---------- validación de usuarios ----------

// Devuelve un string con el motivo si el usuario NO puede operar, o null si sí.
function bloqueoUsuario(user) {
  if (!user) return "necesitas iniciar sesión";
  if (user.getString("estado") === "ban") return "esta cuenta está suspendida definitivamente";
  const susp = user.getString("suspendido_hasta");
  if (susp) {
    const hasta = parseDT(susp);
    if (hasta.getTime() > Date.now()) {
      return `cuenta suspendida hasta el ${fmtFechaMX(hasta)}`;
    }
  } else if (user.getString("estado") === "suspendido") {
    // suspensión manual sin fecha: bloqueada hasta que moderación la levante
    return "cuenta suspendida por moderación";
  }
  return null;
}

// Alias que nadie puede tomar (suplantación de la moderación / la tienda)
const ALIAS_RESERVADOS = [
  "link", "francisco", "moderacion", "moderación",
  "moderador", "moderadora", "admin", "administrador", "soporte",
  "red rabbit", "redrabbit", "subastas", "oficial",
];
function esAliasReservado(alias) {
  const quitar = /[̀-ͯ]/g;
  const plano = String(alias || "").toLowerCase().normalize("NFD").replace(quitar, "").trim();
  return ALIAS_RESERVADOS.some((r) => {
    const rr = r.normalize("NFD").replace(quitar, "");
    return plano === rr || plano.startsWith(rr + " ") || plano.endsWith(" " + rr);
  });
}

// Dos niveles: "moderador" (Red Rabbit: la operación diaria) y "root" (el
// dueño: además roles, teléfonos, Config, pausa y borrados). esModerador
// acepta ambos — todo lo operativo pregunta esto; lo sensible pide esRoot.
function esModerador(user) {
  if (!user) return false;
  const rol = user.getString("rol");
  return rol === "moderador" || rol === "root";
}
function esRoot(user) {
  return !!user && user.getString("rol") === "root";
}

// Cómo pagó, en cristiano. Va en el aviso del código de recolección: ese
// mensaje es el comprobante que le queda al comprador en el chat, y sin el
// método no sirve para aclarar después "yo te pagué en efectivo" / "yo te
// transferí". La orden ya trae el método porque marcarPagada lo guarda antes
// de encolar el aviso.
function comoPago(o) {
  const m = o.getString("metodo");
  if (m === "efectivo") return "en efectivo";
  if (m === "spei") return "por transferencia (SPEI)";
  return ""; // órdenes viejas sin método: mejor callar que inventar
}

// ---------- instrucciones de pago ----------

function instruccionesPago(cfg, o) {
  const monto = fmtMoney(o.getInt("monto_final"));
  const deadline = parseDT(o.getString("pay_deadline"));
  const lineas = [
    `Tienes hasta el ${fmtFechaMX(deadline)} para pagar ${monto}. Dos formas:`,
    ``,
    `1) SPEI a la cuenta única:`,
  ];
  // La cuenta que recibe es la de la tienda donde se compró (fase 4): mandar
  // el dinero a la cuenta equivocada es de los errores que más duelen.
  const zPago = zonaDe($app, o);
  const dato = (campo) => (zPago && zPago.getString(campo)) || cfg.getString(campo);
  if (dato("clabe_pago")) {
    lineas.push(`   CLABE (cualquier banco): ${dato("clabe_pago")}`);
    if (dato("cuenta_pago") && dato("banco_pago")) {
      lineas.push(`   ¿Tienes ${dato("banco_pago")}? Es más rápido a la cuenta: ${dato("cuenta_pago")}`);
    }
    if (dato("banco_pago")) lineas.push(`   Banco: ${dato("banco_pago")}`);
    if (dato("titular_pago")) lineas.push(`   Titular: ${dato("titular_pago")}`);
  } else {
    lineas.push(`   (la moderación te comparte la CLABE por este chat)`);
  }
  lineas.push(`   Monto EXACTO: ${monto}. Tu pago se confirma al verse reflejado.`);
  lineas.push(``);
  lineas.push(`2) Efectivo en ${lugar($app, o)} (${horarioLugar($app, o, cfg)}).`);
  lineas.push(``);
  // A dónde mandar el comprobante. Sin esta línea la gente se lo mandaba al
  // número de la Cloud API —el único que conocen, porque es del que reciben
  // los avisos— y ahí no hay nadie del otro lado.
  const tel = contactoPhone(cfg, zPago);
  if (tel) {
    lineas.push(`📩 Cuando pagues, manda tu comprobante por WhatsApp a ${waLink(cfg, tel)}`);
    lineas.push(``);
  }
  lineas.push(`Al confirmarse tu pago recibirás tu código de recolección. Sin código no hay entrega.`);
  return lineas.join("\n");
}

// ---------- plantillas de mensajes (estrictamente transaccionales, §5) ----------

const msgs = {
  otp(code) {
    return `${code} es tu código de verificación de Subastas Locales de Cartón. Expira en 10 minutos.`;
  },
  // Login invertido: este es el texto que manda EL USUARIO desde su WhatsApp.
  // El webhook busca los 6 dígitos, así que el resto de la frase puede cambiar
  // sin romper nada; lo único intocable es que el código venga en el texto.
  otpEntrante(code) {
    return `Mi código de acceso a Subastas de Cartón es ${code}`;
  },
  ganaste(cfg, o, a) {
    return `¡Ganaste la subasta #${numStr(a)} — ${a.getString("titulo")} por ${fmtMoney(o.getInt("monto_final"))}! ` +
      `El reloj de pago (7 días) inicia cuando el vendedor entregue el cartón en ${lugar($app, o)}; te avisaremos por aquí. ` +
      `Sigue tu orden en ${baseURL(cfg)}/cuenta.html`;
  },
  cartonVendido(cfg, o, a) {
    const dl = parseDT(o.getString("carton_deadline"));
    return `Tu subasta #${numStr(a)} — ${a.getString("titulo")} se vendió en ${fmtMoney(o.getInt("monto_final"))}. ` +
      `Lleva el cartón a ${lugar($app, o)} antes del ${fmtFechaMX(dl)} para activar el cobro. ` +
      `Recibirás ${fmtMoney(o.getFloat("payout_vendedor"))} cuando se entregue al comprador.`;
  },
  sinVenta(cfg, a) {
    return `Tu subasta #${numStr(a)} — ${a.getString("titulo")} cerró sin pujas. Puedes re-listarla desde tu cuenta: ${baseURL(cfg)}/cuenta.html`;
  },
  cartonRecibidoPaga(cfg, o, a) {
    return `El cartón de tu compra #${numStr(a)} — ${a.getString("titulo")} ya está en ${lugar($app, o)}. ` +
      `Inicia tu plazo de pago.\n\n${instruccionesPago(cfg, o)}`;
  },
  recordatorioPago(cfg, o, a, restante) {
    return `Recordatorio: tu pago de ${fmtMoney(o.getInt("monto_final"))} por #${numStr(a)} — ${a.getString("titulo")} ` +
      `vence ${restante}. Si vienes retrasado, avisa ANTES de que venza para pedir prórroga (desde tu cuenta o por este chat).\n\n` +
      `${instruccionesPago(cfg, o)}`;
  },
  recordatorioCartonVendedor(cfg, o, a) {
    const dl = parseDT(o.getString("carton_deadline"));
    return `Recordatorio: falta que lleves el cartón de #${numStr(a)} — ${a.getString("titulo")} a ${lugar($app, o)}. ` +
      `Tienes hasta el ${fmtFechaMX(dl)}; si no llega, la venta se cancela y recibirás un strike de vendedor.`;
  },
  pagoConfirmadoCodigo(cfg, o, a) {
    const via = comoPago(o);
    return `¡Pago confirmado! 🎉 Recibimos tus ${fmtMoney(o.getInt("monto_final"))}${via ? " " + via : ""} ` +
      `por #${numStr(a)} — ${a.getString("titulo")}.\n\n` +
      `Tu código de recolección es:\n\n${o.getString("codigo_recoleccion")}\n\n` +
      `Preséntalo en ${lugar($app, o)} (${horarioLugar($app, o, cfg)}) para recoger tu cartón. ` +
      `También lo tienes con QR en ${baseURL(cfg)}/cuenta.html`;
  },
  prorrogaOtorgada(cfg, o, a) {
    const dl = parseDT(o.getString("pay_deadline"));
    return `Prórroga registrada para #${numStr(a)} — ${a.getString("titulo")}: tu nuevo límite de pago es el ${fmtFechaMX(dl)}.`;
  },
  impagoComprador(cfg, o, a) {
    return `Tu plazo de pago por #${numStr(a)} — ${a.getString("titulo")} venció sin pago ni aviso. ` +
      `Conforme al reglamento: suspensión de 1 mes y 1 strike (al 3.º, la suspensión es definitiva).`;
  },
  impagoElige(cfg, o, a, montoGarantia) {
    return `El ganador de tu subasta #${numStr(a)} — ${a.getString("titulo")} no pagó. Entra a tu cuenta (${baseURL(cfg)}/cuenta.html) para acordar la salida:\n` +
      `a) Pedir la garantía de ${fmtMoney(montoGarantia)} — la cubre voluntariamente quien se quede el cartón; la moderación busca interesado, o\n` +
      `b) Cancelar y quedar libre de re-subastarlo.`;
  },
  segundaOportunidad(cfg, o, a, link) {
    return `Actualización de la subasta #${numStr(a)} — ${a.getString("titulo")}: el primer lugar canceló. ` +
      `El lote te corresponde por ${fmtMoney(o.getInt("oferta_monto"))} (tu última puja). ` +
      `Confirma en las próximas 24 horas: ${link}`;
  },
  cancelacionVendedor(cfg, o, a) {
    return `La compra #${numStr(a)} — ${a.getString("titulo")} se canceló porque el cartón no llegó a ${lugar($app, o)} en el plazo. ` +
      `No recibes ningún strike. Disculpa las molestias.`;
  },
  strikeVendedor(cfg, o, a) {
    return `Tu venta #${numStr(a)} — ${a.getString("titulo")} se canceló porque el cartón no llegó a ${lugar($app, o)} en 7 días. ` +
      `Recibes un strike de vendedor; al segundo, tus siguientes subastas deberán depositar el cartón antes de publicarse.`;
  },
  payoutLiberado(cfg, o, a, monto) {
    return `Entrega completada ✅ Tu pago por #${numStr(a)} — ${a.getString("titulo")} está liberado: ${fmtMoney(monto)}. ` +
      `La moderación te lo transfiere a tu CLABE registrada (o recógelo en efectivo en ${lugar($app, o)}).`;
  },
  reembolso(cfg, o, a) {
    return `Sobre tu compra #${numStr(a)} — ${a.getString("titulo")}: procede el reembolso completo de ${fmtMoney(o.getInt("monto_final"))}. ` +
      `La moderación te contacta por este chat para transferírtelo.`;
  },
  recordatorioRecoleccion(cfg, o, a) {
    const dl = parseDT(o.getString("recoleccion_deadline"));
    return `Tu cartón de #${numStr(a)} — ${a.getString("titulo")} sigue esperándote en ${lugar($app, o)} ` +
      `(${horarioLugar($app, o, cfg)}). Código: ${o.getString("codigo_recoleccion")}. ` +
      `Recógelo antes del ${fmtFechaMX(dl)}; después queda en resguardo y el pago al vendedor se libera.`;
  },
  ultimoAvisoResguardo(cfg, o, a) {
    const dl = parseDT(o.getString("recoleccion_deadline"));
    return `ÚLTIMO AVISO: mañana ${fmtFechaCortaMX(dl)} vence el plazo de recolección de #${numStr(a)} — ${a.getString("titulo")}. ` +
      `Si no lo recoges, el pago al vendedor se libera y tu cartón queda en resguardo en ${lugar($app, o)} (sin fecha límite para pasar por él). ` +
      `Código: ${o.getString("codigo_recoleccion")}.`;
  },
  resguardo(cfg, o, a) {
    return `Tu cartón de #${numStr(a)} — ${a.getString("titulo")} lleva 30 días pagado sin recogerse. ` +
      `El pago al vendedor se libera y tu cartón queda en resguardo en ${lugar($app, o)} — pasa por él cuando puedas.`;
  },
  teSuperaron(cfg, o_null, a, montoNuevo) {
    const num = numStr(a);
    return `Te superaron en la subasta #${num} — ${a.getString("titulo")}: la puja va en ${fmtMoney(montoNuevo)}. ` +
      `Si la quieres, contraoferta antes del cierre: ${linkSubasta(cfg, a)}`;
  },
  pujaAnulada(cfg, b, a, motivo) {
    return `La moderación anuló tu puja de ${fmtMoney(b.getInt("monto"))} en #${numStr(a)} — ${a.getString("titulo")}. ` +
      `Motivo: ${motivo}. Puedes volver a pujar si fue un error de dedo.`;
  },
  subastaAprobada(cfg, a) {
    return `Tu subasta quedó publicada como #${numStr(a)} — ${a.getString("titulo")} 🎉 ` +
      `Cierra el ${fmtFechaMX(parseDT(a.getString("ends_at")))}. Síguela en ${linkSubasta(cfg, a)}`;
  },
  subastaRegresada(cfg, a, nota) {
    return `Tu subasta "${a.getString("titulo")}" fue regresada por moderación para corregir: ${nota}. ` +
      `Edítala y reenvíala desde tu cuenta: ${baseURL(cfg)}/cuenta.html#ventas`;
  },
  codigoAnulado(cfg, o, a) {
    return `Corrección de la moderación sobre #${numStr(a)} — ${a.getString("titulo")}: tu código de recolección ` +
      `quedó ANULADO y tu orden volvió a "pendiente de pago". Si ya pagaste, en cuanto se confirme recibirás un código nuevo. Disculpa el enredo.`;
  },
  pausa(cfg, texto, reapertura) {
    let m = `Aviso: la operación de subastas está en pausa temporal. Todos los plazos activos se extienden automáticamente — nadie pierde su compra ni recibe strikes por esta pausa.`;
    if (reapertura) m += ` Reapertura: ${fmtFechaMX(reapertura)}.`;
    if (texto) m += `\n\n${texto}`;
    return m;
  },
  reapertura(cfg) {
    return `La operación de subastas se reanudó. Tus plazos se recorrieron por el tiempo pausado — revisa tus fechas nuevas en ${baseURL(cfg)}/cuenta.html`;
  },
  // El corte del día, para el dueño. Es el único mensaje de la app que no le
  // habla a un miembro: le habla a quien tiene que sacar la chequera. Por eso
  // dice a QUIÉN, CUÁNTO y POR QUÉ subasta — un total suelto no se puede pagar.
  //
  // Va sin teléfonos: se le paga a la gente por CLABE desde el panel, y este
  // texto viaja por WhatsApp. Que lleve el alias y el número de subasta basta
  // para encontrar la orden.
  resumenDiario(cfg, r) {
    const l = [`📊 Corte del ${r.dia}`, ``];

    if (r.cobrado_n) {
      l.push(`💵 Cobrado hoy: ${fmtMoney(r.cobrado)} en ${r.cobrado_n} ${r.cobrado_n === 1 ? "orden" : "órdenes"}` +
        ` — 🏦 ${fmtMoney(r.cobrado_spei)} SPEI · 💵 ${fmtMoney(r.cobrado_efectivo)} efectivo`);
    } else {
      l.push(`💵 Hoy no se cobró nada.`);
    }

    if (r.por_pagar && r.por_pagar.length) {
      l.push(``);
      l.push(`📤 Por pagar a vendedores (${r.por_pagar.length}) — ${fmtMoney(r.por_pagar_total)}:`);
      for (const p of r.por_pagar) l.push(`• #${p.numero} ${p.titulo} → ${p.alias}: ${fmtMoney(p.monto)}`);
      if (r.por_pagar_mas > 0) l.push(`…y ${r.por_pagar_mas} más en el panel.`);
    } else {
      l.push(``);
      l.push(`📤 Nada pendiente de pagarle a vendedores.`);
    }

    if (r.garantias > 0) l.push(`🛡️ Garantías pendientes: ${fmtMoney(r.garantias)}`);
    if (r.reembolsos > 0) l.push(`↩️ Reembolsos pendientes: ${fmtMoney(r.reembolsos)}`);

    l.push(``);
    l.push(`🏪 Corte de la tienda sin liquidar: ${fmtMoney(r.saldo_tienda)}`);
    l.push(`👑 Lo tuyo sin sacar: ${fmtMoney(r.saldo_dueno)}`);

    if (r.cierran_hoy) l.push(``, `⏰ Cierran en las próximas 24 h: ${r.cierran_hoy}`);

    l.push(``);
    l.push(`${baseURL(cfg)}/mod.html`);
    return l.join("\n");
  },
};

function numStr(a) {
  const n = a.getInt("numero");
  return n > 0 ? String(n).padStart(3, "0") : "s/n";
}

// ---------- parámetros para plantillas de Meta (modo API, §5) ----------
// Cuando config.wa_templates mapea una plantilla a un template aprobado en
// Meta, el worker envía type:"template" con ESTOS parámetros en orden. Los
// cuerpos recomendados (con {{1}}, {{2}}…) están en DEPLOY.md §6; deben
// coincidir en número y orden con lo que se devuelve aquí.
function lote(a) {
  return `#${numStr(a)} — ${a.getString("titulo")}`;
}
const tparams = {
  otp(code) { return [code]; },
  ganaste_subasta(cfg, o, a) { return [lote(a), fmtMoney(o.getInt("monto_final"))]; },
  carton_vendido(cfg, o, a) {
    return [lote(a), fmtMoney(o.getInt("monto_final")),
      fmtFechaMX(parseDT(o.getString("carton_deadline"))), fmtMoney(o.getFloat("payout_vendedor"))];
  },
  carton_recibido_paga(cfg, o, a) {
    return [lote(a), fmtMoney(o.getInt("monto_final")), fmtFechaMX(parseDT(o.getString("pay_deadline")))];
  },
  recordatorio_pago(cfg, o, a, restante) {
    return [fmtMoney(o.getInt("monto_final")), lote(a), restante];
  },
  recordatorio_carton(cfg, o, a) {
    return [lote(a), fmtFechaMX(parseDT(o.getString("carton_deadline")))];
  },
  // 3 params desde el 15/ago/2026 (antes 2): el dueño pidió que el aviso
  // diga cómo se pagó. Si algún día se desmarca de "los mando yo" y se mapea,
  // la plantilla de Meta tiene que llevar YA el {{2}} del método, o el envío
  // rebota por número de parámetros.
  pago_confirmado_codigo(cfg, o, a) {
    return [lote(a), comoPago(o) || "recibido", o.getString("codigo_recoleccion")];
  },
  prorroga_otorgada(cfg, o, a) {
    return [lote(a), fmtFechaMX(parseDT(o.getString("pay_deadline")))];
  },
  impago_comprador(cfg, o, a) { return [lote(a)]; },
  aviso_impago_elige(cfg, o, a, montoGarantia) { return [lote(a), fmtMoney(montoGarantia)]; },
  segunda_oportunidad(cfg, o, a, link) {
    return [lote(a), fmtMoney(o.getInt("oferta_monto")), link];
  },
  te_superaron(cfg, a, montoNuevo) {
    return [lote(a), fmtMoney(montoNuevo)];
  },
  subasta_aprobada(cfg, a) {
    return [lote(a), fmtFechaMX(parseDT(a.getString("ends_at")))];
  },
  subasta_regresada(cfg, a, nota) {
    return [a.getString("titulo"), String(nota).slice(0, 200)];
  },
  payout_liberado(cfg, o, a, monto) { return [lote(a), fmtMoney(monto)]; },
  sin_venta(a, motivoCorto) { return [lote(a), motivoCorto]; },
  // Los dos del cartón que no llegó: los manda el CRON a cualquier hora, así
  // que sin plantilla morían con 131047 (visto en producción el 11/ago/2026).
  // La tienda viaja como parámetro por el multi-tienda.
  cancelacion_vendedor(cfg, o, a) { return [lote(a), lugar($app, o)]; },
  strike_vendedor(cfg, o, a) { return [lote(a), lugar($app, o)]; },
  // Va PLANO a propósito: Meta rechaza parámetros con saltos de línea, así que
  // la plantilla lleva el resumen comprimido y el detalle vive en el panel.
  resumen_diario(r) {
    return [
      r.dia,
      r.cobrado_n ? `${fmtMoney(r.cobrado)} en ${r.cobrado_n} ${r.cobrado_n === 1 ? "orden" : "órdenes"}` : "nada",
      fmtMoney(r.por_pagar_total),
      fmtMoney(r.saldo_tienda),
      fmtMoney(r.saldo_dueno),
    ];
  },
};

module.exports = {
  validarZona,
  cortesZona,
  relId,
  plazoZona,
  versionZona,
  aceptoZona,
  exigirAceptacionZona,
  puedeZona,
  exigirZona,
  filtroZonas,
  yFiltro,
  zonaPorDefecto,
  zonaDe,
  lugar,
  horarioLugar,
  MX_OFFSET_MS,
  parseDT,
  toPB,
  getJSON,
  addDays,
  addHours,
  diaMX,
  fmtFechaMX,
  fmtFechaCortaMX,
  round2,
  fmtMoney,
  getConfig,
  baseURL,
  logEvent,
  enqueueWhatsApp,
  confirmarOtpEntrante,
  borrarSubastaConRastro,
  waLink,
  contactoPhone,
  desglose,
  garantiaMonto,
  cortesResumen,
  resumenDiarioTexto,
  mandarResumen,
  genCodigo,
  textoFormato,
  validarFechasSubasta,
  CONFIG_EDITABLE,
  bloqueoUsuario,
  esAliasReservado,
  esModerador,
  esRoot,
  tipoCambio,
  plano,
  normalizarNombre,
  pareceLaMisma,
  scryfallFuzzy,
  resolverCarta,
  precioUSD,
  precioConRespaldo,
  instruccionesPago,
  msgs,
  tparams,
  numStr,
  REGLAS_VERSION,
};
