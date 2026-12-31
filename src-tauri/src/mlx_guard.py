"""Runs the installed mlx_lm HTTP server for Froglips.

Follows `mlx_guard_base.py`, which says what the guard is for. Must stay
importable on Python 3.9 and need nothing beyond the standard library and
mlx_lm itself.
"""

import http.server
import io
import socketserver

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

only_installed_python(utils)  # noqa: F821


# ── What the loaded model leaves free sets the limits ───────────────────────

# Reading a prompt needs working memory that grows with the step and with the
# conversation: a model of 99 GB on a Mac that lets it use 115 GB fails at
# 32,000 tokens with steps of 4096 and reads 127,000 with steps of 1024.
LARGEST_STEP = 4096
FREE_FOR_LARGEST_STEP = 32 << 30
SMALLEST_STEP = 512

# mlx-lm keeps past conversations so that the next message is answered sooner,
# but looks at its limit only while two replies overlap. Here the limit holds
# for everything kept, and is at most half of what the loaded model leaves
# free: the other half is for the reply being written.
LEAST_KEPT = 512 << 20
_keep = None
_prompt_cache = getattr(server, "LRUPromptCache", None)
_insert_cache = getattr(_prompt_cache, "insert_cache", None)


def fit_to_memory(provider):
    global _keep
    options = getattr(provider, "cli_args", None)
    _keep = getattr(options, "prompt_cache_bytes", None)
    try:
        import mlx.core as mx

        free = mx.device_info()["max_recommended_working_set_size"] - mx.get_active_memory()
    except Exception:  # an mlx that cannot say: what was asked for
        return
    if _keep:
        _keep = options.prompt_cache_bytes = min(_keep, max(free // 2, LEAST_KEPT))
    step = LARGEST_STEP
    while step > SMALLEST_STEP and free * LARGEST_STEP < step * FREE_FOR_LARGEST_STEP:
        step //= 2
    if getattr(options, "prefill_step_size", 0) > step:
        options.prefill_step_size = step


def insert_cache(self, *args, **kwargs):
    if _keep:
        self.max_bytes = _keep
    return _insert_cache(self, *args, **kwargs)


if callable(_insert_cache):
    _prompt_cache.insert_cache = insert_cache


# ── Only the started model loads ────────────────────────────────────────────

PINNED = {"default_model", MODEL} | ({DRAFT} if DRAFT else set())
_load = _provider.load
_load_started = threading.Event()
_load_done = threading.Event()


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
    if first:
        fit_to_memory(self)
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
        proof = proof_of(self.headers.get("X-Froglips-Nonce") or "")
        return reply(self, 200, {"proof": proof}) if proof else refuse(self, 400, "Bad nonce")
    if not holds_token(self.headers.get("Authorization")):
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
