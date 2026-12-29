"""A request for a downloaded model loads it where there is room, or where the least
recently used models make room, and the models API says which ones that works for."""

import atexit
import contextlib
import hashlib
import json
import os
import random
import shutil
import signal
import socket
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import common
from common import Node, port, tmp, wait

project = Path(__file__).resolve().parents[1]
root = Path(tmp.name) / "loading"
helper = root / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(root / "bin").mkdir()
shutil.copytree(project / "profiles", helper.parents[1] / "profiles")
common.daemon = Path(shutil.copy2(common.daemon, root / "bin"))
# Machines whose models are small web servers that take up pretended memory.
helper.write_text(
    """
import json, os, signal, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

op, path = sys.argv[1:3]
file, base = Path(path), Path(path).parent


def read(name, otherwise):
    try:
        return json.loads((base / name).read_text())
    except OSError:
        return otherwise


def running():
    found = {}
    for record in base.glob("server-*.json"):
        server = json.loads(record.read_text())
        try:
            os.kill(server["pid"], 0)
            found[server["id"]] = server
        except ProcessLookupError:
            pass
    return found


def hardware():
    used = sum(server["mib"] for server in running().values())
    gpus = [{"index": 0, "name": "NVIDIA GB10", "uuid": "GPU-qa", "util": 0}]
    return {"unified": True, "arch": "aarch64", "native": {"cuda": "13.0"},
            "ram_mib": 120000, "available_mib": 110000 - used,
            "gpus": gpus if read("setup.json", {}).get("gpu") else []}


class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def answer(self, reply):
        data = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.answer({})

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/chat/completions":
            message = {"role": "assistant", "content": sys.argv[4]}
            return self.answer({"choices": [{"message": message}]})
        self.answer({"id": "resp_" + os.urandom(16).hex(), "status": "completed",
                     "output": [], "usage": {"output_tokens": 4}})


if op == "serve":
    # A test that is killed leaves no servers behind.
    threading.Timer(150, os._exit, [0]).start()
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[3])), Model).serve_forever()
if op == "monitor":
    for line in sys.stdin:
        up = running()
        members = {m["id"]: m["id"] in up for m in json.loads(line)["members"]}
        print(json.dumps({"hardware": hardware(), "members": members,
                          "library": read("setup.json", {}).get("library", {})}), flush=True)
    sys.exit()

spec = json.loads(file.read_text())
setup = read("setup.json", {})
if op in ("deploy", "start", "stop"):
    with (base / "actions").open("a") as log:
        log.write(json.dumps([op, spec["id"]]) + "\\n")
if op == "cards":
    assert spec["action"] == "resolve"
    spec = {**setup["library"]["cards"][spec["id"]]["card"], "repo": "qa/" + spec["id"],
            "revision": "a" * 40, "quantization": "auto", "parts": {}}
elif op in ("deploy", "start"):
    time.sleep(setup.get("seconds", 0.3))
    if spec["id"] in setup.get("broken", []):
        file.write_text(json.dumps({"error": "Worker exited in /home/secret/models"}))
        sys.exit(1)
    size = setup["library"]
    size = size["cards"].get(spec["id"]) or size["deployments"][spec["id"]]
    server = subprocess.Popen(
        [sys.executable, __file__, "serve", path, str(spec["port"]), spec["id"]],
        start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL)
    (base / f"server-{spec['id']}.json").write_text(json.dumps(
        {"id": spec["id"], "pid": server.pid, "mib": size["weights_mib"]}))
    spec.update(state="ready", schema=True)
elif op == "stop":
    if server := running().get(spec["id"]):
        os.kill(server["pid"], signal.SIGKILL)
    (base / f"server-{spec['id']}.json").unlink(missing_ok=True)
    spec.update(state="stopped")
file.write_text(json.dumps(spec))
"""
)


@atexit.register
def end_servers():
    for record in Path(tmp.name).glob("*/server-*.json"):
        with contextlib.suppress(ProcessLookupError):
            os.kill(json.loads(record.read_text())["pid"], signal.SIGKILL)


def size(mib):
    return {"weights_mib": mib, "required_mib": mib + 10000}


def saved(name, mib, downloaded=True):
    details = {"id": name, "family": "llm", "adapters": [], "media_kind": "auto"}
    entry = {"card": details, "downloaded": downloaded}
    return {**entry, **size(mib), "sglang_version": "1.0.0"} if downloaded else entry


