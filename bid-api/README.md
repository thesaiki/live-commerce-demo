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
| `OME_ACCESS_TOKEN` | no | empty | OME API access token (sent as Basic auth). When empty, no `Authorization` header is sent at all. |

## Hardening notes

- Seller key is compared in constant time (SHA-256 digests + `timingSafeEqual`); non-string (repeated) headers are rejected.
- WebSocket: server pings every 30 s (`heartbeatMs` in `buildServer` deps) and terminates sockets that miss a pong. Messages are dropped (debug log) for a socket whose `bufferedAmount` exceeds 1 MiB.
- JetStream stream setup creates the stream only when update reports "stream not found"; other errors abort startup.
- Shutdown (SIGTERM/SIGINT) has a 5 s deadline: exit 0 on clean close, exit 1 on error or timeout.
