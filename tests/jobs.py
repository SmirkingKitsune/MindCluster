"""A deployment in progress doesn't hold up inference or other workers' lifecycle."""

from common import *
import hashlib
import http.server
import shutil
import threading

python = shutil.which("python3")
bin_dir = Path(tmp.name) / "bin"
bin_dir.mkdir()
log = Path(tmp.name) / "docker.log"
pulling = Path(tmp.name) / "pulling"
validating = Path(tmp.name) / "validating"
starting = Path(tmp.name) / "starting"
free = Path(tmp.name) / "free"
free.write_text("24000")
keyfile = Path(tmp.name) / "key"
# Stand-ins for the NVIDIA driver and Docker. GPU 0 reports the free memory in the
# file "free". "docker pull" hangs like a slow download until the daemon stops the
# job. "docker run" records the worker key it was given, and a started container
# is always running. Checking a model card takes 3 seconds.
(bin_dir / "nvidia-smi").write_text(
    f"""#!/bin/sh
echo "0, Test GPU, 24564, $(cat {free}), 0"
echo "1, Test GPU, 24564, 24000, 0"
"""
)
(bin_dir / "docker").write_text(
    f"""#!/bin/bash
echo "$*" >> {log}
case "$1" in
  pull) sleep 300 & echo $! > {pulling}; wait ;;
  run) echo "$MC_WORKER_KEY" > {keyfile} ;;
  inspect) echo true ;;
esac
"""
)
(bin_dir / "python3").write_text(
    f"""#!/bin/sh
if [ "$2" = validate-card ]; then touch {validating}; sleep 3; fi
if [ "$2" = start ]; then cp "$3" {starting}.new; mv {starting}.new {starting}; fi
exec {python} "$@"
"""
)
for stub in bin_dir.iterdir():
    stub.chmod(0o755)
os.environ["PATH"] = f"{bin_dir}:{os.environ['PATH']}"


def managed(alias, state, gpu, **extra):
    serves = port()
    return {
        "id": alias,
        "managed": True,
        "state": state,
        "profile": "qwen3",
        "runtime": "docker",
        "image": "lmsysorg/sglang@sha256:" + "a" * 64,
        "revision": "b" * 40,
        "gpus": [gpu],
        "port": serves,
        "url": f"http://127.0.0.1:{serves}",
        "capacity": 16,
        "active": 0,
    } | extra


def node_with(*workers):
    node = Node()
    node.stop()
    rows = {w["id"]: w for w in workers}
    (node.root / "workers.json").write_text(json.dumps(rows))
    node.start()
    return node


def peer():
    return node.admin("status")["peers"][node.id]


def worker(alias):
    return peer()["workers"][alias]


def manage(action, alias, status=200, **extra):
    return node.admin("worker", {"action": action, "id": alias, **extra}, status=status)


node = node_with(managed("other", "ready", 1))


# Requests are served while a model card is checked for deployment.
card = {"id": "broken", "name": "Broken", "family": "unknown", "repo": "org/broken"}
refused = {}
checking = threading.Thread(
    target=lambda: refused.update(
        manage("deploy", "broken", 400, profile="card", card=card, port=port())
    )
)
checking.start()
wait(validating.exists)
began = time.monotonic()
assert node.respond("hi")["status"] == "completed"
node.admin("status")
served = time.monotonic() - began
checking.join()
assert served < 1.5, served
assert "Unknown model family" in json.dumps(refused), refused

# While a deployment downloads, other workers can still be taken out of service,
# and a group can release its hold on this host.
spec = dict(profile="qwen3", runtime="docker", gpus=[0], port=port())
manage("deploy", "slow", **spec)
wait(lambda: pulling.exists() and pulling.read_text().strip())
assert node.admin("status")["peers"][node.id]["busy"]
assert manage("drain", "other")["state"] == "draining"
assert manage("stop", "other")["state"] == "updating"
wait(lambda: worker("other")["state"] == "stopped")
assert any(
    line.startswith("rm -f ") and line.endswith("-other")
    for line in log.read_text().splitlines()
), log.read_text()
assert manage("abort", "other") == {"released": True}

# The deploying worker waits for its job, and nothing else launches beside it.
for action in ("stop", "drain"):
    assert "Runtime job in progress" in json.dumps(manage(action, "slow", 409))
