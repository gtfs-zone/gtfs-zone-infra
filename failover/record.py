"""Records the feeds still reachable during a failover, without uploading them.

Same files as the cluster's rt-archive recorder, kept on local disk for
`failover.sh merge`.
"""

import logging
import signal
import threading
from pathlib import Path

from gtfs_zone_rt_archive.config import FeedsFile
from gtfs_zone_rt_archive.heartbeat import Health
from gtfs_zone_rt_archive.recorder import FeedRecorder

SERVED_HERE = {"columbia-county"}


class NoUpload:
    def wake(self, _path: Path | None = None) -> None:
        pass


logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)

feeds = {
    name: feed
    for name, feed in FeedsFile.load(Path("/config/feeds.yaml")).enabled().items()
    if name in SERVED_HERE or "//gtfs-api:" not in feed.vehicle_positions
}
stop = threading.Event()
for sig in (signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, lambda *_: stop.set())

health = Health(feeds)
threads = [
    threading.Thread(
        target=FeedRecorder(name, feed, Path("/data"), NoUpload(), health).run,
        args=(stop,),
    )
    for name, feed in feeds.items()
]
logging.info("recording %s", ", ".join(feeds))
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
