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

Open https://localhost/ (Caddy internal CA; accept the warning). Push a test stream with `scripts/push-test-stream.sh localhost srt`.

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

`deploy.sh` writes `compose/.env` from the Terraform `env_file` output, waits for cloud-init (Docker install), rsyncs `compose/`, `web/` (and `bid-api/` when present) to `/opt/live-commerce/`, runs `docker compose up -d --build`, and prints the buyer, seller and SRT URLs.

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

## Teardown

```bash
cd infra
terraform destroy
```

This removes the VM, firewall, bucket and key. Empty the Object Storage bucket first if replays were written, or destroy will fail.

## Costs

| Item | Cost |
|------|------|
| `g6-dedicated-4` (4 vCPU / 8 GB, 5 Gbps out, 5 TB transfer) | $72/mo, about $0.11/h |
| Object Storage | Minimum monthly fee applies while the bucket exists |

Destroy the stack after the demo to stop billing.