manage("start", "other", 409)
manage("deploy", "third", 409, **spec | {"gpus": [1], "port": port()})
assert worker("slow")["state"] == "provisioning"
assert "third" not in node.admin("status")["peers"][node.id]["workers"]

# The daemon stops the download when it exits.
sleeper = pulling.read_text().strip()
node.stop()
wait(lambda: not Path(f"/proc/{sleeper}").exists(), timeout=8)

# A split model's parts can be stopped while they download, on every machine. The real
# helper stops the download it is running.
pulling.unlink()
lead, second = Node(), Node()
second.admin("pair", lead.admin("invite"))
seen = lambda: lead.admin("status")["peers"]
wait(lambda: all(seen()[n.id]["hardware"].get("gpus") for n in (lead, second)))
shared = dict(
    profile="qwen3",
    runtime="docker",
    image="lmsysorg/sglang@sha256:" + "a" * 64,
    revision="b" * 40,
    gpus=[0],
    port=port(),
    id="split",
    members=[lead.id, second.id],
)
lead.admin("group", dict(shared, action="deploy"))
parts = lambda: [
    n.admin("status")["peers"][n.id]["workers"]["split"] for n in (lead, second)
]
wait(lambda: pulling.exists() and pulling.read_text().strip())
sleeper = pulling.read_text().strip()
assert {p["state"] for p in parts()} == {"provisioning"}
lead.admin("group", dict(shared, action="stop"))
wait(lambda: {p["state"] for p in parts()} == {"stopped"})
assert not any("error" in p for p in parts()), parts()
wait(lambda: not Path(f"/proc/{sleeper}").exists(), timeout=8)
lead.stop()
second.stop()

# A launch learns the memory it uses from the drop in free memory on its GPUs.
# Stopping a worker that shares them during the launch frees memory there, so that
# launch's reading is discarded. A stop on other GPUs leaves it alone.
late = managed("late", "stopped", 0, startup_seconds=60)
folder = Path(tmp.name) / "late"
(folder / "weights").mkdir(parents=True)
(folder / "weights" / "model.safetensors").write_bytes(b"weights")
digest = hashlib.sha256(b"weights").hexdigest()
files = {"model.safetensors": {"size": 7, "sha256": digest}}
manifest = {"repo": "Qwen/Qwen3-8B", "revision": "b" * 40, "files": files}
(folder / "manifest.json").write_text(json.dumps(manifest))
(folder / "deployment.json").write_text(json.dumps(late))
node = node_with(late, managed("near", "failed", 0), managed("far", "failed", 1))
shutil.copytree(folder, node.root / "models" / "late")


class Health(http.server.BaseHTTPRequestHandler):
    """Answers like SGLang started with --api-key: only /health needs no key."""

    def do_GET(self):
        bearer = "Bearer " + keyfile.read_text().strip()
        open_path = self.path.startswith("/health")
        allowed = open_path or self.headers.get("Authorization") == bearer
        self.send_response(200 if allowed else 401)
        self.end_headers()

    def log_message(self, *args):
        pass


def read_hardware():
    """Waits until the daemon has read the hardware twice, so at least one reading
    started after this call."""
    for _ in range(2):
        after = time.time() * 1000
        wait(lambda: peer()["hardware_sample_at"] > after, timeout=8)


def launch(beside, memory):
    """Starts "late", stops `beside` during its launch, and returns what it learned."""
    free.write_text("24000")
    read_hardware()
    manage("start", "late")
    manage("stop", beside)
    wait(lambda: worker(beside)["state"] == "stopped")
    free.write_text(str(24000 - memory))
    server = http.server.HTTPServer(("127.0.0.1", late["port"]), Health)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        wait(lambda: worker("late")["state"] == "ready", timeout=20)
        read_hardware()
        learned = worker("late")["performance"]
        manage("stop", "late")
        wait(lambda: worker("late")["state"] == "stopped")
    finally:
        server.shutdown()
        server.server_close()
    return learned


def first_launch():
    """Whether the daemon asked the helper to estimate the memory "late" needs."""
    return json.loads(starting.read_text()).get("first_launch", False)


assert launch("near", 10000) == {}
assert first_launch()
assert launch("far", 10000)["peak_mib"] == 10000
assert first_launch()
# Once measured, the daemon checks what the model really used.
starting.unlink()
free.write_text("24000")
read_hardware()
manage("start", "late")
wait(starting.exists)
assert not first_launch() and "first_launch" not in worker("late")
node.stop()
print("Deployments don't hold up inference or other workers")
