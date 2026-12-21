"""Runs the installed mlx_lm HTTP server for Froglips.

The app feeds this file to the Python that owns `mlx_lm.server` over stdin,
together with a one-launch secret. It starts the stock server and adds the
rules the app relies on:

  * every request needs the secret, the exact loopback Host, and (from a
    browser) the app's own Origin;
  * only the model and draft model the app started are ever loaded;
  * only Python that belongs to the installed packages runs, never code that
    ships inside a model;
  * the kernel picks the port, and the app learns it over a private pipe;
  * the server exits when the app does.

`_boot` is provided by the launcher: token, origins, model, draft_model,
blocked_dirs. Must stay importable on Python 3.9 and need nothing beyond the
standard library and mlx_lm itself.
"""

import hashlib
import hmac
import http.server
import io
import json
import os
import select
import socketserver
import sys
import threading

HOST = "127.0.0.1"
MAX_BODY = 256 * 1024 * 1024
IDENTITY_PATH = "/froglips/identity"

TOKEN = _boot["token"]  # noqa: F821
ORIGINS = frozenset(_boot["origins"])  # noqa: F821
MODEL = _boot["model"]  # noqa: F821
DRAFT = _boot.get("draft_model")  # noqa: F821
BLOCKED_DIRS = [os.path.realpath(p) for p in _boot.get("blocked_dirs", [])]  # noqa: F821

# ── Private channel to the app ──────────────────────────────────────────────
# stdout carries events to the app and stdin stays open for as long as the app
# lives. Both move to private descriptors; library code sees /dev/null.

_events_fd = os.dup(1)
_app_fd = os.dup(0)
_null = os.open(os.devnull, os.O_RDWR)
os.dup2(_null, 0)
os.dup2(_null, 1)
_events_lock = threading.Lock()
# Held from the moment a refusal is being reported until the process exits, so
# the app can rely on the exit code once it has read the reason, even if it
# closes the pipe right away.
_refusing = threading.Lock()


def send(**event):
    with _events_lock:
        os.write(_events_fd, (json.dumps(event) + "\n").encode())


def fail(reason):
    _refusing.acquire()
    try:
        reason = " ".join(str(reason).split())[:600]
        os.write(2, ("error: " + reason + "\n").encode())
        send(event="failed", reason=reason)
    finally:
        os._exit(3)


def _exit_ok():
    # A refusal being reported decides the exit code. Waiting is bounded, so
    # the server still ends with the app if that report were ever stuck.
    _refusing.acquire(timeout=5)
    os._exit(0)


def _exit_with_app():
    app = os.getppid()
    try:
        while os.getppid() == app:
            ready, _, _ = select.select([_app_fd], [], [], 2)
            if ready and not os.read(_app_fd, 4096):
                break
    except OSError:
        pass
    _exit_ok()


threading.Thread(target=_exit_with_app, daemon=True).start()


# ── Load the installed server ───────────────────────────────────────────────

try:
    import mlx_lm.server as server
    import mlx_lm.utils as utils
except BaseException as e:  # noqa: B902
    fail("The installed mlx-lm could not be loaded (%s: %s). Reinstall it with: pip install -U mlx-lm" % (type(e).__name__, e))


def _version():
    return getattr(server, "__version__", None) or getattr(sys.modules.get("mlx_lm"), "__version__", "unknown")


def unsupported(detail=""):
    fail(
        "This version of mlx-lm (%s) is not supported by Froglips because its server works differently%s. "
        "Update Froglips, or install the tested version with: pip install mlx-lm==0.31.3"
        % (_version(), " (%s)" % detail if detail else "")
    )


_provider = getattr(server, "ModelProvider", None)
_handler = getattr(server, "APIHandler", None)
if not (
    callable(getattr(server, "main", None))
    and callable(getattr(_provider, "load", None))
    and isinstance(_handler, type)
    and issubclass(_handler, http.server.BaseHTTPRequestHandler)
    and callable(getattr(utils, "load_config", None))
):
    unsupported()


# ── Only installed Python runs ──────────────────────────────────────────────


class NeedsOwnCode(ValueError):
    pass


def needs_own_code(name):
    return NeedsOwnCode(
        "%s needs to run its own Python code (%s). Froglips only loads models that mlx-lm supports directly. "
        "Choose another version of this model." % (MODEL if not DRAFT else "%s (or its draft model %s)" % (MODEL, DRAFT), name)
    )


