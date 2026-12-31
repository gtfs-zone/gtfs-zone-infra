"""Points HOST back at this server when failover/failover.sh left it on the tunnel.

Exits 0 when there is nothing to do or the server is not ready, 1 on an API
error or a record it does not recognise.
"""

import http.client
import json
import os
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request

HOST = os.environ["HOST"]
ZONE = os.environ["ZONE"]
SERVER_IP = os.environ["SERVER_IP"]
SERVER_PORT = int(os.environ.get("SERVER_PORT", "443"))
TUNNEL_TARGET = os.environ["TUNNEL_TARGET"]
FEED_PATH = os.environ["FEED_PATH"]
OUTSIDE_URL = os.environ["OUTSIDE_URL"]
OUTSIDE_ORIGIN = os.environ["OUTSIDE_ORIGIN"]
CHECKS = int(os.environ.get("CHECKS", "10"))
INTERVAL = float(os.environ.get("INTERVAL", "30"))
TIMEOUT = float(os.environ.get("TIMEOUT", "10"))
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() not in ("", "0", "false", "no")
API = os.environ.get("CLOUDFLARE_API", "https://api.cloudflare.com/client/v4")
TOKEN = os.environ["CF_API_TOKEN"]


class ApiError(Exception):
    pass


def log(message):
    print(f"{time.strftime('%F %T')} {message}", flush=True)


def cf(method, path, body=None):
    request = urllib.request.Request(
        f"{API}/{path}",
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            answer = json.load(response)
    except urllib.error.HTTPError as error:
        raise ApiError(f"{method} {path.split('?')[0]}: HTTP {error.code}") from None
    except (OSError, ValueError, http.client.HTTPException) as error:
        raise ApiError(f"{method} {path.split('?')[0]}: {error}") from None
    if not answer.get("success"):
        raise ApiError(f"{method} {path.split('?')[0]}: {answer.get('errors')}")
    return answer["result"]


def address_records(zone_id):
    found = cf("GET", f"zones/{zone_id}/dns_records?name={HOST}")
    return [r for r in found if r["type"] in ("A", "AAAA", "CNAME")]


def is_ours(records):
    return len(records) == 1 and (records[0]["type"], records[0]["content"]) == ("CNAME", TUNNEL_TARGET)


def is_server(records):
    return len(records) == 1 and (records[0]["type"], records[0]["content"]) == ("A", SERVER_IP)


def feed_problem():
    """Fetches the feed from SERVER_IP, since HOST resolves to the tunnel."""
    try:
        with socket.create_connection((SERVER_IP, SERVER_PORT), TIMEOUT) as raw:
            with ssl.create_default_context().wrap_socket(raw, server_hostname=HOST) as tls:
                connection = http.client.HTTPConnection(HOST)
                connection.sock = tls
                connection.request("GET", FEED_PATH)
                response = connection.getresponse()
                response.read()
    except (OSError, http.client.HTTPException) as error:
        return f"feed at {SERVER_IP}: {error}"
    return None if response.status == 200 else f"feed at {SERVER_IP}: HTTP {response.status}"


def outside_problem():
    """Has Cloudflare's edge fetch a page from this server.

    The router's hairpin NAT can answer feed_problem() while the internet
    cannot get in.
    """
    # Cloudflare rejects urllib's default User-Agent.
    headers = {"Origin": OUTSIDE_ORIGIN, "User-Agent": "dns-reclaim"}
    try:
        with urllib.request.urlopen(
            urllib.request.Request(OUTSIDE_URL, headers=headers), timeout=2 * TIMEOUT
        ) as response:
            response.read()
            return None if response.status == 200 else f"from outside: HTTP {response.status}"
    except urllib.error.HTTPError as error:
        return f"from outside: HTTP {error.code}"
    except (OSError, http.client.HTTPException) as error:
        return f"from outside: {error}"


def main():
    zones = cf("GET", f"zones?name={ZONE}")
    if len(zones) != 1:
        raise ApiError(f"zone {ZONE} not visible to this token")
    zone_id = zones[0]["id"]

    records = address_records(zone_id)
    if is_server(records):
        log(f"{HOST} points at {SERVER_IP}, nothing to do")
        return 0
    if not is_ours(records):
        shown = [f"{r['type']} {r['content']}" for r in records] or "nothing"
        log(f"{HOST} points at {shown}, not at the failover tunnel: leaving it alone")
        return 1

    log(f"{HOST} points at the failover tunnel, checking this server {CHECKS} times")
    for n in range(1, CHECKS + 1):
        if n > 1:
            time.sleep(INTERVAL)
        problem = feed_problem() or outside_problem()
        if problem:
            log(f"check {n}/{CHECKS} failed, leaving the tunnel in place: {problem}")
            return 0
        log(f"check {n}/{CHECKS} ok")

    before, records = records, address_records(zone_id)
    if is_server(records):
        log(f"{HOST} was handed back meanwhile, nothing to do")
        return 0
    if not is_ours(records) or records[0]["id"] != before[0]["id"]:
        log(f"{HOST} changed during the checks, leaving it alone")
        return 0
    if DRY_RUN:
        log(f"dry run: would point {HOST} at {SERVER_IP}")
        return 0
    # One transaction: if the workstation replaced the record first, the delete
    # fails and so does the whole batch. The new record matches external-dns's.
    cf("POST", f"zones/{zone_id}/dns_records/batch", {
        "deletes": [{"id": records[0]["id"]}],
        "posts": [{"name": HOST, "type": "A", "content": SERVER_IP, "proxied": False, "ttl": 1}],
    })
    log(f"{HOST} now points at {SERVER_IP}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ApiError as error:
        log(f"Cloudflare: {error}")
        sys.exit(1)
