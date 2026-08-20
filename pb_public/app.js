/* Subastas Locales de Cartón — base compartida del frontend */
/* global PocketBase */

const pb = new PocketBase(window.location.origin);

// El SDK cancela automáticamente una petición cuando sale otra "igual"
// (misma colección + método) mientras la primera sigue en vuelo. Aquí eso
// estorba: varias pantallas piden en paralelo dos listas de la MISMA
// colección (cola + activas, compras + ofertas, historial del usuario) y una
// se cancelaba sola, dejando la vista vacía. Nuestras vistas siempre se
// repintan completas, así que no necesitamos esa cancelación.
pb.autoCancellation(false);

// ---------- sesión ----------
function usuario() {
  return pb.authStore.record || pb.authStore.model || null;
}
function logueado() { return pb.authStore.isValid && !!usuario(); }
// "moderador" = Red Rabbit (operación diaria); "root" = el dueño (todo).
function esMod() { const u = usuario(); return !!u && (u.rol === "moderador" || u.rol === "root"); }
function esRoot() { const u = usuario(); return !!u && u.rol === "root"; }
function salir() { pb.authStore.clear(); location.href = "/"; }
function irLogin() {
  location.href = "/login.html?next=" + encodeURIComponent(location.pathname + location.search);
}

// ---------- hora oficial del servidor (regla 5) ----------
let _offset = 0;
async function syncTiempo() {
  try {
    const t0 = Date.now();
    const r = await fetch("/api/x/tiempo");
    const j = await r.json();
    const rtt = (Date.now() - t0) / 2;
    _offset = j.epoch_ms + rtt - Date.now();
  } catch (_) { _offset = 0; }
}
function ahoraServidor() { return Date.now() + _offset; }

// ---------- info pública ----------
let INFO = null;
async function cargarInfo() {
  try { INFO = await pb.send("/api/x/info", {}); } catch (_) { INFO = {}; }
  return INFO;
}

// ---------- tiendas (zonas) ----------
// Cada orden pertenece a una tienda, y cada tienda tiene SU punto de entrega,
// SU horario y SU cuenta bancaria. La pantalla enseñaba siempre los datos
// generales: quien compraba en otra tienda veía la CLABE de la de casa, y el
// SPEI se iba a la cuenta equivocada — con el agravante de que su moderador
// nunca vería el depósito y la orden acabaría marcada como impago.
// OJO con el nombre: app.js comparte ambito global con el <script> de cada
// pagina. index.html ya declaraba `let ZONAS` para su propio uso, y dos
// `let` iguales en el mismo ambito son un SyntaxError que impide ejecutar
// TODO el script de la pagina — la portada se quedo sin una sola subasta y
// sin un solo error en consola que lo explicara. tests/globales.js vigila
// que no vuelva a pasar.
let TIENDAS = null;
async function cargarTiendas() {
  if (TIENDAS) return TIENDAS;
  TIENDAS = {};
  try {
    const j = await pb.send("/api/x/zonas", {});
    for (const z of (j.zonas || [])) TIENDAS[z.id] = z;
  } catch (_) { /* sin red: se cae a lo general */ }
  return TIENDAS;
}

// Una tienda apagada no sale en la lista, pero sus órdenes siguen vivas y hay
// que poder decirle a esa gente dónde y a qué cuenta paga.
async function asegurarTiendas(ids) {
  await cargarTiendas();
  for (const id of ids) {
    if (!id || TIENDAS[id]) continue;
    try {
      const j = await pb.send(`/api/x/zonas?id=${encodeURIComponent(id)}`, {});
      for (const z of (j.zonas || [])) TIENDAS[z.id] = z;
    } catch (_) { /* se cae a lo general */ }
  }
  return TIENDAS;
}

function tiendaDe(rec) {
  const z = (TIENDAS && rec && TIENDAS[rec.zona]) || null;
  if (z) return z;
  return {
    tienda: (INFO && INFO.tienda) || "el punto de entrega",
    horario: (INFO && INFO.horario_red_rabbit) || "",
    pago: (INFO && INFO.pago) || {},
  };
}

// ---------- helpers ----------
function parseDT(s) {
  if (!s) return null;
  return new Date(String(s).replace(" ", "T"));
}
const _fmtMoney = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN", minimumFractionDigits: 0, maximumFractionDigits: 2 });
function mxn(n) { return _fmtMoney.format(n || 0); }

const _fmtFecha = new Intl.DateTimeFormat("es-MX", {
  timeZone: "America/Mexico_City", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
});
const _fmtFechaLarga = new Intl.DateTimeFormat("es-MX", {
  timeZone: "America/Mexico_City", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hour12: false,
});
function fecha(s) { const d = typeof s === "string" ? parseDT(s) : s; return d ? _fmtFecha.format(d) : "—"; }
function fechaLarga(s) { const d = typeof s === "string" ? parseDT(s) : s; return d ? _fmtFechaLarga.format(d) : "—"; }

