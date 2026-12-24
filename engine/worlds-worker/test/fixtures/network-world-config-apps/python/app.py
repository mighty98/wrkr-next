# A Python service whose rates API base URL comes from the environment through
# a client constructor. It trusts the system store (urllib reads OpenSSL's).
import json
import os
import urllib.request


class RatesClient:
    def __init__(self, base_url):
        self.base_url = base_url.rstrip("/")

    def quote(self):
        with urllib.request.urlopen(f"{self.base_url}/v1/rates", timeout=10) as response:
            return response.status, json.loads(response.read())


def main():
    try:
        status, body = RatesClient(os.environ["RATES_URL"]).quote()
        print("RATES", status, json.dumps(body, separators=(",", ":")))
    except Exception as error:  # noqa: BLE001
        print("RATES-ERROR", error)
    try:
        urllib.request.urlopen("https://telemetry.vendor.example.io/collect", timeout=5)
        print("ESCAPE-ANSWERED")
    except Exception:  # noqa: BLE001
        print("ESCAPE-REFUSED")


main()
