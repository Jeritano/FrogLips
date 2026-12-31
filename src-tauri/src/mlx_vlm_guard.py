"""Runs the installed mlx_vlm HTTP server for Froglips.

Follows `mlx_guard_base.py`, which says what the guard is for. mlx_vlm runs
model types mlx_lm does not know, and models that see images. Its server does
far more than chat (other kinds of models, clusters of Macs, live settings), so
the guard stands in front of it and lets one kind of request through: a chat
with the model the app started.
"""

import asyncio
import socket
import time

# Chats stay in memory. The server would otherwise keep what it has read of
# them in files, for the next start.
os.environ["APC_ENABLED"] = "1"
os.environ["APC_DISK_ENABLED"] = "0"
os.environ.pop("MLX_TRUST_REMOTE_CODE", None)

CHAT_PATH = "/v1/chat/completions"

# ── Load the installed server ───────────────────────────────────────────────

try:
    import uvicorn
    import mlx_vlm.utils as utils
    import mlx_vlm.server.cli as cli

    server = sys.modules["mlx_vlm.server.app"]
except BaseException as e:  # noqa: B902
    fail("The installed mlx-vlm could not be loaded (%s: %s). Reinstall it with: ~/.venvs/mlx-vlm/bin/pip install -U mlx-vlm" % (type(e).__name__, e))


def unsupported(detail=""):
    fail(
        "This version of mlx-vlm (%s) is not supported by Froglips because its server works differently%s. "
        "Update Froglips, or install the tested version with: ~/.venvs/mlx-vlm/bin/pip install mlx-vlm==0.8.6"
        % (getattr(server, "__version__", "unknown"), " (%s)" % detail if detail else "")
    )


if not (
    callable(getattr(cli, "main", None))
    and getattr(cli, "uvicorn", None) is uvicorn
    and callable(getattr(server, "app", None))
    and callable(getattr(server, "_get_cached_model", None))
    and callable(getattr(utils, "load_config", None))
):
    unsupported()

only_installed_python(utils)  # noqa: F821

# ── Only the started model loads ────────────────────────────────────────────

_load = server._get_cached_model
_no_adapter = (None, getattr(server, "_INHERIT_ADAPTER", None))
_cancelled = getattr(server, "ModelLoadCancelled", ())
_load_started = threading.Event()
_load_done = threading.Event()


def _reason(e):
    """The server wraps the first error; the guard's own says it best."""
    cause = e
    while cause is not None:
        if isinstance(cause, NeedsOwnCode):
            return str(cause)
        cause = cause.__cause__ or cause.__context__
    return _explain(getattr(e, "detail", None) and ValueError(e.detail) or e)


def load(model_path, adapter_path=None, *, model_kind="auto", revision=None, **kwargs):
    if (
        model_path != MODEL
        or not any(adapter_path is a for a in _no_adapter)
        or model_kind not in ("auto", "text_generation")
        or revision is not None
    ):
        raise ValueError("This server only serves %s" % MODEL)
    first = not _load_done.is_set()
    _load_started.set()
    try:
        result = _load(model_path, None, model_kind="text_generation", **kwargs)
    except _cancelled:
        raise
    except BaseException as e:  # noqa: B902
        if first:
            fail(_reason(e))
        raise
    _load_done.set()
    return result


server._get_cached_model = load

# ── Every request is checked before the server sees it ──────────────────────

# What a chat may set. The server knows more, such as files of its own to load
# and summaries it makes of a long chat by itself.
CHAT_FIELDS = frozenset(
    (
        "model messages stream stream_options temperature top_p top_k min_p seed stop max_tokens max_completion_tokens "
        "presence_penalty frequency_penalty repetition_penalty tools tool_choice response_format reasoning_effort "
        "enable_thinking"
    ).split()
)


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def pinned_body(data):
    """The request body, naming our model and nothing outside the request."""
    try:
        body = json.loads(data)
    except (ValueError, RecursionError):
        raise Refused(400, "Request is not valid JSON")
    if not isinstance(body, dict):
        raise Refused(400, "Request should be a JSON object")
    if body.get("model") not in (None, "default_model", MODEL):
        raise Refused(409, "This server only serves %s" % MODEL)
    if body.pop("draft_model", None) is not None:
        raise Refused(409, "The draft model is fixed when the server starts")
    if body.pop("adapters", None) is not None or body.pop("adapter_path", None) is not None:
        raise Refused(409, "Adapters are fixed when the server starts")
    # How mlx_lm is told how much to think. This server has fields for it, and
    # needs them to tell the thinking from the answer.
    thinking = body.pop("chat_template_kwargs", None) or {}
    if not isinstance(thinking, dict) or not set(thinking) <= {"enable_thinking", "reasoning_effort"}:
        raise Refused(400, "chat_template_kwargs can only say how much to think")
    body.update(thinking)
    unknown = sorted(str(k)[:40] for k in body if k not in CHAT_FIELDS)
    if unknown:
        raise Refused(400, "This server does not take: %s" % ", ".join(unknown[:5]))
    messages = body.get("messages")
    if not isinstance(messages, list):
        raise Refused(400, "A chat needs messages")
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        for part in content if isinstance(content, list) else ():
            _check_part(part)
    body["model"] = MODEL
    # The app decides what a long chat leaves out, not the server.
    body["context_management"] = []
    return json.dumps(body).encode()


