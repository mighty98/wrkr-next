from shop.ledger import record


def close_order(quantity):
    entry = record("order", quantity * 5)
    return f"closed {quantity} as {entry}"
