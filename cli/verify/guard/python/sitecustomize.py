# Loaded into every Python process of an app the wrkr runs on a copy (cli/verify/gate.js), before the app's own code. The
# gate is asked for each new place a connection goes to; what it refuses fails as a closed port does.
import os
import sys


def _guard():
    import http.client
    import json
    import socket
    import threading

    gate, copy = int(os.environ["WRKR_GATE"]), os.environ.get("WRKR_COPY")
    state, known = threading.local(), {}
    connect, connect_ex = socket.socket.connect, socket.socket.connect_ex

    def ask(what):
        key = json.dumps(what, sort_keys=True)
        if key in known:
            return known[key]
        s, text = socket.socket(socket.AF_INET, socket.SOCK_STREAM), b""
        try:
            connect(s, ("127.0.0.1", gate))
            s.sendall((json.dumps({**what, "copy": copy, "pid": os.getpid()}) + "\n").encode())
            while True:
                part = s.recv(65536)
                if not part:
                    break
                text += part
            said = json.loads(text)
        except (OSError, ValueError):
            said = {"no": "the wrkr is gone"}
        finally:
            s.close()
        if said.get("keep"):
            known[key] = said
        return said

    def refused(self, address):
        if self.family == getattr(socket, "AF_UNIX", None):
            what = {"path": address if isinstance(address, str) else repr(address)}
        elif self.family in (socket.AF_INET, socket.AF_INET6) and self.type & socket.SOCK_STREAM:
            what = {"to": address[0], "port": address[1]}
        else:
            return None
        what["method"] = getattr(state, "method", None)
        no = ask(what).get("no")
        return no and "%s (closed by the wrkr: %s)" % (what.get("path") or "%s:%s" % (what["to"], what["port"]), no)

    def guarded(self, address):
        no = refused(self, address)
        if no:
            raise ConnectionRefusedError(111, "Connection refused: " + no)
        return connect(self, address)

    def guarded_ex(self, address):
        return 111 if refused(self, address) else connect_ex(self, address)

    socket.socket.connect, socket.socket.connect_ex = guarded, guarded_ex

    # A request over HTTP says itself whether it reads. One that writes is not begun on a connection opened for reading.
    begin, opens = http.client.HTTPConnection.putrequest, http.client.HTTPConnection.connect

    def putrequest(self, method, *args, **more):
        self._wrkr = method.upper()
        if self.sock is not None and self._wrkr not in ("GET", "HEAD", "OPTIONS"):
            self.close()
        return begin(self, method, *args, **more)

    def opened(self):
        state.method = getattr(self, "_wrkr", None)
        try:
            return opens(self)
        finally:
            state.method = None

    http.client.HTTPConnection.putrequest, http.client.HTTPConnection.connect = putrequest, opened


# (Another sitecustomize of this computer runs as it would have.)
def _next():
    mine = os.path.dirname(os.path.abspath(__file__))
    for d in sys.path:
        at = os.path.join(d or ".", "sitecustomize.py")
        if os.path.abspath(d or ".") != mine and os.path.isfile(at):
            with open(at, "rb") as f:
                exec(compile(f.read(), at, "exec"), {"__name__": "sitecustomize", "__file__": at})
            return


if os.environ.get("WRKR_GATE"):
    _guard()
_next()