def steady_port():
    """A free port the system doesn't hand out itself, so that no other program takes it
    while its daemon is off."""
    while True:
        chosen = random.randrange(20000, 29000)
        with contextlib.suppress(OSError), socket.socket() as s:
            s.bind(("127.0.0.1", chosen))
            return chosen


def configure(node, **changes):
    file = node.root / "setup.json"
    setup = json.loads(file.read_text()) if file.exists() else {"gpu": True}
    draft = file.with_suffix(".draft")
    draft.write_text(json.dumps({**setup, **changes}))
    draft.replace(file)


def worker(node, name, via=None):
    peers = (via or node).admin("status")["peers"]
    return peers[node.id]["workers"].get(name, {})


def state(node, name):
    return worker(node, name).get("state")


def actions(node):
    log = node.root / "actions"
    lines = log.read_text().splitlines() if log.exists() else []
    return [tuple(json.loads(line)) for line in lines]


def stop(node, name):
    """Stops a model by hand, or keeps one off that is unloaded already."""
    node.admin("worker", {"action": "stop", "id": name})
    # Requests go by what the machine that takes them has heard.
    wait(lambda: worker(node, name, door).get("state") == "stopped")
    wait(lambda: worker(node, name, door)["stopped_by_hand"] is True)


def unload(node, name):
    """Unloads a model as for another one. It has to have been idle long enough."""
    epoch = worker(node, name)["lease_epoch"]
    node.admin("worker", {"action": "evict", "id": name, "lease_epoch": epoch})
    wait(lambda: worker(node, name, door).get("state") == "stopped")


def refused(name):
    """Whether a request for a model someone stopped is turned down, changing nothing."""
    before = actions(a), actions(b)
    status, code, reply, headers = ask(name)
    assert (status, code) == (503, "unavailable"), reply
    assert "stopped by hand" in reply["error"]["message"], reply
    assert "Retry-After" not in headers and (actions(a), actions(b)) == before
    row = models("?lifecycle[]=retired")[name]
    return row["availability"] == "stopped" and name not in models()


def deploy(node, name, leave=False, **options):
    spec = {"action": "deploy", "id": name, "profile": "qwen3-small", "gpus": [0]}
    # What a model was measured to need is kept by its revision.
    spec |= {"revision": hashlib.sha1(name.encode()).hexdigest()}
    spec |= {"port": port(), "capacity": 8, **options}
    node.admin("worker", spec)
    wait(lambda: state(node, name) == "ready")
    if not leave:
        stop(node, name)


def ask(name, path="/v1/chat/completions", version=None):
    """One request, without retrying: its status, error code, reply and headers."""
    body = {"model": name, "messages": [{"role": "user", "content": "Hello"}]}
    if path == "/v1/responses":
        body = {"model": name, "input": "Hello"}
    request = urllib.request.Request(
        door.url + path,
        json.dumps(body).encode(),
        {
            "Authorization": "Bearer " + door.key,
            "Content-Type": "application/json",
            "X-MindCluster-User": "u",
        },
    )
    try:
        reply = urllib.request.urlopen(request, timeout=20)
    except urllib.error.HTTPError as error:
        reply = error
    with reply:
        data = json.load(reply)
        return reply.status, data.get("error", {}).get("code"), data, reply.headers


def loads(name, **options):
    """Asks until the model answers, as a client that honors Retry-After would."""
    end = time.monotonic() + 15
    while time.monotonic() < end:
        status, code, data, headers = ask(name, **options)
        if status == 200:
            return data
        # Another model that just ended can still be giving its memory back.
        assert status == 503 and code in ("model_loading", "no_capacity"), data
        assert int(headers["Retry-After"]) == 5, data
        time.sleep(0.2)
    raise AssertionError(name + " didn't load")


def models(query="", **headers):
    request = urllib.request.Request(
        door.url + "/v1/models" + query,
        headers={"Authorization": "Bearer " + door.key, **headers},
    )
    with urllib.request.urlopen(request, timeout=10) as reply:
        return {row["id"]: row for row in json.load(reply)["data"]}


def lifecycle(name):
    return door.call("/v1/models/" + name)["lifecycle"]


