data "cloudflare_zone" "gtfs" {
  filter = {
    name = local.zone
  }
}

locals {
  zone_id    = data.cloudflare_zone.gtfs.id
  account_id = data.cloudflare_zone.gtfs.account.id

  # Records with nothing in the cluster behind them. Every other gtfs.zone
  # record is owned by external-dns (IngressRoutes and DNSEndpoints); keep the
  # two sets apart.
  dns_records = {
    # A proxied placeholder (100:: is discard-only), so the redirect rule in
    # rules.tf sends www to the apex.
    www = { name = "www.${local.zone}", type = "AAAA", content = "100::", proxied = true }

    # GitHub Pages domain verification (viz.rt and diff are still on Pages).
    pages_root    = { name = "_github-pages-challenge-gtfs-zone.${local.zone}", type = "TXT", content = "\"6f93426007950afde3000862d961da\"" }
    pages_rt      = { name = "_github-pages-challenge-gtfs-zone.rt.${local.zone}", type = "TXT", content = "\"9b8d96dfaeb744f806603de08518d1\"" }
    google_verify = { name = local.zone, type = "TXT", content = "\"google-site-verification=v51TLE5S8axq3-3sERroQvHRWTbSZwzdtYaD7NpvBcY\"" }

    # Porkbun email forwarding.
    spf = { name = local.zone, type = "TXT", content = "\"v=spf1 include:_spf.porkbun.com ~all\"" }
    mx1 = { name = local.zone, type = "MX", content = "fwd1.porkbun.com", priority = 10 }
    mx2 = { name = local.zone, type = "MX", content = "fwd2.porkbun.com", priority = 20 }
  }
}

resource "cloudflare_dns_record" "static" {
  for_each = local.dns_records

  zone_id  = local.zone_id
  name     = each.value.name
  type     = each.value.type
  content  = each.value.content
  priority = lookup(each.value, "priority", null)
  ttl      = 1
  proxied  = lookup(each.value, "proxied", false)
}
