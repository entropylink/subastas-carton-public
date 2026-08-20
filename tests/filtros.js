// Los ARMADORES de filtros, ejercitados de verdad.
//
// POR QUÉ EXISTE ESTO: la suite de e2e.ps1 prueba que PocketBase entienda
// ciertas expresiones, pero las teclea a mano en PowerShell. Eso NO protege el
// código que las arma en el navegador: se puede romper `filtroOrdenes()` —
// quitarle los paréntesis al grupo de estados, volver a pegar la fecha con
// "T", olvidar un status en la lista— y la suite seguiría en verde mientras el
// panel devuelve CERO en silencio. Y cero en silencio es el peor fallo de esta
// app: se lee como "esa orden no existe", y con eso se le contesta mal a
// alguien que está reclamando su dinero.
//
// Aquí se saca la función real del archivo real y se corre contra un DOM de
// mentiras, comprobando la cadena que produce.
//
//   node tests/filtros.js
//
// Salida: una línea por comprobación. Código 1 si algo falla.

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const PUB = path.join(__dirname, "..", "pb_public");
const appJS = fs.readFileSync(path.join(PUB, "app.js"), "utf8");
const modHTML = fs.readFileSync(path.join(PUB, "mod.html"), "utf8");
const indexHTML = fs.readFileSync(path.join(PUB, "index.html"), "utf8");

let fallos = 0;
function check(nombre, cond, extra) {
  if (cond) { console.log("  OK  " + nombre); return; }
  fallos++;
  console.log("  FALLO " + nombre + (extra ? "\n        " + extra : ""));
}

// Saca una función por nombre contando llaves. Regex sola no sirve: los
// cuerpos traen llaves de objetos y de plantillas.
function sacarFuncion(src, nombre) {
  const i = src.indexOf("function " + nombre + "(");
  if (i < 0) throw new Error("no encontré la función " + nombre);
  let j = src.indexOf("{", i), prof = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === "{") prof++;
    else if (src[k] === "}") { prof--; if (prof === 0) return src.slice(i, k + 1); }
  }
  throw new Error("no cerró la función " + nombre);
}

// ---------- el DOM de mentiras ----------
function contexto(valores) {
  const campos = Object.assign({}, valores);
  const ctx = {
    console,
    document: {
      getElementById: (id) => (id in campos ? { value: String(campos[id]) } : null),
    },
    // pb.filter de PocketBase sustituye {:x} por el valor ya escapado. Aquí se
    // devuelve el par (expresión, parámetros) para poder afirmar sobre ambos.
    pb: {
      filter: (expr, params) => ({ expr, params }),
    },
  };
  return vm.createContext(ctx);
}

function correr(codigo, valores) {
  const ctx = contexto(valores);
  vm.runInContext(codigo, ctx);
  return ctx;
}

// ---------- lo compartido de app.js ----------
const AYUDANTES = ["desdeDiaMX", "hastaDiaMX", "numFiltro"].map((n) => sacarFuncion(appJS, n)).join("\n");

console.log("== 1. Los cortes de día caen en la medianoche de Cuernavaca, no en la de UTC ==");
{
  const ctx = correr(AYUDANTES + "\nvar d = desdeDiaMX('2026-08-17'); var h = hastaDiaMX('2026-08-17');", {});
  check("el 'desde' del 17 empieza a las 06:00Z (00:00 en Cuernavaca)", ctx.d === "2026-08-17 06:00:00.000Z", "dio " + ctx.d);
  check("el 'hasta' del 17 termina a las 05:59:59.999Z del 18", ctx.h === "2026-08-18 05:59:59.999Z", "dio " + ctx.h);
  // El caso que motivó el arreglo: una subasta que cierra de noche.
  const orden = "2026-08-18 02:00:00.000Z"; // 20:00 del 17 en Cuernavaca
  check("una orden de las 20:00 del 17 SÍ cae en el filtro 'del 17 al 17'", orden >= ctx.d && orden <= ctx.h);
  const anterior = "2026-08-17 05:00:00.000Z"; // 23:00 del 16 local
  check("y una de las 23:00 del 16 NO se cuela", !(anterior >= ctx.d && anterior <= ctx.h));
  // Las fechas van con ESPACIO: con "T" el filtro no truena, devuelve vacío.
  check("las fechas salen con ESPACIO y no con 'T' (HANDOFF §5)", !ctx.d.includes("T") && !ctx.h.includes("T"));
  // Cambio de mes: el 31 de agosto tiene que terminar en septiembre.
  const c2 = correr(AYUDANTES + "\nvar h = hastaDiaMX('2026-08-31');", {});
  check("el último día del mes cierra en el mes siguiente", c2.h === "2026-09-01 05:59:59.999Z", "dio " + c2.h);
}

console.log("== 2. Los montos aguantan lo que la propia app imprime ==");
{
  const ctx = correr(AYUDANTES, {});
  const n = ctx.numFiltro;
  check("'$1,250' (tal cual lo pinta mxn) vale 1250", n("$1,250") === 1250, "dio " + n("$1,250"));
  check("'1250' vale 1250", n("1250") === 1250);
  check("' 1,250.50 ' vale 1250.5", n(" 1,250.50 ") === 1250.5);
  check("vacío no es un número (para no meter la cota al filtro)", !Number.isFinite(n("")));
  check("texto suelto tampoco", !Number.isFinite(n("abc")));
  check("null no truena", !Number.isFinite(n(null)));
}

