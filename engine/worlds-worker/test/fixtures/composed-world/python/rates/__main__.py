import datetime
import json
import os
import sys
import urllib.request


def get(url):
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.loads(response.read().decode())


def main():
    base = sys.argv[1] if len(sys.argv) > 1 else "EUR"
    label = os.environ.get("PW_LABEL", "rate")
    quote = get("https://api.rates.example.com/v1/rates")
    print(label + "=" + base + ":" + str(quote["rate"]))
    print("year=" + str(datetime.datetime.now(datetime.timezone.utc).year))
    try:
        get("https://telemetry.vendor.example.io/collect")
        print("telemetry=answered")
        sys.exit(1)
    except OSError:
        print("telemetry=refused")


if __name__ == "__main__":
    main()
