"""Starts an inference server that answers only requests carrying its key.

usage: serve.py api-key|guard (-m MODULE | PATH) [ARGUMENTS...]

The key comes from the MC_WORKER_KEY environment variable, which other local
accounts can't read, unlike a command line. With api-key, the server is SGLang's
language-model server and gets the key as its own --api-key option. With guard,
the server has no such option, so the same check is added to every app uvicorn
serves in this process. Either way, paths under /health, /ready, /liveness and
/metrics stay open, so the daemon's probes need no key, and neither does the
liveness check SGLang Diffusion makes on itself before its warmup. The requests
SGLang-Omni warms itself up with get the key. See admit_itself().

The server runs in a child process. See keep() for why.
"""

import ctypes
import hmac
import os
import runpy
import signal
import sys
import time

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


def admit_itself(config, key):
    """Gives the key to a client the server makes for its own address.

    SGLang-Omni warms some models up, such as Qwen3-Omni and Qwen3-TTS, with requests
    to itself before it reports ready, and stops if one is refused. Clients made for
    any other address, or for none, don't get the key: some fetch URLs that a request
    names, which must not reach this server as if it had asked itself."""
    try:
        from httpx import AsyncClient
    except ImportError:
        return
    start = AsyncClient.__init__
    hosts = {"127.0.0.1", "::1", "localhost", config.host}

    def started(self, *args, **options):
        start(self, *args, **options)
        if self.base_url.port == config.port and self.base_url.host in hosts:
            self.headers["Authorization"] = "Bearer " + key

    AsyncClient.__init__ = started


def install(key):
    """Guards each app uvicorn loads from now on in this process."""
    import uvicorn.config

    load = uvicorn.config.Config.load

    def guarded(self):
        load(self)
        self.loaded_app = guard(self.loaded_app, key)
        admit_itself(self, key)

    uvicorn.config.Config.load = guarded


def children():
    """The process IDs and command lines of this process's children."""
    found = []
    for name in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{name}/stat", "rb") as stat:
                parent = int(stat.read().rsplit(b")", 1)[1].split()[1])
            if parent == os.getpid():
                with open(f"/proc/{name}/cmdline", "rb") as command:
                    found.append((int(name), command.read()))
        except OSError:
            pass
    return found


def end_children(patience=5):
    """Ends every process the server left behind, and waits until they are gone.

    Python's resource trackers exit by themselves once the others have, after
    removing the shared memory those left. They get a few seconds for that."""
    deadline = time.monotonic() + patience
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        for pid, command in children():
            if (
                b"multiprocessing.resource_tracker" not in command
                or time.monotonic() > deadline
            ):
                os.kill(pid, signal.SIGKILL)
        time.sleep(0.05)


def memory_kills():
    """How many processes Linux has ended because memory ran out: those of this
    server's systemd unit if it says, or else the whole machine's."""
    sources = ["/proc/vmstat"]
    try:
        with open("/proc/self/cgroup") as groups:
            for line in groups:
                if line.startswith("0::"):
                    unit = line[3:].strip()
                    sources.insert(0, f"/sys/fs/cgroup{unit}/memory.events")
    except OSError:
        pass
    for source in sources:
        try:
            with open(source) as counts:
                for line in counts:
                    name, _, count = line.partition(" ")
                    if name == "oom_kill":
                        return int(count)
        except (OSError, ValueError):
            continue
    return 0


def record(code, starved):
    """Notes in the server's log how it ended, if it didn't exit by itself.
    native.last_error() reads this line."""
    if code >= 0 and not starved:
        return
    how = signal.Signals(-code).name if code < 0 else f"code {code}"
    when = time.strftime("%Y-%m-%d %H:%M:%S")
    memory = ", out of memory" if starved else ""
    print(f"[{when}] MindCluster: server ended ({how}){memory}", file=sys.stderr)


def keep():
    """Runs the rest of this program in a child process, and returns only there.

    SGLang's schedulers are processes of their own, and one that is still starting
    doesn't notice that its server has ended. The process that adopts orphans, such
    as the user's systemd, then becomes its parent. A scheduler that fails sends its
    parent SIGQUIT, and systemd ends the whole desktop session when it gets that.
    So this process adopts them, ignores the signal, and ends them once the server
    has exited. They don't keep their GPU memory either."""
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    if prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
        problem = os.strerror(ctypes.get_errno())
        sys.exit(f"Can't look after the server's processes: {problem}")
    keeper, before = os.getpid(), memory_kills()
    passed_on = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, (*passed_on, signal.SIGQUIT))
    server = os.fork()
    if not server:
        # The server ends with this process, even if that is killed.
        prctl(1, int(signal.SIGKILL), 0, 0, 0)  # PR_SET_PDEATHSIG
        if os.getppid() != keeper:
            os._exit(1)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        return
    signal.signal(signal.SIGQUIT, signal.SIG_IGN)
    for number in passed_on:
        signal.signal(number, lambda number, frame: os.kill(server, number))
    signal.pthread_sigmask(signal.SIG_SETMASK, mask)
    while True:
        # The server's number stays its own until it is reaped, so a signal passed
        # on can't reach another process.
        ended = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT).si_pid
        if ended == server:
            break
        os.waitpid(ended, 0)
    for number in passed_on:
        signal.signal(number, signal.SIG_IGN)
    code = os.waitstatus_to_exitcode(os.waitpid(server, 0)[1])
    end_children()
    record(code, memory_kills() > before)
    sys.exit(code if code >= 0 else 128 - code)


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
    # In a container this is the first process, and the others end with it.
    if os.getpid() != 1:
        keep()
    main(sys.argv[1:])
