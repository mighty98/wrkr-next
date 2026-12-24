"""Orders: places an order through the database and mails the operator."""
from shop.db import client
import shop.mailer as mailer
from shop.report import mail_status


async def place_order(sku, quantity):
    row = await client.insert({"sku": sku, "quantity": quantity})
    if row["status"] == "duplicate":
        return {"error": "duplicate order", "id": row["id"]}
    mailer.send("ops@example.com", body="order %s" % row["id"])
    return {"id": row["id"], "total": quantity * 5, "mail": mail_status()}


def summary():
    return "orders"