idle = 2000
options = {"fake": False, "extract": False, "evict_idle_ms": idle}
kept = {"port": steady_port(), "peer_port": steady_port()}
a = Node(**options, **kept)
b, door = [Node(**options) for _ in range(2)]
configure(door, gpu=False, library={"cards": {}, "deployments": {}})
configure(
    a,
    library={
        "cards": {"sizeable": saved("sizeable", 130000)},
        "deployments": {
            name: size(mib)
            for name, mib in {"alpha": 60000, "delta": 70000, "shared": 40000}.items()
        }
        | {"broken": size(50000), "pinned": size(80000)},
    },
)
configure(
    b,
    library={
        "cards": {"beta": saved("beta", 60000), "gamma": saved("gamma", 1, False)},
        "deployments": {"shared": size(40000)},
    },
)
for node in (a, b):
    node.admin("pair", door.admin("invite"))
for name in ("alpha", "delta", "shared", "broken"):
    deploy(a, name)
deploy(b, "shared")
# These were stopped by hand, so requests leave them alone, and a restart changes nothing.
wait(lambda: refused("alpha") and refused("shared"))
for node in (a, b):
    node.stop()
    file = node.root / "workers.json"
    records = json.loads(file.read_text())
    assert all(record["stopped_by_hand"] for record in records.values())
    # A machine that ran an earlier version has no word on who stopped its models.
    for name in records.keys() - {"alpha"}:
        del records[name]["stopped_by_hand"], records[name]["stopped_at"]
    file.write_text(json.dumps(records))
    node.start()
wait(lambda: refused("alpha"))
# Starting one brings it back for good.
a.admin("worker", {"action": "start", "id": "alpha"})
wait(lambda: lifecycle("alpha") == "active")
assert "stopped_by_hand" not in worker(a, "alpha")
time.sleep(idle / 1000 + 0.5)
unload(a, "alpha")
wait(lambda: lifecycle("shared") == lifecycle("beta") == "deprecated")
wait(lambda: a.id in door.admin("status")["peers"] and lifecycle("broken"))

# --- What the models API reports. Retired models are listed only when asked for.
known = {"alpha", "beta", "broken", "delta", "shared"}
wait(lambda: set(models()) == known)
assert {m["lifecycle"] for m in models().values()} == {"deprecated"}
assert {m["availability"] for m in models().values()} == {"sleeping"}
assert "/v1/chat/completions" in models()["beta"]["endpoints"]
assert models("?lifecycle[]=active") == {}
retired = models("?lifecycle%5B%5D=retired")
# One isn't downloaded, and the other could never fit in this machine's memory.
assert {i: m["availability"] for i, m in retired.items()} == {
    "gamma": "not_downloaded",
    "sizeable": "unavailable",
}, retired
everything = "?lifecycle[]=retired&lifecycle[]=deprecated&lifecycle[]=active"
assert set(models(everything)) == known | {"gamma", "sizeable"}
assert set(models("?lifecycle=deprecated,retired")) == known | {"gamma", "sizeable"}
error = door.call("/v1/models?lifecycle[]=sleeping", status=400)["error"]
assert error["param"] == "lifecycle", error
version = {"anthropic-version": "2023-06-01"}
row = models(**version)["alpha"]
assert row["type"] == "model" and row["lifecycle"] == "deprecated", row
assert row["deprecated_at"] is None and row["retires_at"] is None, row
assert set(models("?lifecycle[]=retired", **version)) == {"gamma", "sizeable"}
assert lifecycle("gamma") == "retired"
for name in ("gamma", "sizeable", "unheard-of"):
    status, code, reply, _ = ask(name)
    assert (status, code) == (404, "model_not_found"), reply
# The app offers what a request can load.
assert worker(a, "alpha", door)["wakeable"] is True

# --- A request loads a model, once, however many ask for it.
before = len(actions(a))
with ThreadPoolExecutor(6) as pool:
    for reply in pool.map(lambda _: loads("alpha"), range(6)):
        assert reply["choices"][0]["message"]["content"] == "alpha"
assert actions(a)[before:] == [("start", "alpha")]
assert models("?lifecycle[]=active").keys() == {"alpha"}
assert models()["alpha"]["availability"] == "ready"

# --- A model that was only downloaded is deployed where it is.
assert loads("beta", path="/v1/responses")["status"] == "completed"
made = worker(b, "beta")
assert made["state"] == "ready" and made["gpus"] == [0], made
assert made["sglang_version"] == "1.0.0" and made["tuning"] == {"preset": "latency"}
assert ("deploy", "beta") in actions(b)

