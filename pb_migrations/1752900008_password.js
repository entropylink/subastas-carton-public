/// <reference path="../pb_data/types.d.ts" />
//
// Que mandar el WhatsApp sea RARO, no rutina:
//
// - Sesión de 90 días deslizantes (cada visita la renueva vía authRefresh):
//   quien entre al menos una vez cada 3 meses no vuelve a autenticarse.
// - Contraseña opcional: quien la registre entra con teléfono + contraseña.
//   Si la olvida, el botón de WhatsApp ES la recuperación — no hay flujo de
//   "olvidé mi contraseña" que mantener.
//
// password_propia distingue la contraseña elegida por el usuario del relleno
// aleatorio de 40 caracteres con que nace toda cuenta (el login por OTP lo
// exige el esquema de auth); la pantalla de perfil lo usa para saber si dice
// "crear" o "cambiar".
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new BoolField({ name: "password_propia" }));

  const tk = users.authToken;
  users.authToken = { secret: tk.secret, duration: 90 * 24 * 3600 };
  users.passwordAuth = { enabled: true, identityFields: ["email"] };
  app.save(users);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("password_propia");
  const tk = users.authToken;
  users.authToken = { secret: tk.secret, duration: 1209600 };
  app.save(users);
});
