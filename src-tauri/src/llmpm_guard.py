"""Runs `llmpm serve` for Froglips.

The app feeds this file over stdin to the Python that runs llmpm, together
with a one-launch secret. Every request must carry that secret and the exact
loopback Host, and none may come from a web page. The server exits when the
app does.

`_boot` is provided by the launcher: token, argv. Must stay importable on
Python 3.9 and need nothing beyond the standard library and llmpm itself.
"""

import hmac
import http.server
import os
import select
import socketserver
import sys
import threading

HOST = "127.0.0.1"
TOKEN = _boot["token"]  # noqa: F821
HOOKED = ("parse_request", "handle", "handle_one_request")


def fail(reason):
    os.write(2, ("error: %s\n" % reason).encode())
    os._exit(3)


# stdin stays open for as long as the app lives; library code sees /dev/null.
_app_fd = os.dup(0)
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)


def _exit_with_app():
    app = os.getppid()
    try:
        while os.getppid() == app:
            ready, _, _ = select.select([_app_fd], [], [], 2)
            if ready and not os.read(_app_fd, 4096):
                break
    except OSError:
        pass
    os._exit(0)


threading.Thread(target=_exit_with_app, daemon=True).start()


# ── Every request is checked before it is dispatched ────────────────────────

Base = http.server.BaseHTTPRequestHandler
_parse_request = Base.parse_request


def _bearer(self):
    scheme, _, value = (self.headers.get("Authorization") or "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


def parse_request(self):
    if not _parse_request(self):
        return False
    if self.headers.get_all("Host") != ["%s:%d" % (HOST, self.server.server_address[1])]:
        self.send_error(403, "Wrong host")
    elif self.headers.get("Origin") is not None:
        self.send_error(403, "Requests from web pages are not accepted")
    elif not hmac.compare_digest(_bearer(self).encode("utf-8", "replace"), TOKEN.encode()):
        self.send_error(401, "Missing or wrong token")
    else:
        return True
    return False


Base.parse_request = parse_request


def _replaced(cls):
    """Hooks that `cls` or a non-stdlib class it inherits from defines itself."""
    found = []
    for klass in cls.__mro__:
        if klass is Base:
            break
        if klass.__module__ != "http.server":
            found += [n for n in HOOKED if n in vars(klass)]
    return found


_server_activate = socketserver.TCPServer.server_activate


def server_activate(self):
    handler = getattr(self, "RequestHandlerClass", None)
    if not (isinstance(handler, type) and issubclass(handler, Base)) or _replaced(handler):
        fail("This version of llmpm is not supported by Froglips because its server works differently")
    if self.server_address[0] != HOST:
        fail("llmpm tried to listen on %s instead of this Mac only" % (self.server_address[0],))
    _server_activate(self)


socketserver.TCPServer.server_activate = server_activate

sys.argv = ["llmpm"] + [str(a) for a in _boot["argv"]]  # noqa: F821
try:
    from llmpm.cli import entry
except BaseException as e:  # noqa: B902
    fail("llmpm could not be loaded (%s: %s). Reinstall it with: pip install -U llmpm" % (type(e).__name__, e))
entry()
