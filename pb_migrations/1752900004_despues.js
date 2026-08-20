/// <reference path="../pb_data/types.d.ts" />
//
// Backlog "Después" del audit (AUDIT.md 🟡):
// - orders.listRule/viewRule: el 2.º lugar (oferta_user) ve SU oferta en
//   "Mi cuenta" — antes vivía solo en el link de WhatsApp y moría en silencio.
// - bids.anulada/anulada_motivo: anulación de pujas individuales por
//   moderación con tachado PÚBLICO (espíritu de la regla 15).
// - auctions.as_*: parámetros anti-snipe CONGELADOS al aprobar (regla 16:
//   los cambios de reglas nunca aplican a subastas ya iniciadas).
migrate((app) => {
  const orders = app.findCollectionByNameOrId("orders");
  const regla = 'comprador = @request.auth.id || vendedor = @request.auth.id || oferta_user = @request.auth.id || @request.auth.rol = "moderador"';
  orders.listRule = regla;
  orders.viewRule = regla;
  app.save(orders);

  const bids = app.findCollectionByNameOrId("bids");
  bids.fields.add(new BoolField({ name: "anulada" }));
  bids.fields.add(new TextField({ name: "anulada_motivo", max: 200 }));
  app.save(bids);

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.fields.add(new NumberField({ name: "as_ventana", onlyInt: true, min: 0 }));
  auctions.fields.add(new NumberField({ name: "as_extension", onlyInt: true, min: 0 }));
  auctions.fields.add(new NumberField({ name: "as_tope", onlyInt: true, min: 0 }));
  app.save(auctions);
}, (app) => {
  const orders = app.findCollectionByNameOrId("orders");
  const regla = 'comprador = @request.auth.id || vendedor = @request.auth.id || @request.auth.rol = "moderador"';
  orders.listRule = regla;
  orders.viewRule = regla;
  app.save(orders);

  const bids = app.findCollectionByNameOrId("bids");
  bids.fields.removeByName("anulada");
  bids.fields.removeByName("anulada_motivo");
  app.save(bids);

  const auctions = app.findCollectionByNameOrId("auctions");
  auctions.fields.removeByName("as_ventana");
  auctions.fields.removeByName("as_extension");
  auctions.fields.removeByName("as_tope");
  app.save(auctions);
});
