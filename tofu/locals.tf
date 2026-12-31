locals {
  zone = "gtfs.zone"

  # Static hosts served from R2 buckets through their custom domains.
  # Each key is the host's label under gtfs.zone (one level only: Universal SSL
  # does not cover deeper names).
  #   index: directory URLs ("/x/") serve "/x/index.html"
  #   cors:  responses carry Access-Control-Allow-Origin: *
  #   live:  the custom domain and rules exist
  #   root:  where the bare "/" redirects, null to serve it like any other path
  static_hosts = {
    rt-archive = { bucket = "gtfs-zone-rt-archive", index = false, cors = true, live = true, root = "https://${local.zone}/data/rt-archive/" }
    data       = { bucket = "gtfs-zone-data", index = true, cors = true, live = true, root = "https://${local.zone}/data/feed-catalog/" }
    # Kept for _backup/: globe-slugs-backup writes there daily, and removing
    # this entry destroys the bucket.
    sites = { bucket = "gtfs-zone-sites", index = true, cors = false, live = false, root = null }
  }

  live_hosts = { for k, h in local.static_hosts : k => merge(h, { fqdn = "${k}.${local.zone}" }) if h.live }

  # The account's workers.dev subdomain, where app previews are served.
  workers_dev = "maxtkc.workers.dev"

  # Origins allowed to use the CORS proxy on cors.gtfs.zone: the app hosts,
  # their workers.dev previews (pr-<n>-<worker> and version aliases; "*"
  # matches one host label in the Worker), PR previews on the Uberspace (one
  # origin, a path per PR), and local dev servers on any port.
  cors_proxy_origins = concat(
    [for h in ["edit", "viz.rt", "globe", "manage.rt", "diff"] : "https://${h}.${local.zone}"],
    [for a in local.apps : "https://*-${a.worker}.${local.workers_dev}"],
    ["https://oragtfs.uber.space"],
    ["http://localhost:*", "http://127.0.0.1:*"],
  )
}
