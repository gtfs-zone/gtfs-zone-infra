# Static apps deployed as Workers (static assets) by the reusable deploy
# workflow in gtfs-zone/.github. Tofu creates each Worker, its workers.dev
# subdomain (PR previews) and, once live, its custom domain; the workflow
# uploads the versions.
#   worker: Worker name, matching the app's wrangler.jsonc
#   live:   the custom domain exists (the host's old DNS record is gone)
# Each key is the app's label under gtfs.zone, except home: the zone apex.
locals {
  apps = {
    edit          = { worker = "gtfs-zone-editor", live = true }
    "accuracy.rt" = { worker = "gtfs-zone-rt-accuracy", live = true }
    home          = { worker = "gtfs-zone-homepage", live = true }
    stations      = { worker = "gtfs-zone-stations", live = true }
  }

  app_hosts = { for k in keys(local.apps) : k => k == "home" ? local.zone : "${k}.${local.zone}" }

  # Kept builds of every app, as <app>/<version>.tar.gz.
  builds_bucket = "gtfs-zone-builds"
}

resource "cloudflare_worker" "app" {
  for_each = local.apps

  account_id = local.account_id
  name       = each.value.worker

  subdomain = {
    enabled          = true
    previews_enabled = true
  }
}

resource "cloudflare_workers_custom_domain" "app" {
  for_each = { for k, a in local.apps : k => a if a.live }

  account_id = local.account_id
  zone_id    = local.zone_id
  hostname   = local.app_hosts[each.key]
  service    = cloudflare_worker.app[each.key].name
}

resource "cloudflare_r2_bucket" "builds" {
  account_id = local.account_id
  name       = local.builds_bucket
  location   = "enam"
}

data "cloudflare_account_api_token_permission_groups_list" "deploy" {
  for_each = toset([
    "Account Settings Read",
    "Workers Scripts Write",
    "Workers R2 Storage Bucket Item Write",
  ])

  account_id = local.account_id
  name       = each.key
}

locals {
  deploy_permission = { for name, d in data.cloudflare_account_api_token_permission_groups_list.deploy : name => one(d.result).id }
}

# Token for the deploy workflow (org secret CLOUDFLARE_DEPLOY_TOKEN): uploads
# Worker versions, and reads and writes the builds bucket. Its R2 S3 key pair
# is the token id and the SHA-256 of its value (outputs below).
resource "cloudflare_account_token" "deploy" {
  account_id = local.account_id
  name       = "github-deploy"

  policies = [
    {
      effect = "allow"
      permission_groups = [
        { id = local.deploy_permission["Account Settings Read"] },
        { id = local.deploy_permission["Workers Scripts Write"] },
      ]
      resources = jsonencode({ "com.cloudflare.api.account.${local.account_id}" = "*" })
    },
    {
      effect = "allow"
      permission_groups = [
        { id = local.deploy_permission["Workers R2 Storage Bucket Item Write"] },
      ]
      resources = jsonencode({ "com.cloudflare.edge.r2.bucket.${local.account_id}_default_${cloudflare_r2_bucket.builds.name}" = "*" })
    },
  ]
}

output "deploy_token" {
  value     = cloudflare_account_token.deploy.value
  sensitive = true
}

output "deploy_r2_access_key_id" {
  value = cloudflare_account_token.deploy.id
}

output "deploy_r2_secret_access_key" {
  value     = sha256(cloudflare_account_token.deploy.value)
  sensitive = true
}

output "account_id" {
  value = local.account_id
}

# Token for the screenshots workflow (release tags): writes
# screenshots/<app>/ in the data bucket, served on data.gtfs.zone. Its R2 S3
# key pair is the token id and the SHA-256 of its value.
resource "cloudflare_account_token" "screenshots" {
  account_id = local.account_id
  name       = "github-screenshots"

  policies = [
    {
      effect = "allow"
      permission_groups = [
        { id = local.deploy_permission["Workers R2 Storage Bucket Item Write"] },
      ]
      resources = jsonencode({ "com.cloudflare.edge.r2.bucket.${local.account_id}_default_${cloudflare_r2_bucket.static["data"].name}" = "*" })
    },
  ]
}

output "screenshots_r2_access_key_id" {
  value = cloudflare_account_token.screenshots.id
}

output "screenshots_r2_secret_access_key" {
  value     = sha256(cloudflare_account_token.screenshots.value)
  sensitive = true
}
