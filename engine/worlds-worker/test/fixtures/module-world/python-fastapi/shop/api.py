"""A FastAPI service; the proof enters its route function directly."""
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from shop.payments import gateway

app = FastAPI()


class Order(BaseModel):
    sku: str
    quantity: int


@app.post("/orders")
def create_order(sku: str, quantity: int):
    order = Order(sku=sku, quantity=quantity)
    charge = gateway.charge(order.quantity * 5, currency="usd")
    if charge["status"] != "succeeded":
        raise HTTPException(status_code=402, detail=charge["status"])
    return {"sku": order.sku, "charge": charge["id"]}
