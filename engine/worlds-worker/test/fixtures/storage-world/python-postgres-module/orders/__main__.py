"""An order CLI: books one order and prints every order.

Its database is reached through DATABASE_URL, which a storage world binds to an
owned postgres migrated by this repository's alembic migrations. The quantity
comes from the pricing service, which orders/booking.py calls (the entry never
names it); a module tier answers that call.
"""
import os
import sys

from sqlalchemy import create_engine, text

from orders.booking import book


def main():
    engine = create_engine(os.environ["DATABASE_URL"])
    book(engine, sys.argv[1] if len(sys.argv) > 1 else "P-1")
    with engine.connect() as connection:
        for row in connection.execute(text("SELECT sku, quantity FROM orders ORDER BY id")):
            print(f"{row.sku}={row.quantity}")


main()
