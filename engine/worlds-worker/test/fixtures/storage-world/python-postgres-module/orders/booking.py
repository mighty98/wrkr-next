from sqlalchemy import text

from orders.pricing import quantity


def book(engine, sku):
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO orders (sku, quantity) VALUES (:sku, :quantity)"), {"sku": sku, "quantity": quantity(sku)})
