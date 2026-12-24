from setuptools import setup

setup(
    name="orders",
    version="1.0.0",
    packages=["orders"],
    install_requires=["SQLAlchemy==2.0.36", "psycopg2-binary==2.9.10", "alembic==1.14.0"],
)
