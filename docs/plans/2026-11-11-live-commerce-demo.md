# Live Commerce Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run an eBay Live–style demo on a single Akamai Cloud Linode in `us-ord`:
- a seller publishes from a browser (WHIP) or OBS (SRT);
- buyers in San Francisco and Toronto watch LL-HLS, chat and bid in real time;
- the show is archived to Object Storage.

**Architecture:** Docker Compose on one VM.
- **OvenMediaEngine (OME):** ingest, 720/480/360p ABR ladder, LL-HLS and WebRTC output, recording.
- **NATS JetStream:** fan-out of chat, bid, lineup and timer events.
- **bid-api** (TypeScript, Fastify, ws): authoritative auction state, with a WebSocket push to every buyer.
- **Caddy:** terminates TLS on `<ip>.nip.io` and serves the static buyer and seller pages.
- **Terraform:** provisions the instance, firewall and bucket.
- **`scripts/deploy.sh`:** rsyncs the bundle to the VM. This replaces the spec's cloud-init compose bootstrap, because Linode `user_data` is capped at 16 KB.

**Tech Stack:**

| Area | Choice |
|---|---|
| Runtime | Node 22, TypeScript (strict, ESM) |
| bid-api libraries | Fastify 5, `@fastify/websocket`, `nats` (nats.js), pino, Vitest |
| Media server | OME `v0.21.0` |
| Bus | NATS 2.10 |
| Proxy / TLS | Caddy 2 |
| Player | hls.js; OvenPlayer for co-host mode |
| Infra | Terraform with `linode/linode ~> 4.9` |
| Replay sync | rclone |

**Spec:** `live-commerce-demo/docs/specs/2026-11-11-live-commerce-demo-design.md`

## Global Constraints

- **Git:** all work goes on branch `feat/live-commerce-demo`, never on `main`. Commit types and scopes follow `<type>(<scope>): ...`, with scope from `api`, `ui`, `infra`.
- **TypeScript:** strict mode, no `any`, no unused imports, ES modules, named exports.
- **API responses:** always `{ data, error }`. Never return stack traces. Log with pino; no `console.log` in bid-api source.
- **OME image:** `ovenmedialabs/ovenmediaengine:v0.21.0`.
- **LL-HLS timing:** `ChunkDuration 0.5`, `SegmentDuration 1`, `PartHoldBack 1.5`, `SegmentCount 10`, `HLSChunklistPathDepth 0`.
- **ABR ladder:**

  | Rendition | Size | Bitrate |
  |---|---|---|
  | v720 | 1280×720 | 2,500,000 |
  | v480 | 854×480 | 1,200,000 |
  | v360 | 640×360 | 700,000 |

  *As built:* only Width is set (720/480/360), so OME preserves the source aspect ratio (portrait 720x1280 / 480x856 / 360x640; landscape 720x408 / 480x272 / 360x204).

  All renditions: H.264, preset `faster`, 30 fps. Audio: AAC 128k (LL-HLS) and Opus 128k (WebRTC). Playlist name `abr`.
- **Public URLs:**

  | Purpose | URL |
  |---|---|
  | LL-HLS playback | `/live/app/stream/abr.m3u8` |
  | WebRTC playback | `wss://<host>/live/app/stream/abr` |
  | WHIP publish | `https://<host>/live/app/stream?direction=whip` |
  | SRT publish | `srt://<ip>:9999?streamid=default%2Fapp%2Fstream` |
  | RTMP publish | `rtmp://<ip>:1935/app/stream` |

- **Ports exposed by the firewall:**
  - TCP 22 (operator CIDR only), 80, 443, 1935, 3478, 10000.
  - UDP 3478, 9999, 10000-10003.
  - Port 8081 (OME API) is never exposed; it is reachable only inside the compose network.
- **Terraform:** provider `linode/linode ~> 4.9`, image `linode/ubuntu24.04`, type `g6-dedicated-4`, `var.region` defaults to `us-ord`. The bucket uses the `region` argument. The firewall attaches via `linodes = [...]`. The S3 endpoint is read from `linode_object_storage_key.regions_details`.
- **Pinned CDN scripts:** load browser libraries from jsdelivr at an exact version published at least two weeks ago, never a floating tag.
- **Success thresholds:** bid fan-out under 500 ms between two clients; LL-HLS latency about 2–4 s.

## Execution Order (operator decision, 2026-11-11)

**Milestone 1: video through Akamai AMD.**
- Run Task 3, then Task 4, Task 5, Task 6 and Task 7, each with the "Milestone 1 scope" trims stated in that task.
- **Deferred to Milestone 2:**
  - Task 1 and Task 2 (auction and bid-api).
  - Every chat, bid, lot, timer or WebSocket element in Tasks 3–6, plus recording and replay. Recording is triggered through bid-api, so it waits too.
- Review Focus items 1–5 below belong to Milestone 2.
- The Terraform Object Storage bucket stays in Task 5, so Milestone 2 needs no infrastructure change.