def _install_roots():
    roots = [sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix]
    roots += [p for p in sys.path if p]
    for name in ("mlx_lm", "mlx", "transformers", "huggingface_hub", "json"):
        path = getattr(sys.modules.get(name), "__file__", None)
        if path:
            roots.append(os.path.dirname(os.path.dirname(path)))
    return {os.path.realpath(r) for r in roots}


def _inside(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


ROOTS = _install_roots()
_known = {}


def installed(path):
    ok = _known.get(path)
    if ok is None:
        real = os.path.realpath(path)
        ok = not any(_inside(real, d) for d in BLOCKED_DIRS) and any(_inside(real, r) for r in ROOTS)
        _known[path] = ok
    return ok


def _audit(event, args):
    if event == "exec":
        name = getattr(args[0], "co_filename", "") if args else ""
    elif event == "import":
        name = args[1] if len(args) > 1 else ""
    else:
        return
    if isinstance(name, str) and name and not name.startswith("<") and not installed(name):
        raise needs_own_code(os.path.basename(name))


_load_config = utils.load_config


def load_config(*args, **kwargs):
    config = _load_config(*args, **kwargs)
    if isinstance(config, dict) and config.get("model_file") is not None:
        raise needs_own_code(config["model_file"])
    return config


utils.load_config = load_config
try:
    import transformers.dynamic_module_utils as _dynamic

    def _refuse_dynamic(class_name, *args, **kwargs):
        raise needs_own_code(class_name)

    _dynamic.get_class_in_module = _refuse_dynamic
except ImportError:
    pass
sys.addaudithook(_audit)


# ── Only the started model loads ────────────────────────────────────────────

PINNED = {"default_model", MODEL} | ({DRAFT} if DRAFT else set())
_load = _provider.load
_load_started = threading.Event()
_load_done = threading.Event()


def _explain(e):
    text = "%s: %s" % (type(e).__name__, e)
    if isinstance(e, NeedsOwnCode):
        return str(e)
    if "trust_remote_code" in text:
        return str(needs_own_code("its tokenizer"))
    return "%s could not be loaded (%s)" % (MODEL, text)


def load(self, *args, **kwargs):
    for value in list(args) + list(kwargs.values()):
        if value is not None and str(value) not in PINNED:
            raise ValueError("This server only serves %s" % MODEL)
    first = not _load_done.is_set()
    _load_started.set()
    try:
        result = _load(self, *args, **kwargs)
    except BaseException as e:  # noqa: B902
        if first:
            fail(_explain(e))
        raise
    _load_done.set()
    return result


_provider.load = load


# ── Every request is checked before it is dispatched ────────────────────────

Base = http.server.BaseHTTPRequestHandler
_parse_request = Base.parse_request
_send_header = Base.send_header
_end_headers = Base.end_headers
_log_request = Base.log_request


def _allowed_origin(self):
    origin = self.headers.get("Origin") if getattr(self, "headers", None) else None
    return origin if origin in ORIGINS else None


def send_header(self, keyword, value):
    # Upstream's own cross-origin headers are dropped; end_headers adds ours.
    if not str(keyword).lower().startswith("access-control-"):
        _send_header(self, keyword, value)


def end_headers(self):
    origin = _allowed_origin(self)
    if origin:
        _send_header(self, "Access-Control-Allow-Origin", origin)
        _send_header(self, "Access-Control-Allow-Methods", "GET, POST")
        _send_header(self, "Access-Control-Allow-Headers", "Authorization, Content-Type")
        _send_header(self, "Access-Control-Max-Age", "600")
        _send_header(self, "Vary", "Origin")
    _end_headers(self)


def log_request(self, *args, **kwargs):
    # The app's own frequent checks would push real errors out of its log view.
    if getattr(self, "path", None) != IDENTITY_PATH:
        _log_request(self, *args, **kwargs)


def reply(self, status, payload=None):
    """Answer directly and stop the request from reaching the server."""
    self.close_connection = True
    body = b"" if payload is None else json.dumps(payload).encode()
    self.send_response(status)
    if payload is not None:
        self.send_header("Content-Type", "application/json")
    self.send_header("Content-Length", str(len(body)))
    self.end_headers()
    self.wfile.write(body)
    return False


def refuse(self, status, message):
    # Read what the client already sent, so closing does not reset the
    # connection before it has seen the answer.
    try:
        self.connection.settimeout(1)
        left = min(int(self.headers.get("Content-Length") or 0), 1 << 20)
        if left > 0:
            self.rfile.read(left)
    except (OSError, ValueError):
        pass
    return reply(self, status, {"error": message})


def _bearer(self):
    scheme, _, value = (self.headers.get("Authorization") or "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


def pin_body(self):
    """Replace the request body with one that can only name our model."""
    if self.headers.get("Transfer-Encoding"):
        return refuse(self, 411, "Content-Length is required")
    try:
        length = int(self.headers.get("Content-Length") or -1)
    except ValueError:
        length = -1
    if length < 0:
        return reply(self, 411, {"error": "Content-Length is required"})
    if length > MAX_BODY:
        return refuse(self, 413, "Request is too large")
    try:
        body = json.loads(self.rfile.read(length))
    except (ValueError, RecursionError):
        return reply(self, 400, {"error": "Request is not valid JSON"})
    if not isinstance(body, dict):
        return reply(self, 400, {"error": "Request should be a JSON object"})
    if body.get("model") not in (None, "default_model", MODEL):
        return reply(self, 409, {"error": "This server only serves %s" % MODEL})
    if body.pop("draft_model", None) not in (None, "default_model", DRAFT):
        return reply(self, 409, {"error": "The draft model is fixed when the server starts"})
    if body.pop("adapters", None) is not None:
        return reply(self, 409, {"error": "Adapters are fixed when the server starts"})
    body["model"] = MODEL
    data = json.dumps(body).encode()
    del self.headers["Content-Length"]
    self.headers["Content-Length"] = str(len(data))
    self.rfile = io.BytesIO(data)
    return True


def admit(self):
    if self.headers.get_all("Host") != ["%s:%d" % (HOST, self.server.server_address[1])]:
        return refuse(self, 403, "Wrong host")
    if self.headers.get("Origin") is not None and _allowed_origin(self) is None:
        return refuse(self, 403, "Wrong origin")
    if self.command == "OPTIONS":
        return reply(self, 204)
    if self.command == "GET" and self.path == IDENTITY_PATH:
        # Proves to the app that this listener holds the secret, without the
        # app having to send it first.
        nonce = self.headers.get("X-Froglips-Nonce") or ""
        if not 32 <= len(nonce) <= 128:
            return refuse(self, 400, "Bad nonce")
        proof = hmac.new(TOKEN.encode(), nonce.encode("utf-8", "replace"), hashlib.sha256).hexdigest()
        return reply(self, 200, {"proof": proof})
    if not hmac.compare_digest(_bearer(self).encode("utf-8", "replace"), TOKEN.encode()):
        return refuse(self, 401, "Missing or wrong token")
    if self.command == "POST":
        return pin_body(self)
    if self.command != "GET":
        return refuse(self, 405, "Method not allowed")
    return True


def parse_request(self):
    return bool(_parse_request(self)) and admit(self)


Base.parse_request = parse_request
Base.send_header = send_header
Base.end_headers = end_headers
Base.log_request = log_request


# ── Report the port once the model is usable ────────────────────────────────

_server_bind = socketserver.TCPServer.server_bind
_server_activate = socketserver.TCPServer.server_activate


def server_bind(self):
    self.allow_reuse_address = False
    self.allow_reuse_port = False
    _server_bind(self)


def _announce(port):
    # Newer servers load in the background after they start listening.
    if _load_started.wait(10):
        _load_done.wait()
    send(event="ready", port=port)


def server_activate(self):
    _server_activate(self)
    if self.server_address[0] != HOST:
        fail("The model server tried to listen on %s instead of this Mac only" % (self.server_address[0],))
    threading.Thread(target=_announce, args=(self.server_address[1],), daemon=True).start()


socketserver.TCPServer.server_bind = server_bind
socketserver.TCPServer.server_activate = server_activate


# ── The checks above only hold if the server does not replace them ──────────


def _replaced(cls, base, names):
    """Names among `names` that `cls` or a non-stdlib class it inherits from
    defines itself, ahead of `base`."""
    found = []
    for klass in cls.__mro__:
        if klass is base:
            break
        if klass.__module__ not in ("http.server", "socketserver"):
            found += [n for n in names if n in vars(klass)]
    return found


_unguarded = _replaced(_handler, Base, ("parse_request", "handle", "handle_one_request", "send_header", "end_headers"))
for _cls in list(vars(server).values()):
    if isinstance(_cls, type) and issubclass(_cls, socketserver.TCPServer):
        _unguarded += _replaced(_cls, socketserver.TCPServer, ("server_bind", "server_activate"))
if _unguarded:
    unsupported("it replaces " + ", ".join(sorted(set(_unguarded))))

sys.argv[0] = "mlx_lm.server"
try:
    server.main()
except SystemExit as e:
    if e.code:
        fail("The installed mlx-lm (%s) did not accept its start options" % _version())
except BaseException as e:  # noqa: B902
    fail(_explain(e))
_exit_ok()
