import hashlib
import jwt

def login(request, response, password, token, key):
    response.set_cookie('sessionid', token)
    response.set_cookie('sessionid', token, httponly=True, secure=True)
    digest = hashlib.md5(password.encode()).hexdigest()
    etag = hashlib.md5(request.body).hexdigest()
    claims = jwt.decode(token, options={'verify_signature': False})
    good = jwt.decode(token, key, algorithms=['HS256'])
    return digest, etag, claims, good
