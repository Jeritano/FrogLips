"""The part every guard of a Froglips model server starts with.

The app feeds this file, followed by the guard of one server (`mlx_guard.py`
for mlx-lm, `mlx_vlm_guard.py` for mlx-vlm), to the Python that owns the server
over stdin, together with a one-launch secret. Together they start the stock
server and add the rules the app relies on:

  * every request needs the secret, the exact loopback Host, and (from a
    browser) the app's own Origin;
  * only the model and draft model the app started are ever loaded;
  * only Python that belongs to the installed packages runs, never code that
    ships inside a model;
  * the kernel picks the port, and the app learns it over a private pipe;
  * the server exits when the app does.

`_boot` is provided by the launcher: token, origins, model, draft_model,
blocked_dirs. Must stay importable on Python 3.9 and need nothing beyond the
standard library.
"""

import hashlib
import hmac
import json
import os
import select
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


# ── Only installed Python runs ──────────────────────────────────────────────


class NeedsOwnCode(ValueError):
    pass


def needs_own_code(name):
    return NeedsOwnCode(
        "%s needs to run its own Python code (%s). Froglips only loads models that MLX supports directly. "
        "Choose another version of this model." % (MODEL if not DRAFT else "%s (or its draft model %s)" % (MODEL, DRAFT), name)
    )


def _install_roots():
    roots = [sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix]
    roots += [p for p in sys.path if p]
    for name in ("mlx_lm", "mlx_vlm", "mlx", "transformers", "huggingface_hub", "json"):
        path = getattr(sys.modules.get(name), "__file__", None)
        if path:
            roots.append(os.path.dirname(os.path.dirname(path)))
    return {os.path.realpath(r) for r in roots}


def _inside(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


ROOTS = set()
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


def only_installed_python(utils):
    """From here on only installed Python runs. `utils` is the module of the
    imported server that reads a model's settings."""
    ROOTS.update(_install_roots())
    read = utils.load_config

    def load_config(*args, **kwargs):
        config = read(*args, **kwargs)
        if isinstance(config, dict) and config.get("model_file") is not None:
            raise needs_own_code(config["model_file"])
        return config

    utils.load_config = load_config
    try:
        import transformers.dynamic_module_utils as dynamic

        def refuse_dynamic(class_name, *args, **kwargs):
            raise needs_own_code(class_name)

        dynamic.get_class_in_module = refuse_dynamic
    except ImportError:
        pass
    sys.addaudithook(_audit)


def _explain(e):
    text = "%s: %s" % (type(e).__name__, e)
    if isinstance(e, NeedsOwnCode):
        return str(e)
    if "trust_remote_code" in text:
        return str(needs_own_code("its tokenizer"))
    return "%s could not be loaded (%s)" % (MODEL, text)


# ── What both servers check in a request ─────────────────────────────────────


def proof_of(nonce):
    """The answer to the app's challenge, or None for an unusable one. It shows
    that this listener holds the secret, without the app sending it first."""
    if not 32 <= len(nonce) <= 128:
        return None
    return hmac.new(TOKEN.encode(), nonce.encode("utf-8", "replace"), hashlib.sha256).hexdigest()


def holds_token(authorization):
    scheme, _, value = (authorization or "").partition(" ")
    value = value.strip() if scheme.lower() == "bearer" else ""
    return hmac.compare_digest(value.encode("utf-8", "replace"), TOKEN.encode())
