"""A shipping quote service: GET /quote?kg=N&to=CC prices a parcel from the carrier's rate API.
GET /health answers ok."""
import os
import uuid
from datetime import datetime, timezone

import requests
from flask import Flask, jsonify, request

from pricing import parcel_cents

RATES_URL = "https://api.carrier.example.com/v2/rates"
app = Flask(__name__)


@app.get("/health")
def health():
    return "ok"


@app.get("/quote")
def quote():
    try:
        kg = float(request.args.get("kg", ""))
    except ValueError:
        return jsonify(error="kg must be a number"), 400
    country = request.args.get("to", "").upper()
    rates = requests.get(RATES_URL, params={"to": country}, timeout=5).json()
    return jsonify(
        to=country,
        kg=kg,
        cents=parcel_cents(kg, rates),
        quote=uuid.uuid4().hex[:12],
        at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
    )


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))
