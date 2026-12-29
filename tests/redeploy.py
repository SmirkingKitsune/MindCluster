"""A deployment that fails goes back to the one it replaced only if that one can run.
Otherwise the record keeps the settings just tried, with the reason they failed."""

from common import *
import shutil

python = shutil.which("python3")
bin_dir = Path(tmp.name) / "bin"
bin_dir.mkdir()
runs = Path(tmp.name) / "runs"
broken = Path(tmp.name) / "broken"
server = Path(tmp.name) / "server.py"
# Stand-ins for the NVIDIA driver and Docker. A container is a small web server, and one
# whose image is in the file "broken" exits at once. An image called "missing" can't be
# pulled.
(bin_dir / "nvidia-smi").write_text('#!/bin/sh\necho "0, Test GPU, 24564, 24000, 0"\n')
(bin_dir / "docker").write_text(f"""#!{python}
import hashlib, os, signal, subprocess, sys
from pathlib import Path

home = Path({tmp.name!r})
op, *args = sys.argv[1:]


def digest(image):
    found = hashlib.sha256(image.encode()).hexdigest()
    return image if "@" in image else "lmsysorg/sglang@sha256:" + found


if op == "pull" and args[0].endswith(":missing"):
    sys.exit(1)
if op == "image":
    print(digest(args[-1]))
if op == "run":
    name, image = args[args.index("--name") + 1], args[args.index("--entrypoint") + 2]
    with (home / "runs").open("a") as log:
        log.write(image + "\\n")
    if image not in [digest(line) for line in (home / "broken").read_text().split()]:
        port = args[args.index("-p") + 1].split(":")[1]
        up = subprocess.Popen([sys.executable, home / "server.py", port],
                              start_new_session=True, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (home / (name + ".pid")).write_text(str(up.pid))
if op == "inspect":
    print("true" if (home / (args[-1] + ".pid")).exists() else "false")
if op == "rm":
    pid = home / (args[-1] + ".pid")
    if pid.exists():
        os.kill(int(pid.read_text()), signal.SIGKILL)
        pid.unlink()
""")
server.write_text("""
import os, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        key = "Bearer " + os.environ["MC_WORKER_KEY"]
        known = self.headers.get("Authorization") == key
        self.send_response(200 if known or self.path.startswith("/health") else 401)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *_):
        pass


# A test that is killed leaves no servers behind.
threading.Timer(120, os._exit, [0]).start()
HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
""")
for stub in bin_dir.iterdir():
    stub.chmod(0o755)
os.environ["PATH"] = f"{bin_dir}:{os.environ['PATH']}"
# Nothing may reach Hugging Face from here.
os.environ["https_proxy"] = os.environ["HTTPS_PROXY"] = "http://127.0.0.1:9"
broken.write_text("")
runs.write_text("")
node = Node()
serves = port()


def image(tag):
    return "lmsysorg/sglang:" + tag


def worker(alias="qa"):
    return node.admin("status")["peers"][node.id]["workers"][alias]


def manage(action, state, alias="qa", **extra):
    """Runs one action to its end, and returns the record and how many launches it took."""
    before = len(runs.read_text().split())
    node.admin("worker", {"action": action, "id": alias, **extra})
    wait(lambda: not node.admin("status")["peers"][node.id]["busy"], timeout=20)
    found = worker(alias)
    assert found["state"] == state and "restore" not in found, found
    return found, len(runs.read_text().split()) - before


def deploy(tag, state, capacity, **extra):
    files = node.root / "imports" / "qa"
    (files / "weights").mkdir(parents=True, exist_ok=True)
    manifest = {"repo": "Qwen/Qwen3-8B", "revision": "a" * 40, "files": {}}
    (files / "manifest.json").write_text(json.dumps(manifest))
    return manage(
        "deploy",
        state,
        **dict(profile="qwen3", runtime="docker", image=image(tag), gpus=[0]),
        **{"port": serves, "capacity": capacity, "import": True, **extra},
    )


def edit(**changes):
    """Restarts the daemon with a record that says something else happened to it."""
    node.stop()
    path = node.root / "workers.json"
    rows = json.loads(path.read_text())
    rows["qa"] = {k: v for k, v in (rows["qa"] | changes).items() if v is not None}
    path.write_text(json.dumps(rows))
    node.start()


def installed():
    return json.loads((node.root / "models/qa/deployment.json").read_text())


