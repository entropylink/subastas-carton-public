/// <reference path="../pb_data/types.d.ts" />
//
// FASE 2 de multi-zona (plan.md §15): cada moderador, encerrado en su tienda.
//
// El rol NO se multiplica en diez rangos clonados: sigue habiendo un solo
// "moderador", y lo que cambia es QUÉ ZONAS administra. Así no hay tope de
// zonas, abrir la número once no toca código, un mismo moderador puede llevar
// dos tiendas si hace falta, y el "mod general" es simplemente alguien con
// todas las zonas marcadas. El root ve todo, siempre.
//
// Las reglas de colección se reescriben ENTERAS (no leyendo la anterior para
// concatenar): en la JSVM las reglas no llegan como string plano y un
// read-modify-write silencioso ya se comió una migración antes.
migrate((app) => {
  const zonas = app.findCollectionByNameOrId("zonas");
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new RelationField({
    name: "zonas_moderadas", collectionId: zonas.id, maxSelect: 99, cascadeDelete: false,
  }));
  app.save(users);

  // Al moderador que ya existe se le da la zona de casa: quien opera hoy debe
  // seguir operando mañana sin que nadie mueva un dedo.
  const zCasa = app.findRecordsByFilter("zonas", "activa = true", "+orden", 1, 0).filter(Boolean)[0];
  if (zCasa) {
    for (const u of app.findRecordsByFilter("users", 'rol = "moderador"', "", 200, 0).filter(Boolean)) {
      u.set("zonas_moderadas", [zCasa.id]);
      app.save(u);
    }
  }

  // Un moderador solo ve lo de SUS zonas. El root, todo. Los usuarios siguen
  // viendo lo suyo exactamente igual que antes.
  const MOD_ZONA = '(@request.auth.rol = "root" || @request.auth.zonas_moderadas.id ?= zona)';

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.listRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD_ZONA}`;
  auctions.viewRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD_ZONA}`;
  app.save(auctions);

  const orders = app.findCollectionByNameOrId("orders");
  orders.listRule = `comprador = @request.auth.id || vendedor = @request.auth.id || oferta_user = @request.auth.id || ${MOD_ZONA}`;
  orders.viewRule = `comprador = @request.auth.id || vendedor = @request.auth.id || ${MOD_ZONA}`;
  app.save(orders);

  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.listRule = `beneficiario = @request.auth.id || ${MOD_ZONA}`;
  payouts.viewRule = `beneficiario = @request.auth.id || ${MOD_ZONA}`;
  app.save(payouts);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.fields.removeByName("zonas_moderadas");
  app.save(users);

  // Se restauran las reglas tal como las dejó la migración de roles (…10)
  const MOD = '(@request.auth.rol = "moderador" || @request.auth.rol = "root")';

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.listRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  auctions.viewRule = `status = "activa" || status = "cerrada" || vendedor = @request.auth.id || ${MOD}`;
  app.save(auctions);

  const orders = app.findCollectionByNameOrId("orders");
  orders.listRule = `comprador = @request.auth.id || vendedor = @request.auth.id || oferta_user = @request.auth.id || ${MOD}`;
  orders.viewRule = `comprador = @request.auth.id || vendedor = @request.auth.id || ${MOD}`;
  app.save(orders);

  const payouts = app.findCollectionByNameOrId("payouts");
  payouts.listRule = `beneficiario = @request.auth.id || ${MOD}`;
  payouts.viewRule = `beneficiario = @request.auth.id || ${MOD}`;
  app.save(payouts);
});
