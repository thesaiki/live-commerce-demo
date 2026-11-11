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
- WebSocket inbound frames are capped at 1 KiB (`maxPayload`; larger frames close the socket with 1009) and concurrent sockets at `maxSockets` (default 2000, `buildServer` dep); extra connections are closed with 1013.
- The `DEMO` stream is bounded: `max_age` 24 h and `max_bytes` 512 MiB, applied on create and on update of an existing stream.
- If the broker acks a newly accepted bid as `duplicate` (key reused across a restart within the 2-min dedupe window), a warning is logged and the bid is re-published once without a msgId so clients still hear it; the response stays 200 (a 503 would loop on retry).
- JetStream stream setup creates the stream only when update reports "stream not found"; other errors abort startup.
- Shutdown (SIGTERM/SIGINT) has a 5 s deadline: exit 0 on clean close, exit 1 on error or timeout.
