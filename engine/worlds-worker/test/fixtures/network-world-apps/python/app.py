# A Python service using only the standard library's TLS defaults.
import json, ssl, urllib.request

def get(url):
    with urllib.request.urlopen(url, timeout=10) as response:
        return response.status, response.read().decode()

status, body = get("https://api.rates.example.com/v1/rates")
print("RATES", status, body, flush=True)
try:
    get("https://telemetry.vendor.example.io/collect")
    print("ESCAPE-ANSWERED", flush=True)
    raise SystemExit(1)
except OSError:
    print("ESCAPE-REFUSED", flush=True)