## Review Focus

1. **Two buyers bid the same amount at the same moment.** Exactly one is accepted; the other gets `OUTBID`. Covered by a test in Task 1.
2. **A bid arrives a few ms after `endsAt`.** It gets `LOT_CLOSED`, judged by the server clock, never the client's. Covered by a test in Task 1.
3. **Malformed bid amounts** (string, negative, NaN, non-integer cents, over 1,000,000). These return `INVALID` with HTTP 400 rather than crashing or being accepted. Covered by tests in Tasks 1 and 2.
4. **Chat name or text containing HTML or script.** The server trims and length-limits it (name ≤ 24, text ≤ 280), and the pages render it with `textContent` only. Covered by a test in Task 2 and a check in Task 4.
5. **A buyer calls a seller-only endpoint** (`/api/lots`, `/api/timer`, `/api/show/*`) without `X-Seller-Key`. It gets 401 `UNAUTHORIZED`. Covered by a test in Task 2.

---

### Task 1: Auction domain (pure logic)

**Files:**
- Create: `live-commerce-demo/bid-api/package.json`, `tsconfig.json`, `vitest.config.ts`
- Create: `live-commerce-demo/bid-api/src/auction.ts`
- Test: `live-commerce-demo/bid-api/test/auction.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Lot = { id: string; title: string; startPrice: number; minIncrement: number;
    highBid: number | null; highBidder: string | null; endsAt: number | null };
  export type AuctionState = { live: boolean; currentLotId: string | null; lots: Lot[] };
  export type BidInput = { lotId: string; amount: unknown; bidder: string; idempotencyKey: string; now: number };
  export type BidErrorCode = 'OUTBID' | 'DUPLICATE' | 'LOT_CLOSED' | 'NO_SUCH_LOT' | 'INVALID';
  export type BidResult = { ok: true; lot: Lot } | { ok: false; code: BidErrorCode };
  export class Auction {
    addLot(input: { title: string; startPrice: number; minIncrement: number }): Lot; // id = `lot-${n}`, becomes current
    startTimer(lotId: string, seconds: number, now: number): Lot | null;             // sets endsAt = now + seconds*1000
    placeBid(input: BidInput): BidResult;
    setLive(live: boolean): void;
    state(): AuctionState;
  }
  ```
- Rules:
  - Amounts are integer dollars, `1 ≤ amount ≤ 1_000_000`. Anything else is `INVALID`.
  - The first bid must be `≥ startPrice`. Later bids must be `≥ highBid + minIncrement`. Otherwise `OUTBID`.
  - A lot is open iff `endsAt !== null && now < endsAt`. Otherwise `LOT_CLOSED`.
  - A previously seen `idempotencyKey` returns `DUPLICATE`. Keep a bounded set of the last 10,000 keys, insertion-ordered (a Map works).
  - Check order: `INVALID` → `NO_SUCH_LOT` → `DUPLICATE` → `LOT_CLOSED` → `OUTBID`.
  - Record the key only after validation passes, so a rejected bid can be retried with the same key.

- [ ] **Step 1:** Create the branch `git checkout -b feat/live-commerce-demo`. Scaffold `bid-api` with npm, using `"type":"module"`, TypeScript strict and Vitest.
- [ ] **Step 2: Write failing tests** in `test/auction.test.ts`:
  - `accepts first bid at startPrice`: lot `{startPrice:10,minIncrement:1}`, timer 30s at `now=0`, bid 10 at `now=1000` → `ok:true`, `lot.highBid===10`.
  - `rejects bid below highBid+minIncrement as OUTBID`: after 10, a bid of 10 → `OUTBID`; a bid of 11 → ok.
  - `same amount twice in a row: second is OUTBID` (Review Focus 1).
  - `rejects bid at or after endsAt as LOT_CLOSED`: timer 30s at `now=0`; bid at `now=30000` → `LOT_CLOSED`; at `29999` → ok (Review Focus 2).
  - `rejects bid when timer never started as LOT_CLOSED`.
  - `rejects reused idempotencyKey as DUPLICATE`.
  - `allows retry with same key after a rejected bid`: first bid with key `k` is `OUTBID`, then a valid bid with `k` is ok.
  - `rejects malformed amounts as INVALID`: `'12'`, `-5`, `NaN`, `10.5`, `1_000_001`, `undefined` (Review Focus 3).
  - `returns NO_SUCH_LOT for unknown lotId`.
- [ ] **Step 3:** Run `cd live-commerce-demo/bid-api && npx vitest run`. Expected: FAIL, because `Auction` is not exported.
- [ ] **Step 4:** Implement `Auction` in `src/auction.ts` according to the rules above.
- [ ] **Step 5:** Run `npx vitest run`. Expected: all tests PASS. Also run `npx tsc --noEmit`, which should exit 0.
- [ ] **Step 6:** Commit `feat(api): auction domain with bid rules`.

