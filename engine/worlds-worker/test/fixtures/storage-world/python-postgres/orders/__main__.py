"""An order CLI: records one order and prints every order.

Its database is reached through DATABASE_URL, which a storage world binds to an
owned postgres migrated by this repository's alembic migrations.
"""
import os
import sys

from sqlalchemy import create_engine, text


def main():
    engine = create_engine(os.environ["DATABASE_URL"])
    sku = sys.argv[1] if len(sys.argv) > 1 else "P-1"
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO orders (sku, quantity) VALUES (:sku, 2)"), {"sku": sku})
    with engine.connect() as connection:
        for row in connection.execute(text("SELECT sku, quantity FROM orders ORDER BY id")):
            print(f"{row.sku}={row.quantity}")


main()
