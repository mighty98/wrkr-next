from flask import Flask, request, session

app = Flask(__name__)


@app.route("/posts", methods=["POST"])
def create_post():
    save(session["user"], request.form["body"])
    return "ok"


@app.route("/status", methods=["POST"])
def status():
    return "ok"


def save(user, body):
    pass