---

### Task 2: bid-api server (HTTP, WebSocket, NATS, OME recorder)

**Files:**
- Create: `bid-api/src/bus.ts`, `bid-api/src/recorder.ts`, `bid-api/src/server.ts`, `bid-api/src/main.ts`, `bid-api/Dockerfile`
- Test: `bid-api/test/server.test.ts`

**Interfaces:**
- Consumes: `Auction` from Task 1.
- Produces:
  ```ts
  // bus.ts
  export type DemoEvent =
    | { type: 'bid'; lotId: string; amount: number; bidder: string; at: number }
    | { type: 'chat'; name: string; text: string; at: number }
    | { type: 'lot'; lot: Lot }
    | { type: 'timer'; lotId: string; endsAt: number }
    | { type: 'show'; live: boolean };
  export interface Bus {
    publish(subject: string, event: DemoEvent, msgId?: string): Promise<void>;
    onEvent(handler: (event: DemoEvent) => void): void;
    close(): Promise<void>;
  }
  export function createMemoryBus(): Bus;                   // tests; delivers synchronously
  export async function createNatsBus(url: string): Promise<Bus>;
  // createNatsBus: JetStream stream 'DEMO', subjects ['bids.>','chat.>','lineup.>','timer.>','show.>'],
  // duplicate_window 2 min, msgId -> Nats-Msg-Id. Ordered consumer with DeliverPolicy.New.

  // recorder.ts
  export interface Recorder { start(): Promise<void>; stop(): Promise<void> }
  export function createOmeRecorder(opts: { baseUrl: string; accessToken: string }): Recorder;
  // POST {baseUrl}/v1/vhosts/default/apps/app:startRecord   body {"id":"show","stream":{"name":"stream"}}
  // POST {baseUrl}/v1/vhosts/default/apps/app:stopRecord    body {"id":"show"}
  // Authorization: Basic base64(accessToken)
  export function createNoopRecorder(): Recorder;

  // server.ts
  export function buildServer(deps: { auction: Auction; bus: Bus; recorder: Recorder;
    sellerKey: string; now?: () => number }): FastifyInstance;
  ```
- **Subjects:** `bids.<lotId>`, `chat.main`, `lineup.current`, `timer.<lotId>`, `show.state`.

- **HTTP contract.** Every response is `{data}` or `{error:{code,message}}`.

  | Method / path | Body | Responses |
  |---|---|---|
  | `GET /api/health` | none | 200 `{data:{ok:true}}` |
  | `GET /api/state` | none | 200 `{data: AuctionState, serverNow}` |
  | `POST /api/bids` | header `Idempotency-Key`, `{lotId, amount, bidder}` | 200 `{data:{accepted:true, highBid}}`. `INVALID` → 400. `NO_SUCH_LOT` → 404. `OUTBID`, `DUPLICATE`, `LOT_CLOSED` → 409. Missing header → 400 `INVALID`. |
  | `POST /api/chat` | `{name, text}` | Trims both, rejects empty with 400. Truncates name to 24 and text to 280. Publishes `chat.main`. |
  | `POST /api/lots` | `{title, startPrice, minIncrement}` | Seller only. Publishes `lineup.current`. |
  | `POST /api/timer` | `{lotId, seconds}` (5–600) | Seller only. Publishes `timer.<lotId>`. |
  | `POST /api/show/start` | none | Seller only. Calls `recorder.start()`. On failure it still sets live and returns `{data:{live:true}, error:{code:'RECORDER_UNAVAILABLE'}}`. Publishes `show.state`. |
  | `POST /api/show/stop` | none | Seller only. Mirrors start. |
  | `GET /ws` | none | WebSocket. Sends `{type:'hello', state, serverNow}` on connect, then every bus `DemoEvent` as JSON. Ignores client messages. |

  "Seller only" means the request needs `X-Seller-Key` equal to `deps.sellerKey`, otherwise 401 `UNAUTHORIZED`.

  An accepted bid is published to the bus with `msgId = Idempotency-Key`. Only bus events reach WebSocket clients, so every client, including the bidder, sees the update through the same path.

- **`main.ts`:**
  - Reads env: `PORT` (8080), `NATS_URL`, `OME_API_URL`, `OME_ACCESS_TOKEN`, `SELLER_KEY` (required, so the process exits 1 if missing).
  - Uses the noop recorder when `OME_API_URL` is unset.
  - Listens on `0.0.0.0`.
- **Dockerfile:** multi-stage `node:22-alpine`, compiled with `tsc` to `dist/`, `CMD ["node","dist/main.js"]`.

