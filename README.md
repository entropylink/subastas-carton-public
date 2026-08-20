# Subastas de Cartón — live auction marketplace

**Live in production, handling real money:** [subastas.entropy.com.mx](https://subastas.entropy.com.mx)

A multi-tenant live-auction marketplace for trading-card stores in Mexico, built and operated solo. First commit to production in 11 days. This repository is the full application source: PocketBase hooks (backend), migrations, PWA front-end, deploy scripts, and the end-to-end test suite. Business documents and operational runbooks are kept private.

## What it does

Stores run timed card auctions; buyers bid from their phones and get every event
(outbid, won, payment instructions, delivery) through WhatsApp. The platform
handles the full money loop: escrow deposits, winner orders, payment
confirmation, seller payouts, and a monthly settlement per store, with an
auditable append-only event log per sale.

## Technical highlights

- **Zero-framework backend.** All server logic lives in PocketBase JS hooks
  (`pb_hooks/`): auctions, bidding, orders, settlements, WhatsApp webhooks,
  stats, and a market-advisor module. No Node server, no build step.
- **Money integrity by construction.** Financial history is an append-only
  ledger (`expediente`): payments and payouts are recorded as immutable events
  with actor attribution, never edited in place.
- **Anti-snipe bidding.** Late bids extend the closing window; the E2E suite
  drills the race conditions.
- **Inverted WhatsApp login.** Instead of sending codes by SMS, the user sends
  a one-time code *to* the business WhatsApp line; the Cloud API webhook
  verifies it. No SMS costs, no OTP spam surface.
- **13 approved WhatsApp Cloud API templates** drive every notification
  (outbid, won, payment, delivery, second-chance offers).
- **285-check end-to-end suite** (`tests/e2e.ps1`) runs against a clean local
  server and exercises registration, bidding, orders, payments, settlements,
  webhooks, permissions, and edge cases. Fixtures use synthetic phone numbers.
- **Offline-aware PWA front-end** (`pb_public/`): vanilla JS, service worker,
  QR flows, and separate surfaces for buyers, sellers, and moderation.
- **Reproducible deploys** (`deploy/`): single-file `install.sh` (Caddy +
  systemd + PocketBase), idempotent upload scripts, and a script that
  registers the WhatsApp templates.

## Running it locally

1. Download the [PocketBase](https://pocketbase.io) binary (v0.29+) into the
   repo root.
2. `./pocketbase serve` — migrations in `pb_migrations/` apply on first run.
3. Open `http://127.0.0.1:8090`. The first registered user becomes moderator.
4. Tests: `pwsh tests/e2e.ps1` against a clean data dir.

## About

Built by [Entropy](https://entropy.com.mx) (Cuernavaca MX).
Part of a portfolio of production systems built with AI-agent orchestration
under classic engineering discipline. Contact: soporte@entropy.com.mx.

## License

Source-available for reading and evaluation; not open source. See
[LICENSE](LICENSE).
