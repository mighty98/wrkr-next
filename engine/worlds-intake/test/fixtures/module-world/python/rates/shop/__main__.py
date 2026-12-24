import json
import sys
import urllib.request

from shop.booking import book


def get(url):
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.loads(response.read().decode())


# The rates service is answered by the network world, the ledger call (made in
# shop/booking.py) by the module tier, and the telemetry call is refused.
base = sys.argv[1] if len(sys.argv) > 1 else "EUR"
quote = get("https://api.rates.example.com/v1/rates")
print(f"quote={base}:{quote['rate']} entry={book(base, quote['rate'])}")
try:
    get("https://telemetry.vendor.example.io/collect")
    print("telemetry=answered")
    sys.exit(1)
except OSError:
    print("telemetry=refused")
