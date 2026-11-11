# Live Commerce Demo on Akamai Cloud — Design Spec

**Date:** 2026-11-11 · **Status:** Draft for review · **Phase:** Design → Delivery

## 1. Purpose

A runnable demonstration of an eBay Live–style user-generated-content (UGC) commerce stream hosted on Akamai Cloud (Linode). It proves three paths from the reference architecture end to end:

| Path | What the audience sees |
|------|------------------------|
| Video (blue) | Seller pushes a portrait stream; buyers watch low-latency HLS (LL-HLS) in a browser with a 720/480/360p adaptive bitrate (ABR) ladder |
| Real-time commerce (orange) | Chat, current lot, countdown timer and bids update for every buyer in near real time |
| Replay (grey) | The recorded show is archived to Object Storage and playable from a link |

**Success criteria**

1. LL-HLS glass-to-glass latency of roughly 2–4 s in a desktop browser (measured with a burned-in clock).
2. A bid placed in one browser appears in a second browser in under 500 ms.
3. A duplicate bid (same `Idempotency-Key`) is rejected. A bid at or below the current high bid is rejected.
4. An optional WebRTC "co-host mode" plays the same stream with under 1 s of latency.
5. After the show ends, the replay plays from an Object Storage URL.
6. A seller can go live from a desktop or phone browser via WHIP with no installed software, and buyers see it on LL-HLS.
7. The whole stack is provisioned with `terraform apply` and torn down with `terraform destroy`.

## 2. Scope

**In scope:** single dedicated Linode, Docker Compose, OvenMediaEngine (OME), NATS JetStream, a TypeScript bid API, a static buyer page and seller page, and Object Storage replay.

**Out of scope (substituted or deferred)**

| Reference component | Demo treatment |
|---|---|
| NETINT VPU / Bitmovin ABR | OME software transcode on CPU |
| Akamai AMD edge, HTTP/2 ULL, token auth | Caddy TLS directly on the Linode. AMD can be added later in front of the same origin |
| LiveSwitch QCP | OME WebRTC playback |
| Harmonic MSL5 DVR / clips | Plain recording file synced to Object Storage |
| Edge WebSockets | WebSocket terminated on the Linode |
| Bid clock synced to video program date-time (PDT) | Server-authoritative wall clock. The ~2–3 s LL-HLS offset is shown on screen as a talking point |
| Auth / payments / multi-show | Single anonymous show. Buyers pick a display name |

## 3. Architecture

```mermaid
flowchart LR
  Seller[Seller: OBS / ffmpeg<br/>SRT · RTMP · WHIP] --> OME
  subgraph VM["Linode g6-dedicated-4 · Docker Compose"]
    Caddy[Caddy<br/>TLS · static web · reverse proxy]
    OME[OvenMediaEngine<br/>ABR 720/480/360p<br/>LL-HLS + WebRTC]
    API[bid-api<br/>Fastify + ws]
    NATS[(NATS JetStream)]
    Rec[replay-sync<br/>rclone]
    Caddy --> OME
    Caddy --> API
    API <--> NATS
    OME -- recording files --> Rec
  end
  Rec --> OBJ[(Linode Object Storage)]
  Buyer[Buyer browser<br/>hls.js + WS] <--> Caddy
  SellerUI[Seller stream manager] <--> Caddy
```

### Components

