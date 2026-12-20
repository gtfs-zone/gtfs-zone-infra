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

    # Mail on OpenRail's Uberspace (user oragtfs); values from
    # `uberspace mail domain show gtfs.zone`.
    spf            = { name = local.zone, type = "TXT", content = "\"v=spf1 include:spf.uberspace.de ~all\"" }
    mx             = { name = local.zone, type = "MX", content = "in-mx.uberspace.de", priority = 10 }
    uberspace_mail = { name = local.zone, type = "TXT", content = "\"uberspace-mail-q9nHTksCiC\"" }
    dkim1          = { name = "uberspace1._domainkey.${local.zone}", type = "CNAME", content = "dkim1.uberspace.de" }
    dkim2          = { name = "uberspace2._domainkey.${local.zone}", type = "CNAME", content = "dkim2.uberspace.de" }

    # cert-manager solves DNS-01 in kcfam.us (infra/cert-manager/manifests/clusterissuer.yaml).
    acme_root   = { name = "_acme-challenge.${local.zone}", type = "CNAME", content = "_acme-challenge.gtfs-zone.kcfam.us" }
    acme_rt     = { name = "_acme-challenge.rt.${local.zone}", type = "CNAME", content = "_acme-challenge.rt.gtfs-zone.kcfam.us" }
    acme_argocd = { name = "_acme-challenge.argocd.${local.zone}", type = "CNAME", content = "_acme-challenge.argocd.gtfs-zone.kcfam.us" }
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
