import os
import tarfile
from flask import Flask, request
from werkzeug.utils import secure_filename

app = Flask(__name__)


@app.route("/up", methods=["POST"])
def up():
    file = request.files["file"]
    file.save("uploads/" + file.filename)
    return "ok"


@app.route("/up-safe", methods=["POST"])
def up_safe():
    file = request.files["file"]
    file.save("uploads/" + secure_filename(file.filename))
    return "ok"


@app.route("/archive")
def archive():
    with tarfile.open(request.args.get("p")) as tf:
        return tf.getnames()[0]


def django_upload(request):
    uploaded_file = request.FILES["benefits"]
    with open(os.path.join("/var/data", uploaded_file.name), "wb+") as dest:
        dest.write(uploaded_file.read())
