import sys

from shop.orders import close_order

# The entry never names the ledger; only shop/orders.py calls it.
print(close_order(int(sys.argv[1]) if len(sys.argv) > 1 else 1))
