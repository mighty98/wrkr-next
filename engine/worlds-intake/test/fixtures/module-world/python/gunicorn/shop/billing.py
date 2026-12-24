from shop.payments import gateway


def charge_order(quantity):
    return gateway.charge(quantity * 5, currency="usd")
