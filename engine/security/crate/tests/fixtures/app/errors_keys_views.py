import jwt
from flask import Flask, jsonify
app = Flask(__name__)
@app.route('/t')
def t():
    try:
        return jwt.encode({'id': 1}, 'secret', algorithm='HS256')
    except Exception as e:
        return jsonify(error=str(e)), 500
@app.route('/u')
def u():
    try:
        return 'ok'
    except ValueError as err:
        return str(err), 500
