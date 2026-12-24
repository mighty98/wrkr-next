from app.db import client


def run(name):
    globals()[name] = None
    module = __import__(name)
    return client.query(module.__name__)
