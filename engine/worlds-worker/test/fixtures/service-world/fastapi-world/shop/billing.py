from shop.payments import gateway


async def charge_order(quantity):
    return await gateway.charge(quantity * 5, currency="usd")
