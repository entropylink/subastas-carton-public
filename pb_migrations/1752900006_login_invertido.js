/// <reference path="../pb_data/types.d.ts" />
//
// Login invertido: en vez de mandarle el código al usuario, el usuario nos lo
// manda a nosotros y el webhook lo reconoce.
//
// Motivo: Meta solo permite plantillas de categoría AUTHENTICATION —las de
// códigos de acceso— a negocios verificados, y la verificación es un trámite
// fiscal de días. Sin plantilla, un mensaje que iniciamos nosotros solo se
// entrega dentro de la ventana de 24 h que abre el propio usuario, así que el
// código nunca llegaría a alguien que se registra por primera vez.
//
// Al revés funciona sin permiso alguno: el mensaje lo inicia el usuario (es
// gratis y no necesita plantilla), prueba que controla esa cuenta de WhatsApp
// —no solo que tiene la SIM— y de paso abre la ventana de 24 h.
migrate((app) => {
  const otps = app.findCollectionByNameOrId("otps");
  otps.fields.add(new BoolField({ name: "confirmado" }));
  app.save(otps);

  // Los códigos vivos al momento del despliegue nacieron del flujo clásico y
  // nadie va a mandar un WhatsApp por ellos: se dan por confirmados para que
  // quien esté a media pantalla de acceso no se quede fuera sin entender por qué.
  for (const v of app.findRecordsByFilter("otps", "id != ''", "", 500, 0)) {
    v.set("confirmado", true);
    app.save(v);
  }

  const config = app.findCollectionByNameOrId("config");
  config.fields.add(new BoolField({ name: "login_invertido" }));
  app.save(config);

  // Se enciende de entrada: es el único modo que funciona sin verificación
  // del negocio. Cuando otp_login quede aprobada, se apaga desde el panel y
  // el flujo vuelve a ser "te mandamos el código" sin tocar código.
  const filas = app.findRecordsByFilter("config", "id != ''", "", 1, 0);
  if (filas.length) {
    filas[0].set("login_invertido", true);
    app.save(filas[0]);
  }
}, (app) => {
  const otps = app.findCollectionByNameOrId("otps");
  otps.fields.removeByName("confirmado");
  app.save(otps);

  const config = app.findCollectionByNameOrId("config");
  config.fields.removeByName("login_invertido");
  app.save(config);
});