| Unit | Responsibility | Interface | Depends on |
|---|---|---|---|
| `compose/ome` | Ingest, transcode, package LL-HLS and WebRTC, record | SRT :9999/udp, RTMP :1935, WHIP / LL-HLS / WebRTC signaling via :3333 (proxied by Caddy), REST :8081 (internal only) | none |
| `compose/caddy` | TLS (Let's Encrypt on `<ip>.nip.io`), serves `web/`, proxies `/live/*` → OME and `/ws`, `/api/*` → bid-api | HTTPS :443 | OME, bid-api |
| `bid-api/` | WebSocket gateway, bid validation, lot/timer state, recording control | `GET /api/state`, `POST /api/bids`, `POST /api/lots`, `POST /api/timer`, `POST /api/show/{start,stop}`, `WS /ws` | NATS, OME REST |
| `compose/nats` | Durable fan-out for `chat.>`, `bids.>`, `lineup.>`, `timer.>` | NATS :4222 (internal) | none |
| `replay-sync` | Uploads finished recordings to the bucket and writes `replays.json` | rclone → S3 endpoint | Object Storage key |
| `web/` | `index.html` (buyer), `seller.html` (stream manager and **browser WHIP publisher**), plain JS + hls.js | static | Caddy |
| `infra/` | Terraform: instance, firewall, bucket, key, cloud-init | `terraform apply` | `LINODE_TOKEN` |

### Seller browser publishing (WHIP)

`seller.html` can publish without OBS:

1. A "Go live" button calls `getUserMedia({video:{width:720,height:1280,frameRate:30}, audio:true})`, which gives a portrait camera on a phone or webcam. A camera/mic picker is included.
2. An `RTCPeerConnection` with `sendonly` transceivers sets the codec preference to **H.264**, so OME transcodes from H.264 rather than VP8 and Safari on iOS works. Audio is Opus, which OME transcodes to AAC for LL-HLS. The target bitrate is about 2.5 Mbps via `setParameters`.
3. The page sends `POST https://<host>/live/app/stream?direction=whip` with the SDP offer (`Content-Type: application/sdp`) and applies the SDP answer. A "Stop" button sends `DELETE` to the returned `Location` resource and closes the peer connection.
4. ICE uses UDP 10000-10003 to the Linode. On restrictive networks such as corporate Wi-Fi, it falls back to TCP 10000 or TURN/TCP 3478 (`?transport=tcp` is available as a toggle).
5. Requirements: HTTPS (provided by Caddy) and a camera permission prompt. The page shows the connection state (`connecting` / `live` / `failed`) and a local preview.

SRT/RTMP from OBS or ffmpeg is still supported for scripted tests and for higher-quality encoders.

### Bid data flow

1. Buyer clicks Bid. The client sends `POST /api/bids {lotId, amount, bidder}` with an `Idempotency-Key` header (UUID).
2. bid-api checks that the lot is open (timer still running), that `amount` is at least `startPrice` for the first bid and at least `highBid + minIncrement` for later bids, and that the key has not been seen before (in-memory LRU plus a JetStream dedup window via `Nats-Msg-Id`).
3. bid-api publishes to `bids.<lotId>` and updates its in-memory state for that lot.
4. A JetStream consumer in bid-api fans the bid out to every WebSocket client as `{type:"bid", ...}`.
5. The response is `{data:{accepted:true, highBid}}` or `{error:{code:"OUTBID"|"DUPLICATE"|"LOT_CLOSED"}}`.

Chat, lineup and timer events follow the same publish → JetStream → WebSocket fan-out pattern. A timer event carries `endsAt` (epoch milliseconds), so clients count down locally.

### Error handling

- API responses always use the `{ data, error }` shape. Stack traces are never returned to clients. Logs go through `pino`.
- If a WebSocket drops, the client reconnects with backoff and re-fetches `GET /api/state`.
- hls.js recovers from fatal errors by retrying `startLoad`. The player shows an "offline" placeholder when the playlist returns 404.
- If OME is unreachable when a show starts, the API returns `{error:{code:"RECORDER_UNAVAILABLE"}}` and the show still runs.

## 4. Infrastructure

- **Instance:** `g6-dedicated-4` (4 dedicated vCPU / 8 GB), Ubuntu 24.04, default region `us-ord`, SSH key auth only.
- **Firewall:** inbound default is drop. Allowed: 22 (from the operator IP), 80/443 tcp, 1935 tcp, 9999 udp, 3478 tcp/udp, 10000-10003 udp, and 10000 tcp. OME REST 8081 is not exposed.
- **Object Storage:** one bucket, plus an access key scoped to that bucket. Replay objects are public-read.
- **Bootstrap:** cloud-init installs Docker, clones the compose bundle (rendered by Terraform into user-data), writes `.env`, and runs `docker compose up -d`.
- **Cost:** about $36/mo for the instance plus $5/mo for Object Storage. Stop paying with `terraform destroy`.

## 5. Testing

| Level | Test |
|---|---|
| Unit | bid-api bid rules (outbid, duplicate, closed lot) with Vitest |
| Integration (local) | `docker compose up`, then ffmpeg pushes a testsrc stream over SRT. A script checks that the LL-HLS playlist contains `#EXT-X-PART` and three renditions |
| Integration (local) | A Node script opens two WebSocket clients, places bids, and checks fan-out under 500 ms and duplicate rejection |
| Remote smoke | The same two scripts run against `https://<ip>.nip.io` after `terraform apply` |
| Manual | Open the buyer and seller pages in a browser, push from OBS, check latency against the burned-in clock |

## 6. Layout

```
live-commerce-demo/
├── README.md            # demo runbook
├── docs/specs/          # this file
├── infra/               # Terraform + cloud-init
├── compose/             # docker-compose.yml, ome/Server.xml, Caddyfile, nats.conf
├── bid-api/             # TypeScript, Fastify, ws, nats, pino, vitest
├── web/                 # index.html, seller.html, app.js, styles
└── scripts/             # push-test-stream.sh, smoke-hls.mjs, smoke-bids.mjs
```

## 7. Implementation details from research

### Infrastructure (resolved)

| Item | Value |
|---|---|
| Provider | `linode/linode` `~> 4.9`. Auth comes from the `LINODE_TOKEN` environment variable |
| Image | `linode/ubuntu24.04` (supports cloud-init). User data is passed via `metadata { user_data = base64encode(...) }` |
| Plan availability | `g6-dedicated-4` in `us-ord` has not been confirmed. `terraform plan` checks it, and `var.region` is the fallback |
| Firewall | `linode_firewall` attached via `linodes = [...]`, not via `firewall_id` on the instance. Inbound DROP. Port 8081 is opened only to `var.admin_cidr` |
| Bucket | `linode_object_storage_bucket` uses the `region` argument (`cluster` is deprecated). The bucket stays private and each replay object is uploaded with `--acl public-read` |
| S3 endpoint | Read from `linode_object_storage_key.regions_details[*].s3_endpoint`. Expected value: `us-ord-10.linodeobjects.com` (E3) |
| TLS hostname | `<ip>.nip.io` (sslip.io now redirects to nip.io). Caddy issues the certificate via HTTP-01. `var.acme_staging` switches Caddy to the Let's Encrypt staging CA while iterating, to avoid the 5-duplicate-certificates-per-week limit |

### OME (resolved)

| Item | Value |
|---|---|
| Image | `ovenmedialabs/ovenmediaengine:v0.21.0`. A custom `Server.xml` is mounted over `/opt/ovenmediaengine/bin/origin_conf` |
| LL-HLS | `ChunkDuration 0.5`, `SegmentDuration 1`, `PartHoldBack 1.5`, `SegmentCount 10`. The encoder GOP is 1 s or less (`-g 30` at 30 fps), with no B-frames |
| ABR playlist | OutputProfile `abr` with renditions v720 (2.5 Mbps), v480 (1.2 Mbps), v360 (0.7 Mbps), each with AAC audio. Opus is added for WebRTC. `HLSChunklistPathDepth 0` makes chunklist paths relative so they survive Caddy's `/live/` prefix. `WebRtcAutoAbr true` |
| URLs | LL-HLS: `/live/app/stream/abr.m3u8`. WebRTC: `wss://<host>/live/app/stream/abr`. SRT: `srt://<ip>:9999?streamid=default%2Fapp%2Fstream`. RTMP: `rtmp://<ip>:1935/app/stream`. WHIP: `https://<host>/live/app/stream?direction=whip` |
| Proxy | Caddy terminates TLS and serves HTTP/2 to clients. It proxies `/live/*` (prefix stripped) to `http://ome:3333`, including WebSocket upgrade. Player and HLS share an origin, so CORS isn't needed |
| ICE | `OME_HOST_IP=<public IP>` (from Terraform). UDP `10000-10003`, TCP `10000`, TURN/TCP relay `3478` |
| Recording | API enabled on 8081, internal to the Docker network only. Its `AccessToken` comes from `.env`. bid-api calls `app:startRecord` / `app:stopRecord` when the show starts and stops. The FILE publisher writes `.mp4` files to the `records` volume, and replay-sync uploads them with `--acl public-read` |

### Target demo scenario

The seller pushes SRT from the Chicago area to the `us-ord` Linode. Buyers watch from San Francisco (about 50 ms RTT) and Toronto (about 15 ms RTT). A single origin in `us-ord` serves both, so v1 needs no multi-region deployment. Adding AMD in front of this origin is the documented next step if the audience moves beyond North America.