- [ ] **Step 1: Write failing tests** in `test/server.test.ts`, using `createMemoryBus`, a fake recorder and an injected `now`:
  - `GET /api/state returns {data}`.
  - `POST /api/lots without X-Seller-Key → 401 UNAUTHORIZED` (Review Focus 5). Do the same for `/api/timer` and `/api/show/start`.
  - `full bid flow`: create a lot, start the timer, bid → 200 `accepted:true`. Repeat the same Idempotency-Key → 409 `DUPLICATE`.
  - `bid amount "abc" → 400 INVALID` (Review Focus 3).
  - `missing Idempotency-Key → 400 INVALID`.
  - `chat trims and truncates`: name of 40 chars → event name length 24. Text of 300 chars → length 280. Text `'   '` → 400 (Review Focus 4).
  - `show/start with failing recorder → live true + RECORDER_UNAVAILABLE`.
  - `ws fan-out`:
    - Start the server on port 0 and connect two `ws` clients. Both receive `hello`.
    - Place a bid through HTTP. Both receive `{type:'bid', amount}` within 500 ms.
- [ ] **Step 2:** Run `npx vitest run test/server.test.ts`. Expected: FAIL, because the module is not found.
- [ ] **Step 3:** Implement `bus.ts` (memory and NATS), `recorder.ts`, `server.ts` and `main.ts` to the interfaces above.
- [ ] **Step 4:** Run `npx vitest run && npx tsc --noEmit`. Expected: all tests PASS and tsc exits 0.
- [ ] **Step 5:** Run `docker build -t bid-api:dev live-commerce-demo/bid-api`. Expected: the build succeeds.
- [ ] **Step 6:** Commit `feat(api): fastify bid-api with ws fan-out, nats bus, ome recorder`.

---

### Task 3: Compose stack (OME, NATS, Caddy, replay-sync)

> **As built:** NATS is configured with command flags (`-js -sd /data -m 8222`) instead of `compose/nats/nats.conf`. Recording and replay (`replay-sync`) remain deferred.

> **Milestone 1 scope:**
> - Build only the `ome` and `caddy` services, plus `Server.xml`, the `Caddyfile`, `.env.example` (only the `SITE_HOST`, `ACME_CA`, `OME_HOST_IP` and `OME_ACCESS_TOKEN` keys), `push-test-stream.sh` and `smoke-hls.mjs`.
> - Leave out `nats`, `bid-api`, `replay-sync`, and the Caddy routes for `/api/*`, `/ws` and `/replays.json`.
> - Keep the OME FILE publisher and API config in `Server.xml`, since it's harmless and Milestone 2 uses it.
> - Mount `../web` read-only into Caddy. Create `web/index.html` as a one-line placeholder if Task 4 hasn't written it yet.
> - **Step 3's check becomes:**
>   - `docker compose ps` shows `ome` and `caddy` running.
>   - `curl -sk -o /dev/null -w '%{http_code}' https://localhost/` returns `200`.

**Files:**
- Create in `live-commerce-demo/compose/`:
  - `docker-compose.yml`
  - `.env.example`
  - `ome/Server.xml`
  - `Caddyfile`
  - `nats/nats.conf`
  - `replay-sync/Dockerfile`, `replay-sync/sync.sh`
- Create: `live-commerce-demo/scripts/push-test-stream.sh`, `live-commerce-demo/scripts/smoke-hls.mjs`

