# A FastAPI service: env, wall clock, randomness and an outside API in one route.
import datetime, json, os, uuid, urllib.request
from fastapi import FastAPI

app = FastAPI()

@app.get("/quote")
def quote():
    with urllib.request.urlopen("https://api.rates.example.com/v1/rates", timeout=10) as response:
        rates = json.load(response)
    return {"greeting": os.environ.get("GREETING"), "at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "id": str(uuid.uuid4()), "quote": round(100 * rates["rate"])}
