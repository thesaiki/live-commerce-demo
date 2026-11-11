resource "random_id" "bucket_suffix" {
  byte_length = 3
}

resource "random_password" "ome_access_token" {
  length  = 32
  special = false
}

resource "random_password" "seller_key" {
  length  = 24
  special = false
}

locals {
  bucket_label = coalesce(var.bucket_label, "live-commerce-replay-${random_id.bucket_suffix.hex}")
  ipv4         = one(linode_instance.demo.ipv4)
  site_host    = "${local.ipv4}.nip.io"
  acme_ca      = var.acme_staging ? "https://acme-staging-v02.api.letsencrypt.org/directory" : ""
}

resource "linode_instance" "demo" {
  label           = "live-commerce-demo"
  region          = var.region
  type            = var.instance_type
  image           = "linode/ubuntu24.04"
  authorized_keys = [chomp(file(pathexpand(var.ssh_public_key_path)))]
  tags            = ["live-commerce-demo"]

  metadata {
    user_data = base64encode(templatefile("${path.module}/cloud-init.yaml.tftpl", {}))
  }
}

# Attached via `linodes` here; do not also set firewall_id on the instance.
resource "linode_firewall" "demo" {
  label           = "live-commerce-demo"
  inbound_policy  = "DROP"
  outbound_policy = "ACCEPT"
  linodes         = [linode_instance.demo.id]
  tags            = ["live-commerce-demo"]

  inbound {
    label    = "ssh-admin"
    action   = "ACCEPT"
    protocol = "TCP"
    ports    = "22"
    ipv4     = [var.admin_cidr]
  }

  inbound {
    label    = "tcp-public"
    action   = "ACCEPT"
    protocol = "TCP"
    ports    = "80,443,1935,3478,10000"
    ipv4     = ["0.0.0.0/0"]
    ipv6     = ["::/0"]
  }

  inbound {
    label    = "udp-public"
    action   = "ACCEPT"
    protocol = "UDP"
    ports    = "3478,9999,10000-10003"
    ipv4     = ["0.0.0.0/0"]
    ipv6     = ["::/0"]
  }
}

resource "linode_object_storage_bucket" "replay" {
  label  = local.bucket_label
  region = var.region
  acl    = "private"
}

resource "linode_object_storage_key" "replay" {
  label = "live-commerce-replay"

  bucket_access {
    bucket_name = linode_object_storage_bucket.replay.label
    region      = var.region
    permissions = "read_write"
  }
}
