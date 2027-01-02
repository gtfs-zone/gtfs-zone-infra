# Operations

## Cluster access

**Run kubectl on the node over SSH.** The `KUBECONFIG` export is required: the
remote user's `~/.kube/config` is an empty stub. `/etc/rancher/k3s/k3s.yaml` is
mode 644, so no sudo.

```bash
ssh kcfam 'export KUBECONFIG=/etc/rancher/k3s/k3s.yaml; kubectl -n argocd get pods'
```

When the router's port forward to `ssh.kcfam.us` is down, SSH goes through the
`kcfam` Cloudflare Tunnel (set up in the Zero Trust dashboard, connector in
`gtfs/cloudflared.yaml`), which
needs only outbound access from the node:

```
Host kcfam-cf
  HostName ssh.gtfs.zone
  User maxtkc
  IdentityFile ~/.ssh/kcfam_ed25519
  ProxyCommand cloudflared access ssh --hostname %h
```

A port-forward SSH tunnel also works, but it has proven flaky under load (it died mid-run
during a helm upgrade and hung the openapi fetch):

```bash
ssh -N -L 6443:127.0.0.1:6443 kcfam
```

`helm` is not in the node's default PATH; there is a copy at `~/bin/helm` on
`kcfam`, put there because running helm on the node beats running it through the
tunnel.

ArgoCD UI: `https://argocd.gtfs.zone`, via **Log in via Keycloak** (the `argocd`
client in the `gtfs` realm). Access requires membership in the `argocd-admins`
Keycloak group; `policy.default` is empty, so a realm account without it can
sign in and see nothing. CLI: `argocd login argocd.gtfs.zone --sso`.

Keycloak admin console: `https://id.gtfs.zone/admin/gtfs/console`, with a normal
realm account (GitHub/Google/GitLab brokered) that is in the `keycloak-admins`
group; that group carries the `realm-management` `realm-admin` client role and
scopes to the `gtfs` realm only. The master-realm `admin`
(`KEYCLOAK_ADMIN_PASSWORD` in `gtfs-app-secrets`) stays break-glass.

The local `admin` account is kept enabled as **break-glass**, because Keycloak
runs in the `gtfs` namespace against the CNPG cluster ArgoCD itself deploys:
if the `gtfs` app is broken, SSO is down too.

```bash
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath="{.data.password}" | base64 -d
```

**ArgoCD is not self-managed.** `infra/argocd/values.yaml` (SSO, RBAC, the KSOPS
sidecar) is applied by hand, and always with a pinned chart version so the
change does not also bump ArgoCD:

```bash
helm upgrade argocd argo/argo-cd -n argocd --version 10.1.4 -f infra/argocd/values.yaml
```

## Failover while the cluster is down

`failover/failover.sh` runs Columbia County's feed (BusWhere poller, rt-api,
rt-delay-estimator, static-importer, Postgres and Redis) in Docker on a
workstation and serves it at `rt.gtfs.zone` through its own Cloudflare Tunnel.
It needs `age.key`, and uses the image versions and config in `gtfs/`.

```bash
./failover/failover.sh setup    # once: creates the tunnel, needs a browser login
./failover/failover.sh up       # serve until the cluster is back, or Ctrl-C
./failover/failover.sh watch    # take over and hand back automatically
./failover/failover.sh service  # run watch at every boot; --remove undoes it
./failover/failover.sh down     # hand back by hand, e.g. after a crash
./failover/failover.sh local    # localhost:18000 only, no DNS change
./failover/failover.sh status
./failover/failover.sh merge    # dry run; --apply uploads the recordings
```

- `watch` takes over after about 3 minutes of failed checks, and both hand back
  after about 2 minutes of good ones. The check asks the cluster's own address
  for the Columbia County feed. It does not take over while this machine is
  offline.
- A bus already part way round a loop shows up about 10 minutes after a start:
  the poller follows it that long before it assigns the trip.
- If the workstation sleeps, reboots or dies while serving, the server takes the
  record back itself. The `dns-reclaim` CronJob (`gtfs/dns-reclaim/`) looks every
  2 minutes, and acts only if the record is the CNAME to the failover tunnel. It
  needs 10 good checks in a row (about 5 minutes, so a live `watch` hands back
  first), each fetching the feed at the server's public address and, through the
  CORS proxy Worker, `status.gtfs.zone` from outside the house. With Gatus or the
  Worker down it does not act: run `down`.
