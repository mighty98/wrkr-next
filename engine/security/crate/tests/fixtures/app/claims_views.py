from flask import Flask, request, g
app = Flask(__name__)
@app.route('/export')
def export():
    scope = request.args.get('scope')
    if scope == 'covering':
        return 'all'
    if g.user.role == 'admin':
        return 'all'
    return 'own'