# Nothing has run yet, so there is nothing to go back to. Each try leaves its own settings
# and its own reason.
broken.write_text(image("one"))
found, _ = deploy("one", "failed", 16)
assert found["image"] == image("one") and "exited during startup" in found["error"]
found, _ = deploy("two", "failed", 4, startup_seconds=0)
assert (found["image"], found["capacity"]) == (image("two"), 4), found
assert found["error"] == "SGLang readiness timeout", found
found, _ = deploy("missing", "failed", 2)
assert (found["image"], found["capacity"]) == (image("missing"), 2), found
# Dismissing the failure doesn't make it one that ran.
manage("stop", "stopped")
found, _ = deploy("one", "failed", 8)
assert (found["image"], found["capacity"]) == (image("one"), 8), found
# The record is what a restarted daemon shows too.
node.stop()
node.start()
assert (worker()["image"], worker()["capacity"]) == (image("one"), 8)

# One that runs comes back, whether the next one fails before or after taking its place.
good, _ = deploy("good", "ready", 16)
assert good["image"].startswith("lmsysorg/sglang@sha256:") and "error" not in good
found, launches = deploy("missing", "ready", 4)
assert (found["image"], found["capacity"], launches) == (good["image"], 16, 0), found
assert found["error"], found
found, launches = deploy("one", "ready", 4)
assert (found["image"], found["capacity"], launches) == (good["image"], 16, 2), found
assert "exited during startup" in found["error"], found
assert found["error"].endswith("Previous deployment restored."), found
# So does one that was stopped.
manage("drain", "draining")
manage("stop", "stopped")
found, launches = deploy("one", "ready", 4)
assert (found["image"], launches) == (good["image"], 2), found

# If it doesn't start again either, it has failed, and the error gives both reasons.
manage("drain", "draining")
broken.write_text(image("good"))
found, launches = deploy("two", "failed", 4, startup_seconds=0)
assert (found["image"], found["capacity"], launches) == (good["image"], 16, 2), found
assert found["error"].startswith("SGLang readiness timeout. "), found
assert "exited during startup" in found["error"], found

# Now that it has failed, it isn't started again for the next one, which keeps its settings.
found, launches = deploy("three", "failed", 4, startup_seconds=0)
assert (found["image"], found["capacity"], launches) == (image("three"), 4, 1), found
assert found["error"] == "SGLang readiness timeout", found
found, launches = deploy("missing", "failed", 2)
assert (found["image"], found["capacity"], launches) == (image("missing"), 2, 0), found
# Its files are still there, so starting the model starts that one.
assert installed()["image"] == good["image"]
broken.write_text(image("one"))
found, _ = manage("start", "ready")
assert found["image"] == good["image"] and "error" not in found, found

# One that ended after it had been running may well start again, so that is still tried.
manage("stop", "stopped")
crashed = dict(
    state="failed", ran=True, error="CUDA out of memory", stopped_by_hand=None
)
edit(**crashed)
found, launches = deploy("one", "ready", 4)
assert (found["image"], launches) == (good["image"], 2), found
manage("stop", "stopped")
edit(**crashed)
broken.write_text(image("good"))
found, launches = deploy("two", "failed", 4, startup_seconds=0)
assert (found["image"], found["capacity"], launches) == (image("two"), 4, 2), found
assert found["error"].startswith("SGLang readiness timeout. "), found

# One that ended with its machine isn't broken, so a failed download leaves it as it was.
edit(**(installed() | crashed | {"ran": None, "interrupted": True}))
found, launches = deploy("missing", "failed", 4)
assert (found["image"], launches) == (good["image"], 0), found

# A part of a split model can't run without the others.
edit(state="stopped", nodes=2, rank=0, members=[node.id, "b" * 24], error=None)
record = installed() | {"nodes": 2, "rank": 0, "rendezvous": "lead:28000"}
(node.root / "models/qa/deployment.json").write_text(json.dumps(record))
found, launches = deploy("two", "failed", 4, startup_seconds=0)
assert (found["image"], launches) == (image("two"), 1), found
assert "members" not in found and "nodes" not in found, found

# A model card keeps the SGLang version and tuning it was just tried with, which the
# Deploy form starts from.
card = {
    "id": "qa",
    "name": "QA",
    "family": "llm",
    "repo": "org/qa",
    "revision": "c" * 40,
}
for version, context, most in (("1.0.0", 8192, 16), ("1.0.1", 4096, 4)):
    tuning = {"preset": "latency", "context_length": context, "concurrency": most}
    found, _ = manage(
        "deploy",
        "failed",
        "card",
        **dict(profile="card", card=card, tuning=tuning, port=port(), gpus=[0]),
        sglang_version=version,
    )
    assert found["error"] and found["sglang_version"] == version, found
    assert (found["tuning"], found["capacity"]) == (tuning, most), found
node.stop()
for record in Path(tmp.name).glob("*.pid"):
    os.kill(int(record.read_text()), 9)
print("A failed deployment goes back only to one that can run")
