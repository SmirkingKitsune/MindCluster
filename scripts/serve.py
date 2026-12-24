"""Starts an inference server that answers only requests carrying its key.

usage: serve.py api-key|guard (-m MODULE | PATH) [ARGUMENTS...]

The key comes from the MC_WORKER_KEY environment variable, which other local
accounts can't read, unlike a command line. With api-key, the server is SGLang's
language-model server and gets the key as its own --api-key option. With guard,
the server has no such option, so the same check is added to every app uvicorn
serves in this process. Either way, paths under /health, /ready, /liveness and
/metrics stay open, so the daemon's probes need no key, and neither does the
liveness check SGLang Diffusion makes on itself before its warmup.
"""

import hmac
import os
import runpy
import sys

OPEN = ("/health", "/ready", "/liveness", "/metrics")


def guard(app, key):
    """The ASGI app, refusing HTTP and WebSocket requests without the key."""
    expected = ("Bearer " + key).encode()

    async def checked(scope, receive, send):
        if (
            scope["type"] in ("http", "websocket")
            and scope.get("method") != "OPTIONS"
            and not scope["path"].startswith(OPEN)
        ):
            supplied = dict(scope.get("headers") or []).get(b"authorization", b"")
            if not hmac.compare_digest(supplied, expected):
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                    return
                body = b'{"error":"Unauthorized"}'
                headers = [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                ]
                start = {"type": "http.response.start", "status": 401}
                await send({**start, "headers": headers})
                await send({"type": "http.response.body", "body": body})
                return
        await app(scope, receive, send)

    return checked


def install(key):
    """Guards each app uvicorn loads from now on in this process."""
    import uvicorn.config

    load = uvicorn.config.Config.load

    def guarded(self):
        load(self)
        self.loaded_app = guard(self.loaded_app, key)

    uvicorn.config.Config.load = guarded


def main(argv):
    if len(argv) < 2 or argv[0] not in ("api-key", "guard"):
        sys.exit(__doc__)
    mode, rest = argv[0], argv[1:]
    module = rest[0] == "-m"
    if module:
        rest = rest[1:]
    if not rest:
        sys.exit(__doc__)
    target, arguments = rest[0], rest[1:]
    # Unset, so the server's own child processes don't inherit it.
    key = os.environ.pop("MC_WORKER_KEY", "")
    if not key:
        sys.exit("MC_WORKER_KEY is not set")
    if mode == "api-key":
        arguments += ["--api-key", key]
    else:
        install(key)
    sys.argv = [target, *arguments]
    if module:
        runpy.run_module(target, run_name="__main__", alter_sys=True)
    else:
        runpy.run_path(target, run_name="__main__")


if __name__ == "__main__":
    main(sys.argv[1:])
