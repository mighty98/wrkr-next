from app.db import client
from app.everything import *


def run():
    return client.query("select 1")