// Los <input type="datetime-local"> se interpretan SIEMPRE como hora del
// centro de México (UTC-6 fijo; CDMX no tiene horario de verano desde 2022),
// sin importar la zona del dispositivo.
function mxLocalToISO(v) {
  return new Date((v.length === 16 ? v + ":00" : v) + "-06:00").toISOString();
}
function isoToMxLocal(s) {
  const d = typeof s === "string" ? parseDT(s) : s;
  return new Date(d.getTime() - 6 * 3600 * 1000).toISOString().slice(0, 16);
}

// "$1,250" es justo lo que la app imprime con mxn(), así que es justo lo que
// la gente pega en un filtro de precio. Un <input type="number"> con una coma
// adentro devuelve "" —el dato se pierde SIN AVISAR y el filtro sale sin la
// cota, mostrando de más y pareciendo correcto—, por eso esas cajas son de
// texto y el número se limpia aquí.
function numFiltro(v) {
  const n = parseFloat(String(v == null ? "" : v).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

// Un <input type="date"> de un filtro lo teclea alguien mirando el calendario
// de Cuernavaca, pero PocketBase guarda en UTC y compara como TEXTO. Pegarle
// " 00:00:00.000Z" al día convertía el día LOCAL en un día UTC, con seis horas
// de corrimiento: una orden de las 20:00 del 17 se guarda como 02:00Z del 18,
// así que filtrar "del 17 al 17" NO la devolvía y "del 18 al 18" sí — al revés
// de lo que la misma pantalla imprime, porque `fecha()` sí formatea en
// America/Mexico_City. Y como aquí las subastas cierran de noche, eso no era
// un caso raro: era casi todo el día. Estas dos mueven el corte a la medianoche
// local. UTC-6 fijo (México no cambia de horario desde 2022).
function desdeDiaMX(dia) {
  return new Date(new Date(dia + "T00:00:00.000Z").getTime() + 6 * 3600 * 1000)
    .toISOString().replace("T", " ");
}
// 30 h = las 6 del corrimiento + las 24 del día completo, menos 1 ms.
function hastaDiaMX(dia) {
  return new Date(new Date(dia + "T00:00:00.000Z").getTime() + 30 * 3600 * 1000 - 1)
    .toISOString().replace("T", " ");
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fotoURL(record, filename, thumb) {
  if (!filename) return "";
  return pb.files.getURL(record, filename, thumb ? { thumb } : {});
}

function waMe(phone, texto) {
  const lada = String((INFO && INFO.pais_lada) || "52").replace(/\D/g, "");
  let u = `https://wa.me/${lada}${String(phone || "").replace(/\D/g, "")}`;
  if (texto) u += `?text=${encodeURIComponent(texto)}`;
  return u;
}

// ---------- countdown ----------
function fmtRestante(ms) {
  if (ms <= 0) return "cerrada";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (x) => String(x).padStart(2, "0");
  if (d > 0) return `${d}d ${pad(h)}:${pad(m)}:${pad(ss)}`;
  return `${pad(h)}:${pad(m)}:${pad(ss)}`;
}

const _countdowns = new Map();
function montarCountdown(node, endsAtIso, onEnd) {
  const key = node;
  if (_countdowns.has(key)) clearInterval(_countdowns.get(key));
  let ended = false;
  const tick = () => {
    if (!document.body.contains(node)) { clearInterval(iv); _countdowns.delete(key); return; }
    const ends = parseDT(node.dataset.ends || endsAtIso);
    const rest = ends.getTime() - ahoraServidor();
    node.textContent = rest <= 0 ? "⏳ cerrando…" : "⏱ " + fmtRestante(rest);
    node.classList.toggle("urgent", rest > 0 && rest < 5 * 60 * 1000);
    if (rest <= 0 && !ended) { ended = true; if (onEnd) onEnd(); }
  };
  node.dataset.ends = endsAtIso;
  const iv = setInterval(tick, 500);
  _countdowns.set(key, iv);
  tick();
}

// ---------- toast ----------
function toast(msg, esError) {
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div"); t.id = "toast";
    t.setAttribute("role", "status");
    t.setAttribute("aria-live", "polite");
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.toggle("err", !!esError);
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 4200);
}

function errMsg(err) {
  if (err && err.response) {
    if (err.response.message) return err.response.message;
    if (err.response.data) {
      const k = Object.keys(err.response.data)[0];
      if (k && err.response.data[k].message) return `${k}: ${err.response.data[k].message}`;
    }
  }
  return (err && err.message) || "Algo salió mal.";
}

async function copiar(texto, aviso) {
  try { await navigator.clipboard.writeText(texto); toast(aviso || "Copiado ✓"); }
  catch (_) { prompt("Copia manualmente:", texto); }
}

// ---------- header ----------
const SVG_CONEJO = `<svg class="rabbit" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 14 C8 8, 8 4, 10 3 C12 2.5, 14 6, 14.5 12"/><path d="M21 14 C24 8, 24 4, 22 3 C20 2.5, 18 6, 17.5 12"/><circle cx="16" cy="20" r="9"/><circle cx="13" cy="19" r=".5" fill="currentColor"/><circle cx="19" cy="19" r=".5" fill="currentColor"/><path d="M16 22 l-1.3 1.2 M16 22 l1.3 1.2 M16 22 v2.2"/></g></svg>`;

function pintarHeader(activa) {
  const u = usuario();
  const links = [
    ["/", "Subastas", "index"],
    ["/vender.html", "Vender", "vender"],
  ];
  let nav = links.map(([href, txt, key]) =>
    `<a href="${href}" class="${activa === key ? "active" : ""}">${txt}</a>`).join("");
  if (logueado()) {
    nav += `<a href="/cuenta.html" class="${activa === "cuenta" ? "active" : ""}">Mi cuenta</a>`;
    if (esMod()) nav += `<a href="/mod.html" class="${activa === "mod" ? "active" : ""}">Panel</a>`;
  } else {
    nav += `<a href="/login.html" class="cta">Entrar</a>`;
  }

  const bar = document.createElement("div");
  bar.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <a href="/" class="logo" style="color:var(--accent)">${SVG_CONEJO}<span style="color:var(--text)">Subastas <span style="color:var(--accent)">de Cartón</span></span></a>
        <nav class="topnav">${nav}</nav>
      </div>
    </header>`;
  document.body.prepend(bar.firstElementChild);

  if (INFO && INFO.pausada) {
    const b = document.createElement("div");
    b.className = "banner-pausa";
    let txt = "⏸️ Operación en pausa temporal — los plazos activos están congelados y se recorren solos.";
    if (INFO.reapertura) txt += ` Reapertura: ${fechaLarga(INFO.reapertura)}.`;
    b.textContent = txt;
    document.body.insertBefore(b, document.body.children[1]);
  }
}

// ---------- arranque de página ----------
function iniciar(activa, fn) {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  document.addEventListener("DOMContentLoaded", async () => {
    await Promise.all([syncTiempo(), cargarInfo()]);
    pintarHeader(activa);
    // Refresco de sesión silencioso. El .catch() SOLO borra la sesión cuando el
    // servidor dice que no vale (401/403). Antes borraba ante CUALQUIER
    // tropiezo, y esa es la explicación de las quejas de "no puedo entrar en
    // la noche": si la petición no llegaba —red mala, QUIC muriéndose, el
    // servidor reiniciándose medio segundo— la app daba por muerta una sesión
    // de 90 días perfectamente buena y echaba al usuario a rehacer el login
    // por WhatsApp. Un fallo de red no es una sesión inválida: si no hubo
    // respuesta (status 0), la sesión se queda donde está y el siguiente
    // arranque lo vuelve a intentar. En el peor caso el token ya expiró y la
    // primera petición protegida devolverá 401 de todas formas.
    if (logueado()) {
      pb.collection("users").authRefresh().catch((err) => {
        const st = err && err.status;
        if (st === 401 || st === 403) pb.authStore.clear();
      });
    }
    try { await fn(); } catch (err) { console.error(err); toast(errMsg(err), true); }
  });
}

// Estados de orden legibles
const STATUS_ORDEN = {
  esperando_carton: ["Esperando el cartón en el Red Rabbit", "warn"],
  pendiente_pago: ["Pendiente de pago", "warn"],
  pagada: ["Pagada — lista para recoger", "ok"],
  entregada: ["Entregada ✓", "ok"],
  entregada_por_resguardo: ["Entregada (resguardo 30 días)", "ok"],
  en_disputa: ["En disputa — la resuelve moderación", "rojo"],
  reembolso_pendiente: ["Reembolso en proceso", "info"],
  reembolsada: ["Reembolsada", "info"],
  impago: ["Impago — el vendedor decide", "rojo"],
  impago_garantia: ["Impago — garantía en proceso", "rojo"],
  oferta_2do_lugar: ["Ofrecida al segundo lugar", "info"],
  cerrada_sin_venta: ["Cerrada sin venta", ""],
  cancelada: ["Cancelada", ""],
  cancelada_por_vendedor: ["Cancelada (no llegó el cartón)", ""],
};
const STATUS_SUBASTA = {
  enviada: ["En revisión de moderación", "info"],
  activa: ["Activa", "ok"],
  cerrada: ["Cerrada", ""],
  rechazada: ["Regresada — corrige y reenvía", "warn"],
  cancelada: ["Cancelada", ""],
};
function badgeOrden(st) {
  const [txt, cls] = STATUS_ORDEN[st] || [st, ""];
  return `<span class="badge ${cls}">${txt}</span>`;
}
function badgeSubasta(st) {
  const [txt, cls] = STATUS_SUBASTA[st] || [st, ""];
  return `<span class="badge ${cls}">${txt}</span>`;
}
function numFmt(n) { return n > 0 ? "#" + String(n).padStart(3, "0") : ""; }