console.log("== 3. filtroOrdenes() del panel: la función DE VERDAD ==");
{
  const fn = sacarFuncion(modHTML, "filtroOrdenes");
  const ordVal = sacarFuncion(modHTML, "ordVal");
  // Las listas de estados viven fuera de la función; se sacan del archivo.
  const gruposM = modHTML.match(/const GRUPOS_ORDEN = \[[\s\S]*?\];/);
  const termM = modHTML.match(/const ESTADOS_TERMINALES = \[[\s\S]*?\];/);
  const abiertosM = modHTML.match(/const ESTADOS_ABIERTOS = [^\n]+/);
  const base = AYUDANTES + "\n" + gruposM[0] + "\n" + termM[0] + "\n" + abiertosM[0] + "\n" + ordVal + "\n" + fn + "\n";

  const vacio = { "f-o-estado": "", "f-o-cobro": "", "f-o-tipo": "", "f-o-desde": "", "f-o-hasta": "", "f-o-min": "", "f-o-max": "" };
  const con = (extra) => correr(base + "var r = filtroOrdenes();", Object.assign({}, vacio, extra)).r;

  check("sin nada puesto devuelve filtro vacío (no arma un WHERE de mentira)", con({}) === "");

  const abiertas = con({ "f-o-estado": "__abiertas" });
  check("el grupo 'abiertas' va entre paréntesis (sin ellos, el && se come al ||)",
    abiertas.expr.startsWith("(") && abiertas.expr.endsWith(")"), abiertas.expr);
  check("y trae los 7 estados abiertos", Object.keys(abiertas.params).length === 7, JSON.stringify(abiertas.params));

  const cerradas = con({ "f-o-estado": "__cerradas" });
  check("el grupo 'cerradas' trae los 7 terminales", Object.keys(cerradas.params).length === 7);

  // NINGÚN estado puede quedar fuera del buscador: si uno se cae por las
  // rendijas, esas órdenes son inalcanzables desde el panel.
  const statusRe = /const STATUS_ORDEN = \{([\s\S]*?)\n\};/.exec(appJS)[1];
  const todos = [...statusRe.matchAll(/^\s{2}([a-z_0-9]+):/gm)].map((m) => m[1]);
  const cubiertos = new Set([...Object.values(abiertas.params), ...Object.values(cerradas.params)]);
  const huerfanos = todos.filter((st) => !cubiertos.has(st));
  check("los dos grupos cubren TODOS los estados de STATUS_ORDEN", huerfanos.length === 0,
    "quedaron fuera: " + huerfanos.join(", "));

  const unEstado = con({ "f-o-estado": "pagada" });
  check("un estado suelto también va entre paréntesis y parametrizado",
    unEstado.expr === "(status = {:e0})" && unEstado.params.e0 === "pagada", unEstado.expr);

  const sinCobrar = con({ "f-o-cobro": "__sin" });
  check("'todavía sin cobrar' se traduce a metodo vacío", sinCobrar.expr === "metodo = ''", sinCobrar.expr);
  const efectivo = con({ "f-o-cobro": "efectivo" });
  check("efectivo va parametrizado, no pegado a mano", efectivo.params.m === "efectivo" && efectivo.expr.includes("{:m}"));

  const fechas = con({ "f-o-desde": "2026-08-17", "f-o-hasta": "2026-08-17" });
  check("el filtro de fechas usa el corte de Cuernavaca",
    fechas.params.desde === "2026-08-17 06:00:00.000Z" && fechas.params.hasta === "2026-08-18 05:59:59.999Z",
    JSON.stringify(fechas.params));
  check("y compara contra created", fechas.expr.includes("created >= {:desde}") && fechas.expr.includes("created <= {:hasta}"));

  const conComa = con({ "f-o-min": "$1,250" });
  check("una cota escrita como '$1,250' SÍ entra al filtro (antes se perdía)",
    conComa.params.min === 1250, JSON.stringify(conComa.params));
  const sinCota = con({ "f-o-min": "abc" });
  check("una cota ilegible no mete una cláusula rota", sinCota === "");

  const combinado = con({ "f-o-estado": "__cerradas", "f-o-cobro": "efectivo", "f-o-desde": "2026-08-01", "f-o-min": "500" });
  check("combinar filtros los une con && y conserva todos los parámetros",
    combinado.expr.split("&&").length === 4 &&
    combinado.params.m === "efectivo" && combinado.params.min === 500 && combinado.params.desde,
    combinado.expr);
  check("el grupo de estados sigue entre paréntesis dentro del combinado",
    combinado.expr.trim().startsWith("(status = {:e0}"), combinado.expr);
}

console.log("== 4. filtroHistorial() de la portada: el mismo corte de día ==");
{
  const fn = sacarFuncion(indexHTML, "filtroHistorial");
  const val = sacarFuncion(indexHTML, "val");
  const base = AYUDANTES + "\nvar zonaVista = '';\n" + val + "\n" + fn + "\n";
  const campos = { "f-h-q": "", "f-h-cond": "", "f-h-vend": "", "f-h-desde": "2026-08-17", "f-h-hasta": "2026-08-17", "f-h-min": "", "f-h-max": "" };
  const r = correr(base + "var r = filtroHistorial();", campos).r;
  check("el historial público corta el día en Cuernavaca igual que el panel",
    r.params.desde === "2026-08-17 06:00:00.000Z" && r.params.hasta === "2026-08-18 05:59:59.999Z",
    JSON.stringify(r.params));
  const conComa = correr(base + "var r = filtroHistorial();",
    Object.assign({}, campos, { "f-h-desde": "", "f-h-hasta": "", "f-h-min": "$1,250" })).r;
  check("y aguanta '$1,250' en la cota de precio", conComa.params.min === 1250, JSON.stringify(conComa.params));
}

console.log("");
if (fallos) { console.log("FALLOS: " + fallos); process.exit(1); }
console.log("Filtros: todo en verde.");
