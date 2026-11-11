# bid-api

Fastify service for the live-commerce demo: HTTP API, WebSocket fan-out (`/ws`), NATS JetStream bus, optional OME recorder.

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `SELLER_KEY` | yes | none | Value required in `X-Seller-Key` for seller endpoints. Process exits 1 if unset. |
| `NATS_URL` | yes (see below) | none | NATS server, e.g. `nats://nats:4222`. Process exits 1 if unset unless `ALLOW_MEMORY_BUS=1`. |
| `ALLOW_MEMORY_BUS` | no | unset | Set to `1` to use the in-process bus when `NATS_URL` is unset (local dev only; logs a warning). |
| `PORT` | no | `8080` | Listen port (binds `0.0.0.0`). |
| `OME_API_URL` | no | unset | OvenMediaEngine API base URL. Unset uses a no-op recorder. |
| `OME_ACCESS_TOKEN` | no | empty | OME API access token (sent as Basic auth). |
