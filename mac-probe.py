# Seen, not guessed: what a plain Python on this machine says to a name without a dot in TLS, and to a device made by somebody who is not root.
import os, socket, ssl, stat, sys, tempfile
print(sys.version, ssl.OPENSSL_VERSION, 'uid', os.geteuid() if hasattr(os, 'geteuid') else None)
for name in ('a', 'localhost', 'a.example.com'):
    for check in (True, False):
        context = ssl.create_default_context()
        context.check_hostname = check
        try:
            context.wrap_bio(ssl.MemoryBIO(), ssl.MemoryBIO(), server_hostname=name)
            print('tls', name, 'the name is checked' if check else 'the name is not checked', 'fine')
        except Exception as e:
            print('tls', name, 'the name is checked' if check else 'the name is not checked', repr(e))
at = tempfile.mkdtemp()
for what, make in (('mknod', lambda f: os.mknod(f)), ('mknod of a pipe', lambda f: os.mknod(f, 0o600 | stat.S_IFIFO)), ('mkfifo', os.mkfifo)):
    try:
        make(os.path.join(at, what))
        print(what, 'fine')
    except Exception as e:
        print(what, repr(e))
