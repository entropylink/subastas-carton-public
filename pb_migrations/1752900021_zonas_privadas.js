/// <reference path="../pb_data/types.d.ts" />
//
// La colección `zonas` nació con lectura pública ("dónde se entrega no es
// secreto") y después, en la fase 4, se le metieron dentro los datos bancarios
// de cada tienda: clabe_pago, cuenta_pago, banco_pago y titular_pago. Nadie
// volvió a mirar la regla.
//
// Resultado, comprobado con un curl SIN cabecera de sesión: cualquiera —o un
// scraper— se llevaba la CLABE, el número de cuenta, el banco y el NOMBRE DEL
// TITULAR de cada tienda. Es exactamente el paquete que hace falta para montar
// un cobro falso a nombre de la app, y contradice la decisión deliberada de
// esconder los datos de pago a quien no tiene sesión (así lo hace /api/x/info).
//
// Lo público sigue siendo público por la ruta /api/x/zonas, que es un hook:
// $app.findRecordsByFilter se salta las reglas de colección y devuelve nombre,
// tienda, dirección, horario, reglamento y comisión a cualquiera — y los datos
// bancarios solo a quien tiene sesión.
//
// Las reglas se escriben ENTERAS: leer collection.listRule desde la JSVM no
// devuelve texto plano y un read-modify-write se pierde en silencio.
migrate((app) => {
  const zonas = app.findCollectionByNameOrId("zonas");
  const ROOT = '@request.auth.rol = "root"';
  zonas.listRule = ROOT;
  zonas.viewRule = ROOT;
  app.save(zonas);
}, (app) => {
  const zonas = app.findCollectionByNameOrId("zonas");
  zonas.listRule = "";
  zonas.viewRule = "";
  app.save(zonas);
});
