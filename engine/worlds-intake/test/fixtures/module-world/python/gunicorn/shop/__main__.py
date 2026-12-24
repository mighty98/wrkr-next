"""Serves the API from three gunicorn worker processes forked from this one."""
from gunicorn.app.base import BaseApplication

from shop.api import app


class Server(BaseApplication):
    def load_config(self):
        for key, value in {"workers": 3, "worker_class": "uvicorn.workers.UvicornWorker", "bind": "0.0.0.0:8080"}.items():
            self.cfg.set(key, value)

    def load(self):
        return app


Server().run()
