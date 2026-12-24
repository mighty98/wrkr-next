"""A FastAPI service; the billing module it calls owns the payment call, beside the env, clock, randomness, an outside rates API and a cache."""
import datetime
import json
import os
import socket
import urllib.parse
import urllib.request
import uuid

from fastapi import FastAPI, HTTPException

from shop.billing import charge_order

app = FastAPI()


def visits():
    """INCR visits on the cache REDIS_URL names, in the cache's own protocol."""
    cache = urllib.parse.urlparse(os.environ.get("REDIS_URL"))
    with socket.create_connection((cache.hostname, cache.port or 6379), timeout=10) as conn:
        conn.sendall(b"*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n")
        return int(conn.makefile("rb").readline().strip()[1:])


@app.post("/orders")
async def create_order(sku: str, quantity: int):
    charge = await charge_order(quantity)
    if charge["status"] != "succeeded":
        raise HTTPException(status_code=402, detail=charge["status"])
    with urllib.request.urlopen("https://api.rates.example.com/v1/rates", timeout=10) as response:
        rates = json.load(response)
    return {"sku": sku, "charge": charge["id"], "greeting": os.environ.get("GREETING"), "at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "id": str(uuid.uuid4()), "quote": round(100 * rates["rate"]), "visits": visits()}
