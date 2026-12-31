#!/usr/bin/env bash
# Serves rt.gtfs.zone's Columbia County feed from this machine while the
# cluster is down. See docs/operations.md.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"
export SOPS_AGE_KEY_FILE="${SOPS_AGE_KEY_FILE:-$PWD/../age.key}"

HOST=rt.gtfs.zone
ZONE=gtfs.zone
TUNNEL_NAME=gtfs-failover
SECRET=secrets/tunnel.enc.yaml
PORT="${FAILOVER_PORT:-18000}"
INTERVAL="${FAILOVER_INTERVAL:-30}"
DOWN_CHECKS=6  # failed checks in a row before watch takes over
BACK_CHECKS=4  # good checks in a row before handing back

usage() {
  cat <<USAGE
usage: failover.sh <command>
  setup   once: log in to Cloudflare, create the tunnel, store its token
  local   run the stack on localhost:$PORT only
  up      serve $HOST from here until the cluster is back, or Ctrl-C
  watch   keep running: take over when the cluster fails, hand back when it returns
  down    point $HOST back at the cluster and stop the stack
  merge   list what the recordings would add to rt-archive; --apply uploads it
  status  show the DNS record, the containers and the feed
  service install and start watch as a systemd user service; --remove undoes it
USAGE
}

die() { echo "failover: $*" >&2; exit 1; }

# The version the cluster runs, so there is no second pin to bump.
image() {
  local ref
  ref=$(grep -rhoE "image: $1[:@][^ ]+" ../gtfs --include='*.yaml' | sed 's/^image: //' | sort -V | tail -1) || true
  [ -n "$ref" ] || die "no image for $1 in gtfs/"
  echo "$ref"
}

load_images() {
  RT_API_IMAGE=$(image ghcr.io/gtfs-zone/gtfs-zone-rt-api)
  RT_POLLERS_IMAGE=$(image ghcr.io/gtfs-zone/gtfs-zone-rt-pollers)
  RT_DELAY_ESTIMATOR_IMAGE=$(image ghcr.io/gtfs-zone/gtfs-zone-rt-delay-estimator)
  STATIC_IMPORTER_IMAGE=$(image ghcr.io/gtfs-zone/gtfs-zone-static-importer)
  CLOUDFLARED_IMAGE=$(image cloudflare/cloudflared)
  # Pinned by digest in the kustomization, not by tag.
  RT_ARCHIVE_IMAGE=$(grep -B1 'name: ghcr.io/gtfs-zone/gtfs-zone-rt-archive$' ../gtfs/kustomization.yaml |
    sed -n 's/^- digest: /ghcr.io\/gtfs-zone\/gtfs-zone-rt-archive@/p')
  [ -n "$RT_ARCHIVE_IMAGE" ] || die "no digest for gtfs-zone-rt-archive in gtfs/kustomization.yaml"
  FAILOVER_USER="$(id -u):$(id -g)"
  # /ingest is reachable through the tunnel, so the token is random per start.
  INGEST_API_TOKEN=$(openssl rand -hex 32)
  export RT_API_IMAGE RT_POLLERS_IMAGE RT_DELAY_ESTIMATOR_IMAGE \
    STATIC_IMPORTER_IMAGE CLOUDFLARED_IMAGE INGEST_API_TOKEN \
    RT_ARCHIVE_IMAGE FAILOVER_USER
}

cluster_ip() {
  grep -A8 'name: rt$' ../gtfs/ingressroutes.yaml |
    sed -n 's/.*external-dns.alpha.kubernetes.io\/target: "\(.*\)"/\1/p' | head -1
}

cf() {
  local method=$1 path=$2; shift 2
  local out
  out=$(curl -sS -m 20 -X "$method" "https://api.cloudflare.com/client/v4/$path" \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    -H 'Content-Type: application/json' "$@")
  jq -e '.success' <<<"$out" >/dev/null || die "Cloudflare: $(jq -c '.errors' <<<"$out")"
  echo "$out"
}

load_cloudflare() {
  CLOUDFLARE_API_TOKEN=$(sops decrypt --extract '["CLOUDFLARE_API_TOKEN"]' ../tofu/secrets/tofu.enc.yaml)
  ZONE_ID=$(cf GET "zones?name=$ZONE" | jq -r '.result[0].id')
}

