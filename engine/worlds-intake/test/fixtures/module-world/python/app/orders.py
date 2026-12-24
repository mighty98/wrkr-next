"""Orders: every binding form discovery proves, and the uses that keep one open."""
from app.db import client
from app.cache import cache as store
from .mail import send
import requests
import app.metrics as metrics
import os.path
from app.audit import (
    record,
    tracer,
)
from app.flags import flag, other_flag
from app.clock import now


async def place_order(sku, quantity=1):
    # client.drop() in a comment is not a call
    text = "client.drop() in a string is not a call"
    row = await client.insert({"sku": sku, "quantity": quantity})
    found = client.users.find(row["id"], fields=["name"])
    store.put(sku, row)
    send(to="ops@example.com", body=f"order {row['id']}")
    reply = requests.post("https://api.example.com/charge", json={"id": row["id"]}).json()
    metrics.count("orders")
    metrics.timer.start()
    record("placed", sku)
    return {"id": row["id"], "user": found, "reply": reply, "level": metrics.LEVEL, "at": now()}


def helper(tracer):
    return tracer.span()


def configure():
    store.ttl = 30
    handlers = [flag]
    print(f"{other_flag()}")
    return handlers


@requests.retry(3)
def flaky():
    pass


now = now