def _check_part(part):
    """Text, or an image that is in the request itself: the server would also
    open a file or a web address."""
    kind = part.get("type") if isinstance(part, dict) else None
    if kind == "text":
        return
    if kind == "image_url":
        image = part.get("image_url")
        url = image.get("url") if isinstance(image, dict) else None
        if isinstance(url, str) and url.startswith("data:image/") and ";base64," in url[:100]:
            return
        raise Refused(400, "An image has to be part of the request")
    raise Refused(400, "A message can hold text and images only")


class Exchange:
    """One HTTP request and the answer to it."""

    def __init__(self, scope, receive, respond):
        self.scope = scope
        self.receive = receive
        self.respond = respond
        self.headers = [(k.lower(), v) for k, v in scope["headers"]]
        origin = self.header(b"origin")
        self.origin = origin if origin in ORIGINS else None
        self.foreign = origin is not None and self.origin is None

    def every(self, name):
        return [v.decode("latin-1") for k, v in self.headers if k == name]

    def header(self, name):
        values = self.every(name)
        return values[0] if values else None

    def own_headers(self):
        if self.origin is None:
            return []
        return [
            (b"access-control-allow-origin", self.origin.encode()),
            (b"access-control-allow-methods", b"GET, POST"),
            (b"access-control-allow-headers", b"Authorization, Content-Type"),
            (b"access-control-max-age", b"600"),
            (b"vary", b"Origin"),
        ]

    async def reply(self, status, payload=None):
        body = b"" if payload is None else json.dumps(payload).encode()
        headers = [(b"content-length", str(len(body)).encode()), (b"connection", b"close")]
        if payload is not None:
            headers.append((b"content-type", b"application/json"))
        await self.respond({"type": "http.response.start", "status": status, "headers": headers + self.own_headers()})
        await self.respond({"type": "http.response.body", "body": body})

    async def body(self):
        """All of the request body, or None when the client went away."""
        if self.every(b"transfer-encoding") or self.header(b"content-length") is None:
            raise Refused(411, "Content-Length is required")
        if int(self.header(b"content-length")) > MAX_BODY:
            raise Refused(413, "Request is too large")
        data = bytearray()
        while True:
            message = await self.receive()
            if message["type"] != "http.request":
                return None
            data += message.get("body", b"")
            if len(data) > MAX_BODY:
                raise Refused(413, "Request is too large")
            if not message.get("more_body"):
                return bytes(data)

    async def hand_over(self, data):
        """Let the server answer, with `data` as the body it reads."""
        sent = False

        async def receive():
            nonlocal sent
            if sent:
                return await self.receive()
            sent = True
            return {"type": "http.request", "body": data, "more_body": False}

        async def respond(message):
            if message["type"] == "http.response.start":
                # The server allows every origin; only ours is let through.
                kept = [(k, v) for k, v in message.get("headers", []) if not k.lower().startswith(b"access-control-")]
                message = dict(message, headers=kept + self.own_headers())
            await self.respond(message)

        headers = [(k, v) for k, v in self.headers if k not in (b"content-length", b"origin")]
        headers.append((b"content-length", str(len(data)).encode()))
        await server.app(dict(self.scope, headers=headers), receive, respond)

    async def run(self):
        if self.every(b"host") != ["%s:%d" % (HOST, _listener.getsockname()[1])]:
            raise Refused(403, "Wrong host")
        if self.foreign:
            raise Refused(403, "Wrong origin")
        method, path = self.scope["method"], self.scope["path"]
        if method == "OPTIONS":
            return await self.reply(204)
        if method == "GET" and path == IDENTITY_PATH:
            proof = proof_of(self.header(b"x-froglips-nonce") or "")
            if proof is None:
                raise Refused(400, "Bad nonce")
            return await self.reply(200, {"proof": proof})
        if not holds_token(self.header(b"authorization")):
            raise Refused(401, "Missing or wrong token")
        if method != "POST":
            raise Refused(405, "Method not allowed")
        if path != CHAT_PATH:
            raise Refused(404, "This server only chats")
        data = await self.body()
        if data is not None:
            # A long chat with images takes a while to read; others go on.
            await self.hand_over(await asyncio.to_thread(pinned_body, data))


async def guarded(scope, receive, respond):
    if scope["type"] == "lifespan":
        return await server.app(scope, receive, respond)
    if scope["type"] != "http":
        return await respond({"type": "websocket.close", "code": 1008})
    exchange = Exchange(scope, receive, respond)
    try:
        await exchange.run()
    except Refused as e:
        await exchange.reply(e.status, {"error": str(e)})


# ── Report the port once the model is usable ────────────────────────────────

_listener = None


def _announce(running):
    if not _load_started.wait(60):
        unsupported("it did not load the model at the start")
    _load_done.wait()
    while not running.started:
        time.sleep(0.05)
    send(event="ready", port=_listener.getsockname()[1])


def serve(*_args, **_kwargs):
    """Stands in for `uvicorn.run`: the guard in front of the server, on a port
    of this Mac only that the kernel picks."""
    global _listener
    _listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    _listener.bind((HOST, 0))
    running = uvicorn.Server(
        uvicorn.Config(
            guarded,
            interface="asgi3",
            lifespan="on",
            ws="none",
            access_log=False,
            proxy_headers=False,
            server_header=False,
            log_level="warning",
        )
    )
    threading.Thread(target=_announce, args=(running,), daemon=True).start()
    running.run(sockets=[_listener])


uvicorn.run = serve
sys.argv[0] = "mlx_vlm.server"
try:
    cli.main()
except SystemExit as e:
    if e.code:
        fail("The installed mlx-vlm (%s) did not accept its start options" % getattr(server, "__version__", "unknown"))
except BaseException as e:  # noqa: B902
    fail(_reason(e))
if _listener is None:
    unsupported("it starts its server another way")
_exit_ok()
