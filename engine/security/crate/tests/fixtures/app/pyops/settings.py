import os

DEBUG = os.environ.get("DJANGO_DEBUG", "1") == "1"
TEMPLATE_DEBUG = os.environ.get("TEMPLATE_DEBUG", "0") == "1"