records() {
  cf GET "zones/$ZONE_ID/dns_records?name=$HOST" |
    jq -c '[.result[] | select(.type == "A" or .type == "AAAA" or .type == "CNAME")]'
}

# Replaces HOST's address record in one transaction. $1 is the new record.
point_host() {
  local old
  old=$(records)
  if jq -e --argjson new "$1" 'length == 1 and .[0].type == $new.type and .[0].content == $new.content' <<<"$old" >/dev/null; then
    echo "$HOST already points at $(jq -r .content <<<"$1")"
    return
  fi
  cf POST "zones/$ZONE_ID/dns_records/batch" \
    -d "$(jq -n --argjson old "$old" --argjson new "$1" '{deletes: [$old[] | {id}], posts: [$new]}')" >/dev/null
  echo "$HOST now points at $(jq -r .content <<<"$1")"
}

setup() {
  [ ! -e "$SECRET" ] || die "$SECRET exists already"
  load_images
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  local run=(docker run --rm --user "$(id -u):$(id -g)" -e HOME=/work -v "$tmp:/work" "$CLOUDFLARED_IMAGE")
  echo "Open the URL below and pick $ZONE."
  "${run[@]}" tunnel login
  "${run[@]}" tunnel create "$TUNNEL_NAME"
  mkdir -p secrets
  "${run[@]}" tunnel token "$TUNNEL_NAME" | tr -d '\n' | jq -Rs '{TUNNEL_TOKEN: .}' >"$tmp/token.json"
  sops encrypt --filename-override "failover/$SECRET" --input-type json --output-type yaml \
    "$tmp/token.json" >"$tmp/token.enc.yaml"
  mv "$tmp/token.enc.yaml" "$SECRET"
  echo "Wrote failover/$SECRET (encrypted, safe to commit)."
}

need_tunnel() {
  [ -e "$SECRET" ] || die "no tunnel yet, run: failover.sh setup"
}

# Stopped containers left by a reboot would come back with an empty database.
clear_stopped() {
  if [ -n "$(docker compose ps -q --status exited db)" ]; then
    docker compose --profile public down -v
  fi
}

start() {
  need_tunnel
  load_images
  load_cloudflare
  TUNNEL_TOKEN=$(sops decrypt --extract '["TUNNEL_TOKEN"]' "$SECRET")
  export TUNNEL_TOKEN
  local id
  id=$(base64 -d <<<"$TUNNEL_TOKEN" | jq -r .t)
  mkdir -p recordings
  clear_stopped
  docker compose --profile public up -d --wait
  point_host "$(jq -n --arg n "$HOST" --arg c "$id.cfargotunnel.com" '{name: $n, type: "CNAME", content: $c, proxied: true, ttl: 1}')"
  echo "Resolvers can hold the old address for up to 5 minutes."
}

down() {
  local ip
  ip=$(cluster_ip)
  [ -n "$ip" ] || die "no target for $HOST in gtfs/ingressroutes.yaml"
  load_cloudflare
  point_host "$(jq -n --arg n "$HOST" --arg c "$ip" '{name: $n, type: "A", content: $c, proxied: false, ttl: 1}')"
  stop
}

# compose.yaml's required variables have to be set even to stop it.
stop() {
  load_images
  docker compose --profile public down -v
}

# Garage is only reachable in the cluster, so the merge runs in the recorder pod.
merge() {
  [ -d recordings ] || die "no recordings"
  local flag=""
  case "${1:-}" in
    "") ;;
    --apply) flag=--apply ;;
    *) die "merge takes only --apply" ;;
  esac
  tar -cf - merge_recording.py recordings |
    ssh "${FAILOVER_SSH:-kcfam}" "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl -n gtfs exec -i deploy/rt-archive-recorder -- sh -c 'd=\$(mktemp -d) && trap \"rm -rf \$d\" EXIT && tar -xf - -C \$d && python \$d/merge_recording.py \$d/recordings $flag'"
}

log() { echo "$(date '+%F %T') $*"; }

# Asks the cluster's own address, since HOST may point here.
cluster_ok() {
  curl -fsS -m 10 -o /dev/null --resolve "$HOST:443:$CLUSTER_IP" \
    "https://$HOST/columbia-county/trip_updates.pb" 2>/dev/null
}

