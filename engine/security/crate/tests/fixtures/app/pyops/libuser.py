import sqlite3


def find(name):
    c = sqlite3.connect("app.db").cursor()
    return c.execute("SELECT * FROM users WHERE name = '%s'" % name).fetchall()
