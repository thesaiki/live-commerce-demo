locals {
  s3_endpoint = one([for r in linode_object_storage_key.replay.regions_details : r.s3_endpoint if r.id == var.region])
}

output "ipv4" {
  value = local.ipv4
}

output "site_host" {
  value = local.site_host
}

output "seller_key" {
  value     = random_password.seller_key.result
  sensitive = true
}

output "s3_endpoint" {
  value = local.s3_endpoint
}

output "env_file" {
  description = "Content of compose/.env."
  sensitive   = true
  value       = <<-EOT
    SITE_HOST=${local.site_host}
    ACME_CA=${local.acme_ca}
    OME_HOST_IP=${local.ipv4}
    OME_ACCESS_TOKEN=${random_password.ome_access_token.result}
    SELLER_KEY=${random_password.seller_key.result}
    S3_ENDPOINT=${local.s3_endpoint}
    S3_BUCKET=${linode_object_storage_bucket.replay.label}
    S3_ACCESS_KEY=${linode_object_storage_key.replay.access_key}
    S3_SECRET_KEY=${linode_object_storage_key.replay.secret_key}
  EOT
}
