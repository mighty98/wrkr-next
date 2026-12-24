import asyncio

from feed.client import fetch


async def gather(ids):
    """Fetches every id concurrently and returns the results in id order."""
    return list(await asyncio.gather(*(fetch(item) for item in ids)))


def summary():
    return "feed"
