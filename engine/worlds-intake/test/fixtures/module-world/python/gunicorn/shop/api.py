import os

from fastapi import FastAPI

from shop.billing import charge_order

app = FastAPI()


@app.post("/orders")
def create_order(quantity: int):
    return {"charge": charge_order(quantity)["id"], "worker": os.getpid()}