- `dns-reclaim` uses external-dns's token, so it runs in that namespace:
  `kubectl -n external-dns logs -l app=dns-reclaim --tail=-1`. A new tunnel or
  server address has to be changed in its `cronjob.yaml` too. To keep the
  workstation serving while the cluster is healthy, set `suspend: true` there.
- Follow the workstation's `service` with `journalctl --user -u gtfs-failover -f`.
  If the server took the record back while `watch` still thinks it is serving,
  `watch` takes over again only after it has seen the cluster healthy for
  2 minutes, or after `systemctl --user restart gtfs-failover`.
- Every other feed on `rt.gtfs.zone` is a 404 meanwhile. The state is throwaway:
  each start imports the current GTFS.
- `up` and `watch` record Columbia County and the feeds polled straight from
  their agency (SunTran) into `failover/recordings/`, in the rt-archive
  recorder's format. `merge` adds them to the raw bucket through the recorder
  pod, without replacing anything. Run it 15 minutes or more after the hour in
  which the cluster came back. The part of that hour recorded here is skipped,
  because the build needs an hour's files in time order. Days already built need
  their `tides_package` partition rebuilt in Dagster.

## Working on this repo

**Cross-repo work is allowed.** The sibling `gtfs.zone` repos (see *Related
repositories* below) live under the same parent directory; read and edit them
directly when a change spans repos. There is no "this repo only" restriction.

**There are no `apply` commands.** Commit and push to the branch ArgoCD tracks
(`apps/root.yaml` -> `targetRevision`); ArgoCD syncs automatically. To force a
re-read: `kubectl annotate app <name> -n argocd argocd.argoproj.io/refresh=hard --overwrite`.

**Before every commit, render the tree the way ArgoCD's KSOPS CMP does:**

```bash
PATH="$HOME/.local/bin:$PATH" SOPS_AGE_KEY_FILE=$PWD/age.key \
  kustomize build --enable-alpha-plugins --enable-exec gtfs
```

Standalone `kustomize` is not installed on the dev machine; install it for the
above. `kubectl kustomize --enable-alpha-plugins gtfs` renders everything else
but silently skips the KSOPS generator, so it does not check secrets.

**Validate Helm value changes by rendering the real chart** rather than reasoning
about defaults; several chart-default bugs in this stack were only visible in
the rendered output:

```bash
helm template <release> <repo>/<chart> --version <v> -n <ns> -f infra/<comp>/values.yaml
```

**Editing a secret:** use `sops set` (it does not print plaintext). You rarely
need to decrypt: SOPS leaves key names readable.

**Images:** CI publishes `:vX.Y.Z` + `:latest` on `v*` tags only. Bumping an image is a manifest edit plus a commit. The `ghcr.io/gtfs-zone`
packages are public (anonymously pullable), so no `imagePullSecrets` are used.

## Edge config (OpenTofu)

`tofu/` holds the Cloudflare side of what lives outside the cluster: gtfs.zone's records with nothing in the cluster behind them (`www`,
MX, TXT), the static hosts' R2 buckets, the static apps' Workers and their
custom domains (`apps.tf`, the apex included), Cloudflare rules (directory URLs
to `index.html`, cache, CORS headers, `www` to the apex, the roots of `data` and
`rt-archive` to their pages under `gtfs.zone/data/`), the
CORS proxy Worker on `cors.gtfs.zone`, and zone settings (SSL mode, Always Use
HTTPS, HTML rewriting features off). Every other gtfs.zone record belongs to external-dns.
The root redirects of cluster hosts (`id`, `auth`, `stations-data`) are Traefik
middlewares in `gtfs/ingressroutes.yaml`.

```bash
./tofu/tofu.sh init
./tofu/tofu.sh plan
./tofu/tofu.sh apply
```

