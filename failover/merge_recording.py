"""Uploads failover recordings to the raw rt-archive bucket.

Runs in the cluster's rt-archive-recorder pod, see `failover.sh merge`:
    python merge_recording.py <recordings dir> [--apply]

The TIDES build reads an hour's files in name order (HH, HH.b, ...), so a
segment is uploaded only when it starts after everything the cluster has for
that hour. Nothing in the bucket is replaced.
"""

import io
import sys
import time
from datetime import datetime
from pathlib import Path

import obstore
from gtfs_zone_rt_archive.config import S3Settings
from gtfs_zone_rt_archive.raw import get_bytes, segment_keys
from gtfs_zone_rt_archive.store import compress, parse_segment
from gtfs_zone_rt_archive.upload import Uploader, s3_store

# The recorder uploads an hour shortly after it ends.
SETTLE = 900


def poll_times(data: bytes) -> list[float]:
    return [x["c"] for x in parse_segment(io.BytesIO(data)) if x.get("k") == "raw"]


def merge(store: obstore.store.ObjectStore, root: Path, apply: bool) -> int:
    uploader = Uploader(store, root)
    skipped = 0
    for plain in root.glob("*/*/*.jsonl"):
        compress(plain)
    for path in sorted(root.glob("*/*/*.jsonl.zst")):
        name = path.relative_to(root)
        data = path.read_bytes()
        times = poll_times(data)
        if not times:
            continue
        hour = datetime.fromisoformat(
            f"{path.parent.name}T{path.name[:2]}:00:00+00:00"
        ).timestamp()
        remote = [
            get_bytes(store, key) or b""
            for key in segment_keys(store, path.parts[-3], hour, hour + 3600)
        ]
        last = max((t for r in remote for t in poll_times(r)), default=0.0)
        if data in remote:
            print(f"done   {name}: already merged")
        elif time.time() < hour + 3600 + SETTLE:
            print(f"skip   {name}: hour not settled, retry later")
            skipped += 1
        elif min(times) <= last:
            print(f"skip   {name}: the cluster has later polls for this hour")
            skipped += 1
        elif apply:
            print(f"merged {name} as {uploader.upload_segment(path)}")
        else:
            print(f"would merge {name} ({len(times)} responses)")
    return skipped


if __name__ == "__main__":
    n = merge(s3_store(S3Settings.from_env()), Path(sys.argv[1]), "--apply" in sys.argv)
    print(f"{n} skipped" if n else "nothing skipped")
