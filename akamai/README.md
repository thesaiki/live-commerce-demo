# Akamai Adaptive Media Delivery (AMD) for LL-HLS

HLS playback is delivered through an AMD property built by hand in Control Center. WHIP ingest and the WebRTC co-host path stay direct to the Linode VM (not cacheable).

## As built (v1, active on production)

Values shown as `your-…` are placeholders. Replace them with your own property name, CP code, Akamai hostname and VM public IP (`terraform -chdir=infra output -raw ipv4`).

| Item | Value |
|------|-------|
| Property | `your-property-name` |
| Hostname | `your-hostname.akamaized.net` (shared akamaized.net cert, no DNS needed) |
| CP code | your-cp-code |
| Origin | `your-vm-ip.nip.io`, HTTPS 443 |
| Origin Host header | Forward Host = origin hostname (the origin's Caddy only answers for that name/SNI) |
| Path | `/live/*` |

Note: the origin hostname embeds the VM IP. If the VM is re-created, update the property origin.

## Validation (production edge)

- `smoke-hls` OK.
- Parts are cached (2nd request returns TCP_HIT).
- Cache key drops OME's per-viewer `session` query param (good).
- `Access-Control-Allow-Origin: *`.

## Open issues and fixes for v2

| # | Issue | Fix |
|---|-------|-----|
| a | Cache key ignores ALL query params, including `_HLS_msn` / `_HLS_part`. A blocking reload for msn=91 part=2 returned a cached playlist without that part. | Include only `_HLS_msn`, `_HLS_part`, `_HLS_skip` in the cache key; forward all params to origin. |
| b | Edge negotiates HTTP/1.1. | Add the HTTP/2 behavior. |
| c | Playlist 404s may be cached for a long time. | Turn Cache Error Responses off, or set ~1-2 s for `*.m3u8`. |

Activate v2 on staging first and test with a pinned edge IP (get it via `dig +short your-hostname.akamaized-staging.net`):

```bash
curl --resolve your-hostname.akamaized.net:443:<staging edge IP> \
  "https://your-hostname.akamaized.net/live/app/stream/abr.m3u8"
```

## Testing

Run from the `live-commerce-demo/` directory:

```bash
node scripts/smoke-hls.mjs https://your-hostname.akamaized.net
```

Debug with Akamai pragma request headers: `akamai-x-cache-on, akamai-x-get-true-cache-key, akamai-x-get-extracted-values`.

## Deploy with the CDN base URL

```bash
LIVE_HLS_BASE=https://your-hostname.akamaized.net/live scripts/deploy.sh
```

`deploy.sh` accepts only `/live` (default) or `https://<host>/live`, and writes `/opt/live-commerce/web/config.js` on the VM after every rsync. When `LIVE_HLS_BASE` is unset it reuses the value already in that file, so plain redeploys keep the CDN path. The committed `web/config.js` stays `/live` for local use.