`tofu.sh` runs `tofu` under `sops exec-env` with `tofu/secrets/tofu.enc.yaml`;
`./tofu/set-secret.sh KEY` prompts for one value and stores it. State is in the
private B2 bucket `gtfs-zone-tfstate` (S3 backend, no locking; B2 keeps 90 days
of old versions). Credentials:

| Key | What | Scope |
|---|---|---|
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | B2 key `gtfs-zone-tfstate` (state) | bucket `gtfs-zone-tfstate`, read and write |
| `CLOUDFLARE_API_TOKEN` | token `gtfs-zone-tofu` | zone gtfs.zone: Zone Read; DNS, Zone Settings, Transform Rules, Cache Settings, Single Redirect (Dynamic URL Redirects) Edit. Account: Workers R2 Storage Edit, Workers Scripts Edit, API Tokens Edit |

**Static hosts are R2 buckets** (location `enam`) with a custom domain each:

| Host | Bucket | Writer | Writer key |
|---|---|---|---|
| none (`live = false`) | `gtfs-zone-sites` | only the daily `globe-slugs-backup` CronJob (`_backup/<day of month>/`); globe.gtfs.zone replaces the rest | `TIMETABLE_SITES_R2_*` |
| `data.gtfs.zone` | `gtfs-zone-data` | feed-catalog | `FEED_CATALOG_R2_*` |
| `rt-archive.gtfs.zone` | `gtfs-zone-rt-archive` | rt-archive TIDES build | `RT_ARCHIVE_TIDES_R2_*` |

Writer keys are R2 API tokens (Object Read & Write) made by hand under R2 >
Manage API tokens, each scoped to its own bucket; the values are in
`gtfs/secrets/gtfs-app-secrets.enc.yaml`. A bucket-scoped token cannot list
buckets, so tools need the full `bucket/path`. The S3 endpoint is
`https://<account_id>.r2.cloudflarestorage.com`, region `auto`. Custom error
pages need a paid plan, so a missing key is R2's plain 404.

**CORS proxy**: `https://cors.gtfs.zone/<target URL>` is a Worker
(`tofu/worker/cors-proxy.js`) for browser fetches of feeds that send no CORS
headers. It answers only origins in `local.cors_proxy_origins` (`http://localhost`
and `http://127.0.0.1` on any port, via a `:*` entry), rejects private
and `localhost` targets, strips cookies and credentials, and follows redirects
(`x-final-url`). The bare `/` is a short page saying what the host is, kept the
same in `cors-proxy/server.mjs`. Workers cannot fetch a bare IP (error 1003), so an IP-literal
target `1.2.3.4` is fetched as `1.2.3.4.sslip.io`, which the public sslip.io DNS
resolves back to that address. Gatus probes it through `data.gtfs.zone`.

The B2 bucket `gtfs-zone-tfstate` (private, keeps prior
versions for 90 days, key above) holds only the tofu state.

**Adding a static host:** add it to `static_hosts` in `tofu/locals.tf` with its
bucket, whether it gets an index rewrite or CORS, and where its root redirects
(`null` for nowhere). If the name was served
from the cluster, remove the external-dns target annotation (or the
IngressRoute) first and wait for external-dns to delete its record: the custom
domain will not take a name that already has one. A new custom domain answers
403 / error 1014 for about a minute while it is pending.

## Patterns worth knowing

**Monitoring is declarative.** Uptime Kuma was replaced by Gatus because Kuma
keeps monitors, notifications and status pages only in a SQLite file, with no
config file and no supported API; it ran for weeks with zero monitors and no
status page and nothing surfaced it. Adding a check is an edit to
`gtfs/gatus/config.yaml`, which is hash-suffixed into a ConfigMap so the edit
rolls the Deployment. History is SQLite on the `gatus-data` Longhorn PVC
(`/data/data.db`), so it survives those rollouts and restarts; the Deployment
is `Recreate` so only one pod writes it.

