"""A FastAPI service; the billing module it calls owns the payment call."""
from fastapi import FastAPI, HTTPException

from shop.billing import charge_order

app = FastAPI()


@app.post("/orders")
async def create_order(sku: str, quantity: int):
    charge = await charge_order(quantity)
    if charge["status"] != "succeeded":
        raise HTTPException(status_code=402, detail=charge["status"])
    return {"sku": sku, "charge": charge["id"]}
