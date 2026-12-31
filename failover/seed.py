"""Creates the Columbia County feed and tracker, and queues its GTFS import."""

import asyncio

from gtfs_zone_rt_api.accounts import resolve_login
from gtfs_zone_rt_api.database import get_session_factory
from gtfs_zone_rt_api.feed_load import request_feed_load
from gtfs_zone_rt_api.provisioning import upsert_feed, upsert_tracker

GTFS_URL = (
    "https://raw.githubusercontent.com/columbia-county-ny-transit/"
    "gtfs-generator/refs/heads/main/columbia_county_gtfs.zip"
)


async def main() -> None:
    async with get_session_factory()() as session:
        owner = (
            await resolve_login(session, provider="failover", subject="failover")
        ).user
        feed = await upsert_feed(
            session,
            feed_name="columbia-county",
            static_feed_url=GTFS_URL,
            owner_id=owner.id,
            update_url=False,
        )
        await upsert_tracker(
            session,
            feed_id=feed.id,
            nickname="Columbia County",
            device_key=None,
            tracker_id="columbia-county",
        )
        await session.commit()
        feed_id = feed.id
    request_feed_load(feed_id)


asyncio.run(main())
