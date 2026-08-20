/// <reference path="../pb_data/types.d.ts" />
//
// Reglas de las tiendas (zonas). Las reglas de colección ya dejan escribir solo
// al root; esto valida lo que una regla no puede: que la configuración de una
// tienda no quede a medias, porque cada campo de aquí decide dinero, plazos y
// a dónde va a parar el cartón de alguien.
//
// OJO: la validación vive en lib.js, no aquí arriba. Las VMs que ejecutan los
// handlers NO ven las funciones declaradas a nivel de archivo — una función
// local se convertía en un ReferenceError que rechazaba TODA alta de tienda
// con un 400, y las pruebas de "se rechaza lo inválido" pasaban por la razón
// equivocada.

onRecordCreateRequest((e) => {
  const L = require(`${__hooks}/lib.js`);
  L.validarZona(e.record);
  // La serie de cada tienda empieza en su #001; el contador lo lleva el
  // servidor, no el formulario.
  e.record.set("next_numero", 1);
  e.next();
}, "zonas");

onRecordUpdateRequest((e) => {
  const L = require(`${__hooks}/lib.js`);
  L.validarZona(e.record);

  const original = e.record.original();
  // El contador no se edita a mano: retrocederlo repetiría números ya
  // publicados y chocaría con el índice único (zona, numero).
  e.record.set("next_numero", original.getInt("next_numero"));

  // Apagar la última tienda encendida deja la app sin dónde poner las subastas
  // nuevas: se quedarían sin zona y con ellas el dinero y la entrega.
  if (original.getBool("activa") && !e.record.getBool("activa")) {
    const otras = $app.findRecordsByFilter(
      "zonas", "activa = true && id != {:id}", "", 1, 0, { id: e.record.id },
    ).filter(Boolean);
    if (!otras.length) {
      throw new BadRequestError(
        "Es la única tienda activa: si la apagas, las subastas nuevas se quedan " +
        "sin dónde entregarse. Da de alta otra antes.");
    }
  }
  e.next();
}, "zonas");

onRecordDeleteRequest((e) => {
  // Borrar una tienda con historial dejaría subastas, órdenes y payouts
  // apuntando al vacío — y con ellos el rastro de quién cobró qué. Para
  // retirarla del mapa está el interruptor "activa".
  const conSubastas = $app.findRecordsByFilter(
    "auctions", "zona = {:z}", "", 1, 0, { z: e.record.id },
  ).filter(Boolean);
  if (conSubastas.length) {
    throw new BadRequestError(
      "Esta tienda ya tiene subastas: no se borra, se desactiva (así conserva " +
      "su historial y su contabilidad).");
  }
  e.next();
}, "zonas");
