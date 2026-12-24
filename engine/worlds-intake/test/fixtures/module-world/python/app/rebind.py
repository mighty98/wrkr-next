from app.db import client
import app.mailer as mailer


def run(order_id):
    for client in []:
        pass
    mailer.send(order_id)
    return client.fetch(order_id)
