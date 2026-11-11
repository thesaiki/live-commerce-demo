variable "region" {
  description = "Akamai Cloud (Linode) region."
  type        = string
  default     = "us-ord"
}

variable "instance_type" {
  description = "Linode plan. g6-dedicated-4 = 4 vCPU / 8 GB, 5 Gbps out."
  type        = string
  default     = "g6-dedicated-4"
}

variable "ssh_public_key_path" {
  description = "Path to the SSH public key authorised for root on the VM."
  type        = string
  default     = "~/.ssh/id_ed25519.pub"
}

variable "admin_cidr" {
  description = "CIDR allowed to reach SSH (port 22), e.g. 203.0.113.7/32."
  type        = string
}

variable "acme_staging" {
  description = "Use the Let's Encrypt staging CA (untrusted certs, no rate limits)."
  type        = bool
  default     = true
}

variable "seller_key" {
  description = "Fixed seller key for the stream-manager page. Leave unset (null) to use a generated random key. Set it in terraform.tfvars (gitignored), never in committed files."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.seller_key == null || length(coalesce(var.seller_key, "x")) >= 6
    error_message = "seller_key must be at least 6 characters."
  }
}

variable "bucket_label" {
  description = "Object Storage bucket label. Defaults to live-commerce-replay-<random suffix>."
  type        = string
  default     = null
}