**Interfaces:**
- Consumes: the `bid-api` Dockerfile from Task 2 (`build: ../bid-api`, port 8080), and `web/` from Task 4 (mounted read-only into Caddy at `/srv`).
- Produces:
  - **`.env` keys:**
    - `SITE_HOST`: `localhost` locally, `<ip>.nip.io` remotely.
    - `ACME_CA`: empty for production Let's Encrypt, or the LE staging URL.
    - `OME_HOST_IP`, `OME_ACCESS_TOKEN`, `SELLER_KEY`.
    - `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  - **Caddy routes on `{$SITE_HOST}`:**
    - `/live/*`: strip the prefix and proxy to `ome:3333`, including WebSocket upgrades.
    - `/api/*` and `/ws`: proxy to `bid-api:8080`.
    - `/replays.json`: served from the shared `replays` volume.
    - Everything else: `file_server` from `/srv`.
    - Locally, use `tls internal` when `SITE_HOST=localhost`.
  - **`push-test-stream.sh <host> [srt|rtmp]`:** ffmpeg pushes `testsrc2` at 1280×720, 30 fps, with a burned-in `drawtext` wall clock and a 1 kHz sine tone. Encoding: `-tune zerolatency -g 30 -keyint_min 30 -sc_threshold 0`. It pushes to the SRT or RTMP URL from Global Constraints.
  - **`smoke-hls.mjs <baseUrl>`:**
    - Fetches `/live/app/stream/abr.m3u8` and asserts it has 3 `#EXT-X-STREAM-INF` entries.
    - Fetches the first variant and asserts it has `#EXT-X-PART` with `DURATION=0.5` (±0.05) and `#EXT-X-SERVER-CONTROL` with `CAN-BLOCK-RELOAD=YES`.
    - Exits 0 or 1.

- **OME `Server.xml`:**
  - Start from the v0.21.0 `misc/conf_examples/Origin.xml`.
  - Enable RTMP, SRT and WebRTC/WHIP providers.
  - Set LL-HLS values from Global Constraints, with `CreateDefaultPlaylist true`.
  - Use the `abr` OutputProfile from Global Constraints with `WebRtcAutoAbr true`.
  - Add a FILE publisher: RootPath `/opt/ovenmediaengine/records`, FilePath `/${Stream}/${StartTime:YYYYMMDDhhmmss}.mp4`.
  - Enable the API on 8081 with `AccessToken ${env:OME_ACCESS_TOKEN}`.
  - Set ICE candidates to `${env:OME_HOST_IP}:10000-10003/udp` and `${env:OME_HOST_IP}:10000/tcp`, with TcpRelay `${env:OME_HOST_IP}:3478`.
  - Mount the file over `/opt/ovenmediaengine/bin/origin_conf/Server.xml`.
- **Compose ports:**
  - ome: 1935, 9999/udp, 3478, 10000-10003/udp, 10000/tcp. Not 3333 or 8081.
  - caddy: 80, 443.
  - nats and bid-api: no host ports.
- **NATS:** `nats:2.10-alpine` with `-js` and a data volume.
- **replay-sync `sync.sh`:**
  - Every 30 s, find `*.mp4` files under the records volume that haven't been modified for 60 s or more and aren't listed in `/replays/uploaded.txt`.
  - Upload each with `rclone copyto --s3-acl public-read` to `s3:$S3_BUCKET/replays/<file>`.
  - Append `{"url":"https://$S3_BUCKET.$S3_ENDPOINT/replays/<file>","at":<epoch>}` to `/replays/replays.json`, a JSON array rewritten atomically.
  - If `S3_BUCKET` is empty, log `replay-sync disabled` and sleep forever.
- **Apple Silicon:** if `ovenmedialabs/ovenmediaengine:v0.21.0` has no arm64 manifest (`docker manifest inspect`), set `platform: linux/amd64` on ome locally. If emulated transcoding can't keep real time, the local smoke test may lag, and the ABR check is finally confirmed on the Linode in Task 6. Note this in the README.

- [ ] **Step 1:** Write `docker-compose.yml`, `Server.xml`, `Caddyfile`, `nats.conf`, `.env.example` and replay-sync.
- [ ] **Step 2:** Run `cd live-commerce-demo/compose && cp .env.example .env && docker compose config -q`. Expected: exit 0.
- [ ] **Step 3:** Run `docker compose up -d --build && docker compose ps`. Expected: all five services `running`. `curl -sk https://localhost/api/health` returns `{"data":{"ok":true}}`.
- [ ] **Step 4:** Write `push-test-stream.sh` and `smoke-hls.mjs`. Run `scripts/push-test-stream.sh localhost srt &`, wait 10 s, then run `NODE_TLS_REJECT_UNAUTHORIZED=0 node scripts/smoke-hls.mjs https://localhost`. Expected: exit 0 and it prints the 3 variants.
- [ ] **Step 5:** Run `docker compose logs ome | grep -i error`. Expected: no config-parse errors. Then stop ffmpeg.
- [ ] **Step 6:** Commit `feat(infra): compose stack with OME LL-HLS ABR, NATS, Caddy, replay-sync`.

---

### Task 4: Web pages (buyer, seller and WHIP)

> **Milestone 1 scope:** video only. Build:
> - `index.html` (landing page).
> - `buyer.html`: the player, latency badge, rendition label, offline overlay with retry, and co-host WebRTC toggle.
> - `seller.html`:
>   - Go live via WHIP, with camera/mic pickers, the state pill and the TCP fallback.
>   - The "You're sending" and "Buyers see" monitors.
>   - The OBS/SRT instructions panel.
> - `styles.css`, `whip.js`, and a minimal `player.js` that exports `attachHls(videoEl, url, { onLatency, onLevel, onOffline })`. Both pages share `player.js`.
>
> Leave out:
> - `api.js` and `smoke-bids.mjs`.
> - The lot card, bid button, chat, seller key field, show controls, lot/timer form, feeds and replay list.
>
> **Step 1 becomes:** write `whip.js` and `player.js`. **Step 3 drops** the chat and bid checks and keeps the playback, latency and console checks.

**Files:**
- Create in `live-commerce-demo/web/`: `index.html` (landing page with two links), `buyer.html`, `seller.html`, `styles.css`
- Create in `live-commerce-demo/web/js/`: `api.js`, `buyer.js`, `seller.js`, `whip.js`
- Create: `live-commerce-demo/scripts/smoke-bids.mjs`

**Interfaces:**
- Consumes: the HTTP and WS contract from Task 2, and the URLs from Global Constraints.
- Produces:
  ```js
  // api.js
  export function connectEvents(onEvent, onState)  // WS /ws; reconnect with backoff 0.5s→8s; on (re)connect onState(hello.state); returns {close()}
  export async function placeBid({lotId, amount, bidder}) // POST /api/bids with crypto.randomUUID() Idempotency-Key → {data}|{error}
  export async function sendChat({name, text})
  export async function sellerCall(path, body, sellerKey) // adds X-Seller-Key
  // whip.js
  export async function publishWhip(stream, url, { maxBitrate = 2_500_000 } = {}) // → { pc, stop(): Promise<void> }
  ```
- **whip.js:**
  - Add `sendonly` transceivers for the tracks.
  - Call `setCodecPreferences` with H.264 first, taken from `RTCRtpSender.getCapabilities('video')`.
  - Set `encodings[0].maxBitrate`.
  - Create the offer and wait for ICE gathering to complete, with a 2 s cap.
  - `POST` the SDP with `Content-Type: application/sdp`. Fail on a non-201 response.
  - Apply the answer and keep the `Location` header.
  - `stop()` sends `DELETE` to the `Location`, tolerating errors, then closes the peer connection.

- **Landing page (`index.html`):** two large links, "I'm selling → `/seller.html`" and "I'm buying → `/buyer.html`", with no other logic.
- **Buyer page (`buyer.html`):** pull only. It never requests the camera.
  - **Layout:** a portrait 9:16 player.
  - **Playback:**
    - hls.js (pinned) with `lowLatencyMode:true`, `backBufferLength: 30`, loading `/live/app/stream/abr.m3u8`.
    - On a manifest 404 or a fatal network error, show an "Offline — waiting for seller" overlay and retry every 3 s.
  - **Overlay:** a latency badge (`hls.latency` to one decimal) and a current-rendition label.
  - **Lot card:** title, high bid, high bidder, and a countdown computed from `endsAt` with the clock offset `serverNow - Date.now()` taken from `hello`.
  - **Bidding:** a Bid button for `highBid + minIncrement`, or `startPrice` when there are no bids. It shows inline error text for `OUTBID`, `LOT_CLOSED` and `DUPLICATE`.
  - **Chat:** a list plus an input. The display name is asked once and kept in `localStorage`, wrapped in try/catch.
  - **Co-host toggle:** switches to OvenPlayer WebRTC on `wss://<host>/live/app/stream/abr`.
  - **Security:** all user strings go in via `textContent` (Review Focus 4).
- **Seller page (`seller.html`):**
  - A seller key field, stored in `sessionStorage` with try/catch.
  - **Go live (browser):** camera and mic selectors, then `getUserMedia({video:{width:{ideal:720},height:{ideal:1280},frameRate:30},audio:true})`, then `publishWhip`. A state pill shows connecting / live / failed. A "TCP fallback" checkbox appends `&transport=tcp` to the WHIP URL.
  - **Two monitors side by side** (stacked on screens narrower than 768 px):
    - **"You're sending":** the local muted `getUserMedia` preview. It shows the outgoing resolution and the bitrate from `pc.getStats()` (`outbound-rtp` `bytesSent` delta per second), refreshed every 1 s. When the seller pushes from OBS/SRT instead, this panel shows the SRT/RTMP instructions.
    - **"Buyers see":** a muted hls.js player on `/live/app/stream/abr.m3u8`, the same pull path as `buyer.html`. It has the latency badge, current rendition, and the same offline overlay and retry. This confirms the stream is reaching Chicago and being packaged, whichever way the seller publishes.
  - An OBS/SRT instructions panel showing the SRT and RTMP URLs.
  - **Show controls:** Start show / Stop show, which call `/api/show/*` and show `RECORDER_UNAVAILABLE` as a warning.
  - **Lots and timer:** a form to add a lot and a "Start 30 s timer" button.
  - **Feeds:** a live chat feed and bid feed, plus a replay list fetched from `/replays.json`.
- **`smoke-bids.mjs <baseUrl> <sellerKey>`:**
  - Opens two WebSocket clients.
  - Creates a lot as the seller and starts a 30 s timer.
  - Client A bids `startPrice`. Asserts B receives that bid event within 500 ms, and prints the measured ms.
  - Re-posts with the same key and asserts 409 `DUPLICATE`.
  - Posts the same amount with a new key and asserts 409 `OUTBID`.
  - Exits 0 or 1.

- [ ] **Step 1:** Write `api.js`, `whip.js` and `smoke-bids.mjs`. With the stack running, run `NODE_TLS_REJECT_UNAUTHORIZED=0 node scripts/smoke-bids.mjs https://localhost $SELLER_KEY`. Expected: exit 0 and a fan-out time printed under 500 ms.
- [ ] **Step 2:** Write the buyer and seller pages, `buyer.js`, `seller.js` and `styles.css`. The layout must work at 375 px width.
- [ ] **Step 3:** Browser check via the in-app browser at `https://localhost` (accept the internal certificate):
  - With the test stream from Task 3 running, `buyer.html` plays and the latency badge reads under 5 s.
  - Chat containing `<img src=x onerror=alert(1)>` shows as literal text.
  - A bid from a second tab appears in the first tab.
  - `read_console_messages` shows no errors.
- [ ] **Step 4:** Check the seller page in the in-app browser.
  - With the SRT test stream running, the "Buyers see" monitor on `seller.html` plays it.
  - If camera permission is available in the pane: Go live, the state becomes `live`, the "You're sending" bitrate is above 0, and `buyer.html` in another tab shows the camera feed.
  - If camera permission is unavailable, record that the WHIP check was skipped locally; it is checked on the Linode in Task 6.
- [ ] **Step 5:** Commit `feat(ui): buyer + seller pages with LL-HLS, bids, chat and browser WHIP`.

---

### Task 5: Terraform and deploy script

**Files:**
- Create in `live-commerce-demo/infra/`: `versions.tf`, `variables.tf`, `main.tf`, `outputs.tf`, `cloud-init.yaml.tftpl`, `terraform.tfvars.example`
- Create: `live-commerce-demo/scripts/deploy.sh`, `live-commerce-demo/README.md`
- Modify: `.gitignore`, adding `*.tfstate*`, `.terraform/`, `terraform.tfvars` and `compose/.env`

**Interfaces:**
- Consumes: the compose bundle from Tasks 2–4.
- Produces:
  - **Variables:**
    - `region` (`us-ord`), `instance_type` (`g6-dedicated-4`).
    - `ssh_public_key_path` (`~/.ssh/id_ed25519.pub`).
    - `admin_cidr`, required, used for port 22.
    - `acme_staging` (bool, default `true`).
    - `bucket_label` (`live-commerce-replay-<random suffix>`).
  - **Resources:**
    - `linode_instance.demo` with `metadata.user_data` from the cloud-init template.
    - `linode_firewall.demo`: ports from Global Constraints, inbound DROP, `linodes = [linode_instance.demo.id]`.
    - `linode_object_storage_bucket.replay` (`region = var.region`, `acl = "private"`).
    - `linode_object_storage_key.replay` (bucket-scoped `read_write`).
    - `random_password` for `ome_access_token` and `seller_key`.
  - **Outputs:**
    - `ipv4`
    - `site_host` (`"${ip}.nip.io"`)
    - `seller_key` (sensitive)
    - `s3_endpoint` (from the key's `regions_details`)
    - `env_file` (sensitive): the full `.env` content.
  - **cloud-init:** installs Docker Engine and the compose plugin from Docker's apt repo, creates `/opt/live-commerce`, and enables unattended upgrades. It runs nothing else.
  - **`deploy.sh`:**
    - Runs `terraform -chdir=infra output -raw env_file > compose/.env`.
    - Waits for `cloud-init status --wait` over SSH.
    - Runs `rsync -az --delete compose bid-api web root@<ip>:/opt/live-commerce/`.
    - Runs `ssh root@<ip> 'cd /opt/live-commerce/compose && docker compose up -d --build'`.
    - Prints the buyer URL, seller URL and SRT URL.

- [ ] **Step 1:** Write the Terraform files and `cloud-init.yaml.tftpl`.
- [ ] **Step 2:** Run `terraform -chdir=live-commerce-demo/infra init && terraform -chdir=live-commerce-demo/infra validate`. Expected: `Success! The configuration is valid.`
- [ ] **Step 3:** With `LINODE_TOKEN` exported, run `terraform -chdir=live-commerce-demo/infra plan -var admin_cidr=<your ip>/32`. Expected: 6–7 resources to add and no errors. If the plan or API says `g6-dedicated-4` isn't available in `us-ord`, stop and report. **Do not run `apply` in this task.**
- [ ] **Step 4:** Write `deploy.sh` and `README.md`. The README is the runbook: prerequisites, local run, deploy, demo script (seller on phone, buyers in two cities), teardown with `terraform destroy`, and costs.
- [ ] **Step 5:** Run `shellcheck scripts/*.sh`. Expected: no errors.
- [ ] **Step 6:** Commit `feat(infra): terraform for linode instance, firewall, object storage + deploy script`.

---

### Task 6: Deploy to Linode and remote verification (needs operator approval)

> **Milestone 1 scope:**
> - Skip Step 4 (`smoke-bids`).
> - In Step 2, check `curl -s -o /dev/null -w '%{http_code}' https://<site_host>/` returns 200, instead of `/api/health`.
> - In Step 6, skip the start/stop-show and replay checks.

**Gate:** the operator must explicitly approve `terraform apply` in chat. It creates billable resources, about $36/mo plus $5/mo.

- [ ] **Step 1:** Run `terraform -chdir=live-commerce-demo/infra apply -var admin_cidr=<ip>/32`, with `acme_staging=true` for the first run. Expected: outputs `ipv4` and `site_host`.
- [ ] **Step 2:** Run `scripts/deploy.sh`. Expected: it prints the URLs. `curl -sk https://<site_host>/api/health` returns ok.
- [ ] **Step 3:** Run `scripts/push-test-stream.sh <ipv4> srt &`, then `NODE_TLS_REJECT_UNAUTHORIZED=0 node scripts/smoke-hls.mjs https://<site_host>`. Expected: 3 variants, with parts of 0.5 s.
- [ ] **Step 4:** Run `node scripts/smoke-bids.mjs https://<site_host> <seller_key>`. Expected: exit 0 and fan-out under 500 ms.
- [ ] **Step 5:** Re-apply with `-var acme_staging=false`, then re-run `deploy.sh`. Confirm a trusted certificate with `curl -sI https://<site_host>`, which should succeed without `-k`.
- [ ] **Step 6:** Manual checks by the operator:
  - Go live from the phone via `seller.html` (WHIP).
  - Open the buyer page from two networks.
  - Read latency from the burned-in clock. Target: LL-HLS about 2–4 s, and co-host mode (WebRTC) under 1 s.
  - Start and stop the show, and confirm a replay URL appears in `/replays.json` within about 2 minutes and plays.
- [ ] **Step 7:** Commit any fixes with `fix(...)`. Record the measured latency and fan-out in the README.

---

### Task 7: Akamai AMD in front of the LL-HLS origin (staging first; needs operator inputs)

**Gate:**
- Requires `~/.edgerc` with PAPI and CPS access, contract and group IDs, a hostname on an operator-controlled domain (`var LIVE_HOST`), and the Task 6 origin running.
- Production activation requires explicit operator approval in chat after the staging validation passes.

**Files:**
- Create in `live-commerce-demo/akamai/`: `property/rules.json`, `property/variables.json`, `README.md`
- Modify: `web/js/buyer.js`. The playback base URL comes from `window.LIVE_HLS_BASE`, set in `web/config.js` (default `/live`). `deploy.sh` writes `config.js` from the `.env` key `LIVE_HLS_BASE`.

**Interfaces:**
- Consumes: the Task 6 origin `https://<ip>.nip.io/live/...` (Caddy, HTTP/2, trusted Let's Encrypt certificate).
- Produces:
  - An AMD property `live-commerce-demo` with an Enhanced TLS edge hostname `<LIVE_HOST>.edgekey.net` and a Default DV certificate.
  - Buyers play `https://<LIVE_HOST>/live/app/stream/abr.m3u8`.

**Property rules:**
- **Product:** Adaptive Media Delivery, live, segmented media mode HLS, ultra-low-latency settings enabled.
- **Origin:** `<ip>.nip.io`, HTTPS 443, forward Host header = origin hostname, cache key hostname = origin.
- **Protocols:** HTTP/2 enabled.
- **Cache key:** includes the query string, so `_HLS_msn` and `_HLS_part` are kept and every blocking-reload request is distinct.
- **Caching:**
  - `*.m3u8`: max-age 1 s, honour origin `Cache-Control`.
  - Parts and segments: 30 s.
- **Path:** matches `/live/*` only. Everything else returns 403 at the edge.
- **CORS:** allow `Access-Control-Allow-Origin: https://<ip>.nip.io`, the page origin.

- [ ] **Step 1:** Install the `akamai` CLI with the `property-manager` package. Verify with `akamai pm lg` (lists groups) using the operator's `.edgerc` section.
- [ ] **Step 2:** Create the property, CP code, edge hostname and Default DV certificate. Write `rules.json` with the rules above, and update and save the version.
- [ ] **Step 3:** Activate on **staging**: `akamai pm activate --network staging`. Wait for `ACTIVE`.
- [ ] **Step 4:** Validate on staging:
  - Resolve `<LIVE_HOST>.edgekey-staging.net` and set it in a hosts-file override for `<LIVE_HOST>`.
  - Run `node scripts/smoke-hls.mjs https://<LIVE_HOST>`. Expected: 3 variants and 0.5 s parts.
  - Run `curl -sI "https://<LIVE_HOST>/live/app/stream/abr.m3u8" -H "Pragma: akamai-x-cache-on"`. Expected: an `X-Cache` header present.
  - Check that two consecutive part requests from two clients produce one origin hit (Caddy access log).
- [ ] **Step 5:** Hand the staging results to the operator and **ask: "Has this been validated on staging? Activate to production?"** Only on an explicit yes, run `akamai pm activate --network production`, then the operator adds the CNAME `<LIVE_HOST> → <LIVE_HOST>.edgekey.net`.
- [ ] **Step 6:** Set `LIVE_HLS_BASE=https://<LIVE_HOST>/live`, re-run `deploy.sh`, and check that `buyer.html` plays via Akamai (DevTools shows the `<LIVE_HOST>` requests). Record latency from Toronto and SF against direct-origin latency in the README.
- [ ] **Step 7:** Commit `feat(akamai): AMD LL-HLS delivery property (staging-validated)`.
