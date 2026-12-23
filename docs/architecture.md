# Architecture

The real-time data flow, the data model and the auth flow are drawn in
[README.md](../README.md#system-diagrams).

## Layout

Third-party components are upstream **Helm charts** referenced from ArgoCD
`Application`s; our own workloads are plain manifests assembled with **Kustomize**.
Secrets are **SOPS + age**, decrypted at render time by a **KSOPS** plugin
sidecar on the argocd-repo-server.

- `apps/`: ArgoCD `Application` manifests. `root.yaml` is the app-of-apps root
  (points ArgoCD at `apps/`); every other file is one `Application`. Adding a
  platform component = adding one file here. Infra charts use the multi-source
  pattern: upstream chart + `$values/infra/<comp>/values.yaml` from this repo.
- `infra/`: cluster platform pieces (Helm value overlays + a few raw CRs):
  `longhorn/` (storage), `traefik/` (edge, host :80/:443), `coredns/` (k3s
  CoreDNS overrides), `cert-manager/`
  (operator values + `manifests/` DNS-01 ClusterIssuer via kcfam.us &
  Certificate), `external-dns/` (Cloudflare provider), `cnpg/`
  (CloudNativePG operator), `argocd/` (ArgoCD's own Helm values + KSOPS sidecar,
  plus `manifests/` for its Certificate + IngressRoute), and `secrets/`
  (SOPS-encrypted Cloudflare token, one per consuming namespace).
- `tofu/`: OpenTofu for the Cloudflare records, rules and settings outside
  the cluster (see [operations](operations.md#edge-config-opentofu)).
- `gtfs/`: the application stack (Kustomize): Postgres (CNPG), Redis, Garage,
  Keycloak, oauth2-proxy (plus `oauth2-proxy-admin`), rt-api, celery, Gatus,
  Traccar, rt-traccar-receiver, rt-pollers, feed-catalog (`feed-catalog/` for
  the three Dagster Deployments and their instance config,
  `feed-catalog-migrate.yaml` for its PreSync hook), IngressRoutes, and
  SOPS-encrypted `secrets/*.enc.yaml`. feed-catalog's CI writes its image
  digest into `gtfs/kustomization.yaml`'s `images:` block.
- `sites/`: the nginx-served sites (Kustomize, no secrets):
  `manage.rt.gtfs.zone` (rt-manager), plus `pages-dns.yaml`, the DNSEndpoint CNAMEs for
  `viz.rt.gtfs.zone` and `diff.gtfs.zone`, which GitHub Pages serves. The
  `gtfs.zone` apex, `edit.gtfs.zone` and `accuracy.rt.gtfs.zone` are Workers in
  `tofu/apps.tf`. Each nginx site is an nginx image
  built by its own repo's CI and pushed to ghcr.io; that CI runs
  `kustomize edit set image` here and commits, so `sites/kustomization.yaml` is
  the deploy record. Rollback = point the image back at an earlier digest.
  Their IngressRoutes deliberately live in the `gtfs` namespace, where the TLS
  Secrets are.
- `.sops.yaml`: age recipient + encryption rules. The private key (`age.key`)
  is gitignored.

Namespaces: `gtfs`, `sites`, `argocd`, `cert-manager`, `traefik`,
`external-dns`, `cnpg-system`, `longhorn-system`.

## Edge

```
Internet :80/:443
   │
   k3s single node
     Traefik (Helm), web (:80, redirect) and websecure (:443) on the host via ServiceLB
       ├─ kcfam.us IngressRoutes (maxtkc/kcfam-infra, namespace home)
       └─ IngressRoute: rt, manage.rt, id, auth, status, traccar,
          archive.rt (Garage s3_web :3902), dagster (oauth2-proxy-admin),
          list (from sites/)
          (+ argocd, in the argocd namespace)
     cert-manager (DNS-01 in kcfam.us), external-dns, Longhorn, CNPG, ArgoCD
```

TLS for `*.gtfs.zone` is owned end to end by cert-manager in the cluster; the
edge only passes bytes through. Inside the cluster, CoreDNS answers
`id.gtfs.zone` and `id.kcfam.us` with Traefik's Service (`infra/coredns/`), so
OIDC does not depend on hairpin NAT. `gtfs.zone`, `edit.gtfs.zone` and
`viz.rt.gtfs.zone` are on GitHub Pages and never reach this machine.

## Ingest

**MQTT** is permanently retired: NanoMQ and OwnTracks are gone and are not
coming back. Positions arrive over HTTP only; Redis is still the seam.

`rt-delay-estimator` is **not** retired; it came back in a different shape. It is now
a Redis->Redis worker with no broker: it sweeps `vehicle:*`, loads the trip's
scheduled `stop_times` from Postgres, and writes `trip_update:*`. It is what turns
a raw position into a *delay*, so without it a Traccar-sourced feed serves
positions and an **empty `trip_updates.pb`**.

## Service map

| Layer | What runs |
|---|---|
| Edge | Traefik (Helm), `web` and `websecure` on host :80/:443; `IngressRoute`/`Middleware` CRDs |
| TLS / DNS | Cloudflare DNS; cert-manager (DNS-01 in kcfam.us); external-dns (Cloudflare provider); hand-kept records in `tofu/` |
| Storage | Longhorn (default StorageClass, 1 replica) |
| Object storage | Garage (single-node StatefulSet on hostPath `/srv/garage`; `garage-init` PostSync Job applies the layout, buckets and keys; `garage-scrub` CronJob scrubs weekly and purges unrepairable objects), each bucket with its own key: `gtfs-feeds` (uploaded zips), `gtfs-zips` (feed-catalog's latest copy of every catalog schedule), `rt-archive` (raw RT captures), `crimes.gtfs.zone` and `globe.gtfs.zone` (site data, tiles and pre-rendered pages; one key for the sites data step, one for the UI step), S3 API cluster-internal only. Public static hosts `data`, `sites` and `rt-archive.gtfs.zone` are Cloudflare R2 buckets on custom domains, managed in `tofu/` |
| Database | CloudNativePG `Cluster` `postgres` -> `rt_api`, `keycloak`, `traccar`, `feed_catalog` databases |
| Cache | Redis (DB 0 oauth2-proxy, 1 rt-api + rt-traccar-receiver, 2 oauth2-proxy-admin, 3 celery broker, 4 celery result) |
| Auth | Keycloak (OIDC, `id.gtfs.zone`, brokers GitHub/Google/GitLab) + two oauth2-proxy instances, each ForwardAuth via its own pair of Middlewares: `oauth2-proxy` (`oauth2-errors` + `oauth2-proxy`) admits any realm account and fronts `manage.rt`; `oauth2-proxy-admin` (`oauth2-admin-errors` + `oauth2-admin`) requires the `gtfs-admins` group and fronts `dagster`. Traccar is a separate Keycloak client with its own login, gated on the same group |
| Application | rt-api (`gtfs-api` :8000 public, `gtfs-manager` :8001 protected), celery worker + beat |
| Page server | timetable-sites-web (`globe.gtfs.zone`, :4321): timetable-sites' `web/` rendering pages on request from the site data at `sites.gtfs.zone/_data/` |
| Ingest | Traccar, rt-traccar-receiver, rt-delay-estimator, rt-pollers ×2 |
| Catalog | feed-catalog: Dagster webserver (`dagster.gtfs.zone`), daemon and code server, Postgres run storage, publishing to the `gtfs-zone-data` R2 bucket (`data.gtfs.zone`). timetable-sites is a second code location in the same instance (`timetable-sites-code`), publishing to the `gtfs-zone-sites` R2 bucket (`sites.gtfs.zone`) daily at 11:00 UTC; `timetable-sites-ui-code` is a third that renders globe.gtfs.zone's pages from the site data in the `globe.gtfs.zone` Garage bucket into the same bucket |
| Sites | nginx images in `sites/`, built by each repo's CI. The four map apps (edit, viz, manage.rt, list) share one app shell from `gtfs-zone-web-common` |
| Monitoring | Gatus, config-as-code in `gtfs/gatus/config.yaml`, public page at `status.gtfs.zone`, Telegram alerts |