Alerts go to Telegram, to the same `@kcfam_bot` and chat that kcfam.us's
Gatus uses, so gtfs.zone and kcfam.us page the same place. The token and
chat id live in `gtfs-app-secrets` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`)
and reach the config as `${VAR}`, so they never enter the ConfigMap. Note that
`default-alert` under the provider is a **template, not an opt-out**: an endpoint
sends nothing unless it also carries its own `alerts: - type: telegram`.
Verified against v5.36.0.

Failed Dagster runs page the same chat from outside Gatus: feed-catalog's
`run_failure_alert` sensor watches every code location and posts the job, the
error and a run link for each FAILURE. A canceled run sends nothing. The sensor
runs in `feed-catalog-code`, which has the two `TELEGRAM_*` keys in its env.

Validate a Gatus config change by running the image against the file before pushing:

```bash
docker run --rm -e TELEGRAM_BOT_TOKEN=1:x -e TELEGRAM_CHAT_ID=1 \
  -v $PWD/gtfs/gatus/config.yaml:/config/config.yaml:ro \
  twinproduction/gatus:v5.36.0
```

The in-cluster checks (Postgres, Redis, rt-traccar-receiver, the osmand port) fail
under that local run, by design; the public ones are real. Public hostnames are
checked by their real URL, not Service DNS, so a check exercises DNS, the edge
passthrough and the cert; hairpin NAT back to `73.4.232.254` works from inside
the cluster while the router forwards 80/443. `id.gtfs.zone` and `id.kcfam.us`
are the exception: CoreDNS rewrites them to Traefik's Service
(`infra/coredns/`), so OIDC clients start even when the router has lost its
forwards.

**Whole-node outages** are caught outside the cluster, since Gatus dies with
the node. The `gatus-heartbeat` CronJob (`gtfs/gatus/heartbeat-cronjob.yaml`)
fetches `https://status.gtfs.zone/health` every minute and on success pings
healthchecks.io (`HEALTHCHECKS_PING_URL` in `gtfs-app-secrets`); on failure it
pings `/fail`. The check (period 1 min, grace 3 min) and its webhook to the
Telegram Bot API, which posts as `@kcfam_bot` to the same chat, are configured
in the healthchecks.io UI, not in this repo. A down message means the node,
its power or uplink, the edge, or Gatus itself is down.

**Database migrations** run as an ArgoCD **PreSync hook Job**
(`gtfs/rt-api-migrate.yaml`) using the `gtfs-zone-db-models` migrations, so Alembic
completes before any rollout. If a hook Job wedges, ArgoCD's `hook-finalizer`
deadlocks against its own stuck operation; clear the operation
(`kubectl patch app <n> -n argocd --type merge -p '{"operation":null}'`)
*before* removing the finalizer.

**Adding auth to a service:** attach both Middlewares to its IngressRoute route,
in this order:

```yaml
middlewares:
  - name: oauth2-errors
  - name: oauth2-proxy
```

Note Traefik's `errors` middleware serves the sign-in page **while preserving the
original 401 status code**: a 401 whose body is oauth2-proxy's Sign In page is
correct behaviour, not a failure.

The pages are `gtfs/oauth2-proxy/manage.html` (the public explainer at
`manage.rt.gtfs.zone`) and `gtfs/oauth2-proxy/admin.html` (`dagster.gtfs.zone`),
Go templates mounted as `sign_in.html` through `OAUTH2_PROXY_CUSTOM_TEMPLATES_DIR`.
The form must keep `{{.Redirect}}` in `rd`, which carries the return address.

A gated host also needs an unprotected `Path(`/robots.txt`)` route (see
`manage-rt` and `dagster` in `gtfs/ingressroutes.yaml`). Crawlers read a 401 on
robots.txt as "no robots.txt", crawl every gated URL and report each 401.

**Adding a hostname:** add an `IngressRoute` with the
`external-dns.alpha.kubernetes.io/target: "73.4.232.254"` annotation; external-dns
creates the Cloudflare record from it. Remember a DNS wildcard matches exactly **one**
label: `*.gtfs.zone` does not cover `anything.rt.gtfs.zone`, which is why
`gtfs-zone-tls` also carries `*.rt.gtfs.zone`.

**Traccar config:** `CONFIG_USE_ENVIRONMENT_VARIABLES=true` makes env override
`traccar.xml`. The env name is **not** simply the key uppercased: Traccar inserts
an underscore before each capital first, so `openid.clientSecret` is
`OPENID_CLIENT_SECRET`. Getting this wrong is silent: the pod stays healthy and
only `/api/server` breaks.
