"""A managed worker answers only requests carrying its key, which only the daemon
knows."""

from common import *
import hashlib
import http.server
import re
import stat
import threading

bin_dir = Path(tmp.name) / "bin"
bin_dir.mkdir()
log = Path(tmp.name) / "docker.log"
keyfile = Path(tmp.name) / "key"
# Stand-ins for the NVIDIA driver and Docker. "docker run" records its arguments
# and the worker key in its environment, and a started container is always running.
(bin_dir / "nvidia-smi").write_text("#!/bin/sh\necho '0, Test GPU, 24564, 24000, 0'\n")
(bin_dir / "docker").write_text(
    f"""#!/bin/bash
echo "$*" >> {log}
case "$1" in
  run) echo "$MC_WORKER_KEY" > {keyfile} ;;
  inspect) echo true ;;
esac
"""
)
for stub in bin_dir.iterdir():
    stub.chmod(0o755)
os.environ["PATH"] = f"{bin_dir}:{os.environ['PATH']}"

served = port()
late = {
    "id": "late",
    "managed": True,
    "state": "stopped",
    "profile": "qwen3",
    "runtime": "docker",
    "image": "lmsysorg/sglang@sha256:" + "a" * 64,
    "revision": "b" * 40,
    "gpus": [0],
    "port": served,
    "url": f"http://127.0.0.1:{served}",
    "capacity": 4,
    "active": 0,
    "startup_seconds": 20,
}
node = Node()
node.stop()
folder = node.root / "models" / "late"
(folder / "weights").mkdir(parents=True)
(folder / "weights" / "model.safetensors").write_bytes(b"weights")
digest = hashlib.sha256(b"weights").hexdigest()
files = {"model.safetensors": {"size": 7, "sha256": digest}}
manifest = {"repo": "Qwen/Qwen3-8B", "revision": "b" * 40, "files": files}
(folder / "manifest.json").write_text(json.dumps(manifest))
# Saved before workers had keys.
(folder / "deployment.json").write_text(json.dumps(late))
(node.root / "workers.json").write_text(json.dumps({"late": late}))
node.start()

lenient = threading.Event()
seen = []


class Worker(http.server.BaseHTTPRequestHandler):
    """Answers like SGLang started with --api-key: only /health needs no key."""

    def allowed(self):
        bearer = "Bearer " + keyfile.read_text().strip()
        keyed = self.headers.get("Authorization") == bearer
        seen.append((self.path, keyed))
        if keyed or lenient.is_set() or self.path.startswith("/health"):
            return True
        self.send_response(401)
        self.end_headers()
        return False

    def do_GET(self):
        if self.allowed():
            self.send_response(200)
            self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.allowed():
            return
        text = {"type": "output_text", "text": "Keyed reply", "annotations": []}
        message = {"id": "msg_1", "type": "message", "status": "completed"}
        message |= {"role": "assistant", "content": [text]}
        usage = {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3}
        reply = {"id": "resp_1", "object": "response", "model": body["model"]}
        reply |= {"status": "completed", "output": [message], "usage": usage}
        reply |= {"created_at": int(time.time()), "error": None}
        data = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", served), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()


def worker():
    return node.admin("status")["peers"][node.id]["workers"]["late"]


def manage(action):
    return node.admin("worker", {"action": action, "id": "late"})


def stored():
    return json.loads((node.root / "workers.json").read_text())["late"]


def until(state):
    def reached():
        current = worker()
        assert not current.get("error"), current
        return current["state"] == state

    wait(reached, timeout=30)


# Starting a worker deployed before keys existed gives it one.
assert "key" not in manage("start")
until("ready")
key = keyfile.read_text().strip()
assert re.fullmatch("[0-9a-f]{64}", key), key
assert stored()["key"] == key
assert stat.S_IMODE((node.root / "workers.json").stat().st_mode) == 0o600
# Requests reach it with the key.
reply = node.respond("hi", model="late")
assert reply["status"] == "completed" and "Keyed reply" in json.dumps(reply)
assert ("/v1/responses", True) in seen
# Before marking it ready, the helper checked that it refuses a request without
# the key.
assert ("/v1/models", False) in seen
# The key isn't in status, lifecycle replies, the saved deployment or the
# command line. Docker copies it from its own environment.
assert key not in json.dumps(node.admin("status"))
assert key not in (folder / "deployment.json").read_text()
assert key not in log.read_text()
run = next(line for line in log.read_text().splitlines() if line.startswith("run "))
assert " -e MC_WORKER_KEY " in run, run
assert "/mindcluster/serve.py api-key -m sglang.launch_server" in run, run

# The key stays the same across a restart of the worker or the daemon.
manage("stop")
until("stopped")
manage("start")
until("ready")
assert keyfile.read_text().strip() == key
node.stop()
node.start()
until("ready")
assert node.respond("again", model="late")["status"] == "completed"

# A server that answers without its key doesn't enter service, and its container
# is removed.
manage("stop")
until("stopped")
lenient.set()
log.write_text("")
manage("start")
wait(lambda: worker().get("error"), timeout=30)
failed = worker()
assert failed["state"] == "stopped", failed
assert "accepted a request without its key" in failed["error"], failed
assert any(line.startswith("rm -f ") for line in log.read_text().splitlines())
unavailable = {"input": "refused", "model": "late"}
assert "unavailable" in json.dumps(node.call("/v1/responses", unavailable, status=503))
server.shutdown()
node.stop()
print("Workers require their keys")
