from flask import Flask, request
from flask_wtf import FlaskForm
from wtforms import StringField
from sqlalchemy import text
import tornado.web
import sqlite3
import libuser

app = Flask(__name__)
conn = sqlite3.connect("app.db")


class LoginForm(FlaskForm):
    username = StringField("username")


@app.route("/user")
def get_user():
    user_id = request.args.get("id", "")
    query = "SELECT * FROM users WHERE id = '" + user_id + "'"
    return str(run_query(query))


@app.route("/search")
def search():
    q = request.args.get("q", "")
    return str(session.query(Note).filter(text(f"body like '%{q}%'")).all())


@app.route("/safe")
def safe():
    q = request.args.get("q", "")
    return str(session.execute(text("select 1 where a = :a"), {"a": q}))


@app.route("/login", methods=["POST"])
def login():
    form = LoginForm()
    if form.validate_on_submit():
        conn.execute(f"SELECT * FROM users WHERE username = '{form.username.data}'")
    return libuser.find(request.form["name"])


class Login(tornado.web.RequestHandler):
    def post(self):
        uname = self.get_argument("username")
        conn.cursor().execute("SELECT * FROM users WHERE name = '" + uname + "'")


def lookup(name):
    return conn.execute(f"SELECT * FROM users WHERE name = '{name}'").fetchall()
