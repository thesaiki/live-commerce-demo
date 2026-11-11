# Live Commerce Demo

Live video commerce demo: a seller streams from a phone (SRT or browser WHIP), OvenMediaEngine (OME) packages it as LL-HLS ABR and WebRTC, Caddy serves the buyer/seller pages with automatic TLS. Runs on one Akamai Cloud (Linode) VM in `us-ord`; designed to sit behind Akamai AMD later.

## Prerequisites

- Docker Desktop (local run), Terraform >= 1.5, `rsync`, `ssh`.
- An Akamai Cloud API token exported as `LINODE_TOKEN` (never commit it, never put it in tfvars).
- An SSH key at `~/.ssh/id_ed25519.pub` (or set `ssh_public_key_path`).

## Run locally

```bash
cd compose
cp .env.example .env        # defaults target localhost
docker compose up -d --build
```

Open https://localhost/ (Caddy internal CA; accept the warning). Push a test stream with `scripts/push-test-stream.sh localhost srt` (portrait 720x1280 by default; add `landscape` as a third arg for 1280x720). The transcode ladder sets only Width (720/480/360) so OME keeps the source aspect ratio: portrait gives 720x1280 / 480x854 / 360x640, landscape stays unsquashed.

## Deploy to Akamai Cloud

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars   # set admin_cidr to <your-ip>/32
terraform init
terraform plan
terraform apply                                # operator approval step
cd ..
scripts/deploy.sh
```

`deploy.sh` writes `compose/.env` from the Terraform `env_file` output, waits for cloud-init (Docker install), rsyncs `compose/`, `web/` (and `bid-api/` when present) to `/opt/live-commerce/`, runs `docker compose up -d --build`, then `docker compose restart ome caddy` (config files are directory-mounted, and the restart guarantees edits apply; expect a brief outage and a dropped live stream), and prints the buyer, seller and SRT URLs plus the full buyer HLS URL.

Config is mounted as directories (`compose/ome` and `compose/caddy`), not single files, because rsync replaces files by rename and a single-file bind mount would keep serving the old inode.

### HLS base (`LIVE_HLS_BASE`)

Precedence on every deploy: the `LIVE_HLS_BASE` environment variable, else the value already in `/opt/live-commerce/web/config.js` on the VM, else `/live`. `deploy.sh` prints which source it used. The value therefore persists across plain redeploys, but it lives only on the VM and is lost if the VM is recreated; re-run with `LIVE_HLS_BASE=https://<host>/live scripts/deploy.sh` after recreating.

By default `acme_staging = true`: Caddy requests Let's Encrypt **staging** certs (untrusted, browsers warn, no rate limits). For the real demo set `acme_staging = false` in `terraform.tfvars`, re-run `terraform apply` and `scripts/deploy.sh`.

Akamai AMD delivery for HLS (property as built, known issues, deploy with `LIVE_HLS_BASE`): see [akamai/README.md](akamai/README.md).

### Firewall

| Proto | Ports | Source |
|-------|-------|--------|
| TCP | 22 | `admin_cidr` only |
| TCP | 80, 443, 1935, 3478, 10000 | anywhere (v4+v6) |
| UDP | 3478, 9999, 10000-10003 | anywhere (v4+v6) |

OME's API port 8081 is never exposed. Note: UDP 3478 is opened in the firewall, but OME's TcpRelay is TCP-only; the UDP rule is harmless and unused.

## Demo script

1. Open the seller page on a phone (`https://<ip>.nip.io/seller.html`) and start streaming (browser WHIP), or push SRT to `srt://<ip>:9999?streamid=default%2Fapp%2Fstream` from an encoder app.
2. Have two buyers in different cities open `https://<ip>.nip.io/buyer.html` on their devices.
3. Confirm LL-HLS playback with low latency and that quality adapts (ABR) when one buyer throttles their network.
4. Narrate: origin is a single VM in Chicago; with Akamai AMD in front, buyers pull from nearby edges.

## Latency record

| Path | Glass-to-glass latency | Notes |
|------|------------------------|-------|
| Direct LL-HLS (720p, Chicago origin, browser) | 2.1 s | Baseline |
| Via Akamai AMD property v1 | 6.6 s | Cache key ignores `_HLS_msn` / `_HLS_part`, so blocking reloads are answered from cache in about 50 ms instead of being held until the part exists |
| WebRTC co-host | Plays (sub-second, not measured) | Direct to the VM, not via the CDN |
| Local LL-HLS (Docker Desktop) | 1.7-1.8 s | |

Property v2 (cache key includes `_HLS_msn`, `_HLS_part`, `_HLS_skip`) is expected to restore about 2-3 s. See [akamai/README.md](akamai/README.md).

## Troubleshooting

- **Only one publisher at a time.** `app/stream` accepts a single publisher. If browser "Go live" fails with HTTP 500, OBS, SRT, a test feed or another tab is already publishing; stop it and retry.
- **Stop test feeds with `docker stop`, not `docker rm -f`.** Force-removing a running ffmpeg container can leave Docker Desktop holding an orphaned TCP 1935 connection that keeps OME's stream busy; quit Docker Desktop to drop it.
- **SSH or terraform stops working after your IP changes.** Update the firewall in place: `terraform -chdir=infra apply -var admin_cidr=$(curl -s https://api.ipify.org)/32`.
- **`REMOTE HOST IDENTIFICATION HAS CHANGED` after recreating the VM.** Run `ssh-keygen -R <ip>` and redeploy.

## Teardown

1. Deactivate the Akamai AMD property on both staging and production (or re-point its origin). Once the IP is released, its nip.io name could be re-issued to someone else and their content would be served under `your-hostname.akamaized.net`.
2. Destroy the infrastructure:

```bash
cd infra
terraform destroy
```

After re-creating a VM, run `ssh-keygen -R <ip>` before the first `deploy.sh`.

This removes the VM, firewall, bucket and key. Empty the Object Storage bucket first if replays were written, or destroy will fail.

## Costs

| Item | Cost |
|------|------|
| `g6-dedicated-4` (4 vCPU / 8 GB, 5 Gbps out, 5 TB transfer) | $72/mo, about $0.11/h |
| Object Storage | Minimum monthly fee applies while the bucket exists |

Destroy the stack after the demo to stop billing.
