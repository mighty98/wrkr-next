from flask import Flask, request
from .models import User, db
app = Flask(__name__)
@app.route('/me', methods=['PUT'])
def me():
    user = User.query.get(1)
    for key, value in request.json.items():
        setattr(user, key, value)
    other = User(**request.json)
    safe = User(name=request.json['name'])
    db.session.commit()
    return 'ok'