online() { curl -fsS -m 10 -o /dev/null https://api.cloudflare.com/client/v4/ips 2>/dev/null; }

# Separate processes, so a failure in one does not end the loop.
bring_up() { ./failover.sh start; }
bring_down() { ./failover.sh down; }

ACTIVE=no
on_exit() {
  trap '' INT TERM
  [ "$ACTIVE" = yes ] || return 0
  log "stopping, handing $HOST back to the cluster"
  bring_down || log "hand back failed, run: failover.sh down"
}

take_over() {
  ACTIVE=yes
  bring_up && return 0
  log "start failed, undoing it"
  if bring_down; then ACTIVE=no; fi
  return 1
}

# $1: "once" returns after the first hand back, "forever" keeps watching.
follow() {
  local streak=0
  while :; do
    if cluster_ok; then
      if [ "$ACTIVE" = yes ]; then streak=$((streak + 1)); else streak=0; fi
    elif [ "$ACTIVE" = no ] && online; then
      streak=$((streak + 1))
    else
      streak=0
    fi
    if [ "$ACTIVE" = yes ] && [ "$streak" -ge "$BACK_CHECKS" ]; then
      log "cluster is back"
      if bring_down; then
        ACTIVE=no
        [ "$1" = forever ] || return 0
      fi
      streak=0
    elif [ "$ACTIVE" = no ] && [ "$streak" -ge "$DOWN_CHECKS" ]; then
      log "cluster is down, taking over"
      take_over || true
      streak=0
    fi
    sleep "$INTERVAL" &
    wait $!
  done
}

begin() {
  need_tunnel
  CLUSTER_IP=$(cluster_ip)
  [ -n "$CLUSTER_IP" ] || die "no target for $HOST in gtfs/ingressroutes.yaml"
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

up() {
  begin
  if cluster_ok; then die "the cluster is answering, nothing to do"; fi
  take_over || exit 1
  log "serving from here until the cluster is back (Ctrl-C stops)"
  follow once
}

watch() {
  begin
  # A run that was killed can leave HOST pointing here.
  load_cloudflare
  if [ "$(records | jq -r '.[0].type')" = CNAME ]; then
    if cluster_ok; then
      log "$HOST still points at the tunnel but the cluster is up"
      bring_down
    else
      log "$HOST already points at the tunnel, resuming"
      take_over || true
    fi
  fi
  log "watching $HOST at $CLUSTER_IP every ${INTERVAL}s"
  follow forever
}

service() {
  local unit="$HOME/.config/systemd/user/$TUNNEL_NAME.service"
  case "${1:-}" in
    "") ;;
    --remove)
      systemctl --user disable --now "$TUNNEL_NAME.service"
      rm -f "$unit"
      systemctl --user daemon-reload
      return ;;
    *) die "service takes only --remove" ;;
  esac
  need_tunnel
  mkdir -p "$(dirname "$unit")"
  # KillMode=mixed lets the exit trap hand back before its children are killed.
  cat >"$unit" <<UNIT
[Unit]
Description=Serve $HOST from here while the cluster is down
StartLimitIntervalSec=0

[Service]
ExecStart="$PWD/failover.sh" watch
Restart=on-failure
RestartSec=30
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now "$TUNNEL_NAME.service"
  # Without lingering it would start only at login.
  loginctl enable-linger || echo "run: sudo loginctl enable-linger $USER"
}

status() {
  load_cloudflare
  records | jq -r '.[] | "dns: \(.name) \(.type) \(.content)"'
  docker ps --filter label=com.docker.compose.project=gtfs-failover --format '{{.Names}}: {{.Status}}'
  curl -fsS -m 5 "http://localhost:$PORT/feeds" 2>/dev/null |
    jq -r '.[] | "\(.feed_name): vehicles=\(.has_vehicles) trip_updates=\(.has_trip_updates)"' ||
    echo "local feed: not running"
}

case "${1:-}" in
  setup) setup ;;
  local) load_images; clear_stopped; docker compose up -d --wait ;;
  up) up ;;
  watch) watch ;;
  start) start ;;
  merge) merge "${2:-}" ;;
  down) down ;;
  status) status ;;
  service) service "${2:-}" ;;
  *) usage; exit 1 ;;
esac
