import sqlite3
from flask import Flask, request

app = Flask(__name__)

def run_sql(query):
    return sqlite3.connect('app.db').execute(query).fetchall()

def find_user(name):
    return sqlite3.connect('app.db').execute("SELECT * FROM users WHERE name = '" + name + "'").fetchall()

@app.route('/a')
def a():
    return str(run_sql(f"SELECT * FROM users WHERE name = '{request.args['name']}'"))

@app.route('/b')
def b():
    return str(find_user(request.args['name']))