# --- Another model takes its place once it has gone unused for long enough.
loads("alpha")
status, code, reply, headers = ask("delta")
assert (status, code) == (503, "no_capacity"), reply
assert int(headers["Retry-After"]) == 30 and "in use" in reply["error"]["message"]
assert state(a, "alpha") == "ready"
time.sleep(idle / 1000 + 0.5)
before = len(actions(a))
assert loads("delta")["choices"][0]["message"]["content"] == "delta"
assert actions(a)[before:] == [("stop", "alpha"), ("start", "delta")]
wait(lambda: lifecycle("alpha") == "deprecated" and lifecycle("delta") == "active")

# --- With a copy on both machines, the one used least recently makes room.
time.sleep(idle / 1000 + 0.5)
loads("delta")
time.sleep(idle / 1000 + 0.5)
before = actions(a)
loads("shared")
assert state(b, "shared") == "ready" and state(b, "beta") == "stopped"
assert actions(a) == before and state(a, "delta") == "ready"

# --- A model that doesn't start is retired, and later requests unload nothing for it.
configure(a, broken=["broken"])
time.sleep(idle / 1000 + 0.5)
wait(lambda: ask("broken")[1] == "unavailable")
wait(lambda: lifecycle("broken") == "retired" and "broken" not in models())
assert models("?lifecycle[]=retired")["broken"]["availability"] == "failed"
loads("alpha")
time.sleep(idle / 1000 + 0.5)
before = actions(a)
status, code, reply, _ = ask("broken")
assert (status, code) == (503, "unavailable") and "secret" not in str(reply), reply
assert actions(a) == before and state(a, "alpha") == "ready"

# --- A pinned model stays.
unload(a, "alpha")
deploy(a, "pinned", leave=True, pinned=True)
time.sleep(idle / 1000 + 0.5)
wait(lambda: worker(a, "pinned", door).get("state") == "ready")
status, code, reply, headers = ask("delta")
assert (status, code) == (503, "no_capacity") and "pinned" in str(reply), reply
assert "Retry-After" not in headers and state(a, "pinned") == "ready"

# --- One that ended with its machine isn't broken.
stop(a, "pinned")
loads("delta")
a.stop()
record = json.loads((a.root / "server-delta.json").read_text())

os.kill(record["pid"], signal.SIGKILL)
wait(lambda: lifecycle("delta") == "retired")
assert models("?lifecycle[]=retired")["delta"]["availability"] == "offline"
a.start()
wait(lambda: state(a, "delta") == "failed" and lifecycle("delta") == "deprecated")
loads("delta")
assert refused("pinned")

# --- A model that made room for another can be kept off without starting it first.
assert state(b, "beta") == "stopped" and lifecycle("beta") == "deprecated"
stop(b, "beta")
wait(lambda: refused("beta"))

# --- Stopping the copy that runs also holds one that was off already elsewhere.
assert state(b, "shared") == "ready" and state(a, "shared") == "stopped"
stop(b, "shared")
wait(lambda: refused("shared"))
copy = worker(a, "shared", door)
assert copy["stopped_on"] == b.id and not {"wakeable", "stopped_by_hand"} & copy.keys()

# --- Dismissing a failure, which is a stop too, doesn't let requests try again.
b.admin("worker", {"action": "start", "id": "beta"})
wait(lambda: lifecycle("beta") == "active")
os.kill(json.loads((b.root / "server-beta.json").read_text())["pid"], signal.SIGKILL)
wait(lambda: worker(b, "beta", door)["state"] == "failed")
assert models("?lifecycle[]=retired")["beta"]["availability"] == "failed"
stop(b, "beta")
wait(lambda: refused("beta"))

# --- A scheduled agent run waits for its model, which is loaded for it.
time.sleep(idle / 1000 + 0.5)
fields = {"action": "save", "name": "Nightly", "model": "alpha", "memory": "off"}
agent = door.admin("agents", fields)
routine = {"action": "routine-save", "agent": agent["id"], "name": "Report"}
routine |= {"prompt": "Write it", "start_at": int(time.time() * 1000)}
door.admin("agents", routine)
wait(
    lambda: any(
        run["status"] == "completed"
        for run in door.admin("agents", {"action": "details", "agent": agent["id"]})[
            "runs"
        ]
    ),
    timeout=20,
)
assert state(a, "alpha") == "ready" and state(a, "delta") == "stopped"

# --- A machine can keep this to itself. Its stopped models can't be used then.
a.stop()
a.cfg["load_on_request"] = False
a.start()
wait(lambda: lifecycle("alpha") == "active" and lifecycle("delta") == "retired")
assert ask("delta")[:2] == (503, "unavailable")
assert "wakeable" not in worker(a, "delta", door)

print("Requests load downloaded models, and the least recently used ones make room")
