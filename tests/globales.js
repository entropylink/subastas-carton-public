// Choques de nombres entre app.js y el <script> de cada página.
//
// POR QUÉ EXISTE ESTO: app.js y el script en línea de cada página comparten el
// MISMO ámbito global. Dos `let` (o `const`, o `class`) con el mismo nombre son
// un SyntaxError, y el navegador entonces no ejecuta NADA del script de esa
// página. El síntoma es cruel: la página carga, se ve la maqueta, y no pasa
// nada más — ni una subasta en la lista, ni un error visible en consola si no
// estabas mirando al recargar.
//
// Pasó de verdad: app.js estrenó `let ZONAS` y la portada ya tenía el suyo.
// Validar el JS de cada página POR SEPARADO (node --check) jamás lo detecta,
// porque cada archivo es válido; lo inválido es la unión.
//
//   node tests/globales.js
//
// Salida: lista de choques. Código 1 si hay alguno fatal.

const fs = require("fs");
const path = require("path");

const PUB = path.join(__dirname, "..", "pb_public");

// Declaraciones de primer nivel (columna 0): no entran las de dentro de una
// función o un bloque, que sí pueden repetirse sin problema.
function declaraciones(js) {
  const out = { fatales: new Set(), funciones: new Set() };
  const re = /^(let|const|class|var|function|async function)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(js))) {
    const tipo = m[1], nombre = m[2];
    if (tipo === "let" || tipo === "const" || tipo === "class") out.fatales.add(nombre);
    else out.funciones.add(nombre);
  }
  return out;
}

function scriptsEnLinea(html) {
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let m, todo = "";
  while ((m = re.exec(html))) todo += m[1] + "\n";
  return todo;
}

const app = declaraciones(fs.readFileSync(path.join(PUB, "app.js"), "utf8"));
let fatales = 0, avisos = 0;

for (const f of fs.readdirSync(PUB).filter((x) => x.endsWith(".html")).sort()) {
  const pag = declaraciones(scriptsEnLinea(fs.readFileSync(path.join(PUB, f), "utf8")));

  // let/const/class repetido = la página entera deja de ejecutarse
  for (const n of pag.fatales) {
    if (app.fatales.has(n) || app.funciones.has(n)) {
      console.log(`FATAL  ${f}: '${n}' ya está declarado en app.js — SyntaxError, la página no ejecuta nada`);
      fatales++;
    }
  }
  for (const n of pag.funciones) {
    if (app.fatales.has(n)) {
      console.log(`FATAL  ${f}: la función '${n}' choca con un let/const de app.js`);
      fatales++;
    } else if (app.funciones.has(n)) {
      // Legal, pero la de la página pisa a la de app.js: si algo en app.js
      // llama a ese nombre, acaba llamando a otra cosa.
      console.log(`AVISO  ${f}: la función '${n}' pisa a la de app.js`);
      avisos++;
    }
  }
}

console.log(fatales
  ? `\n${fatales} choque(s) FATAL(es)` + (avisos ? ` y ${avisos} aviso(s)` : "")
  : `Sin choques fatales${avisos ? ` (${avisos} aviso(s))` : ""}`);
process.exit(fatales ? 1 : 0);
