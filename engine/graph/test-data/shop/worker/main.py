import json
import os
import requests
from kafka import KafkaConsumer

BASE = os.environ["API_URL"]


def handle(event):
    order_id = event["order_id"]
    order = requests.get(f"{BASE}/api/orders/{order_id}").json()
    send_mail(order["total"])


def send_mail(total):
    print(total)


def run():
    consumer = KafkaConsumer("order.created", "order.cancelled")
    for message in consumer:
        handle(json.loads(message.value))
