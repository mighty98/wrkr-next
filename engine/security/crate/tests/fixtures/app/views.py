import os
import sqlite3
import subprocess
from flask import Flask, request, render_template_string

app = Flask(__name__)

def run_query(sql):
    conn = sqlite3.connect("app.db")
    return conn.cursor().execute(sql).fetchall()

# VULN sql-injection (through helper)
@app.route("/user")
def user():
    name = request.args.get("name")
    return str(run_query("SELECT * FROM users WHERE name = '%s'" % name))

# SAFE parameterized
@app.route("/user2")
def user2():
    conn = sqlite3.connect("app.db")
    return str(conn.cursor().execute("SELECT * FROM users WHERE name = ?", (request.args.get("name"),)).fetchall())

# VULN command-injection
@app.route("/ls")
def ls():
    d = request.args["dir"]
    return os.popen("ls " + d).read()

# SAFE list argv without shell
@app.route("/ls2")
def ls2():
    d = request.args["dir"]
    return subprocess.run(["ls", d], capture_output=True).stdout

# VULN template-injection
@app.route("/greet")
def greet():
    return render_template_string("Hello " + request.args.get("who", ""))

# SAFE int
@app.route("/item")
def item():
    i = int(request.args.get("id"))
    conn = sqlite3.connect("app.db")
    return str(conn.cursor().execute("SELECT * FROM items WHERE id = %d" % i).fetchall())

# VULN path-traversal (route param)
@app.route("/read/<name>")
def read(name):
    with open(os.path.join("/srv/files", name)) as f:
        return f.read()
