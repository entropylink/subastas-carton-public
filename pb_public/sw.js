/* Service worker mínimo: cachea el cascarón estático; la API siempre va a red.
   Los countdowns y pujas requieren datos frescos — nada de cache para /api/. */
// SUBIR ESTA VERSIÓN EN CADA CAMBIO DE FRONTEND. Al activarse, el worker borra
// las caches viejas; si no se sube, la copia de antier sigue viva.
const CACHE = "subastas-v22"; // v22: un fallo de red ya no borra la sesion + buscador de ordenes con filtros
const ESTATICOS = [
  "/styles.css", "/app.js", "/background.js", "/lib/pocketbase.umd.js", "/lib/qrcode.js",
  "/icon.svg", "/manifest.json",
  "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/icon-180.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ESTATICOS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/_/")) return;
  // Cada .html lleva DENTRO todo el JavaScript de su pantalla. Una copia vieja
  // no es "la app sin señal": es la app de antier, comportándose distinto a lo
  // que dice el código —y depurando eso se pierden horas, porque el servidor
  // está bien y el archivo en disco está bien—. Así que los documentos se
  // piden SALTANDO el caché del navegador; la copia guardada queda solo para
  // cuando de verdad no hay red.
  const esDocumento = e.request.mode === "navigate" ||
    url.pathname === "/" || url.pathname.endsWith(".html");
  const alaRed = esDocumento
    ? fetch(url.href, { cache: "reload", credentials: "same-origin" })
    : fetch(e.request);

  // red primero, cache como respaldo (para abrir la app sin señal)
  e.respondWith(
    alaRed
      .then((res) => {
        const copia = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copia)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
