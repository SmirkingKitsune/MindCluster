"""Observe a native worker through real daemon leases, heartbeats and restarts."""

import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import common
from common import Node, monitor_adapter, tmp, wait

root = Path(tmp.name) / "qa"
helper = root / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(root / "bin").mkdir()
shutil.copytree(
    Path(__file__).resolve().parents[1] / "profiles", helper.parents[1] / "profiles"
)
common.daemon = Path(shutil.copy2(common.daemon, root / "bin"))
helper.write_text(
    monitor_adapter
    + """
import json, sys
from pathlib import Path
file = Path(sys.argv[2])
data = json.loads(file.read_text())
memory = file.parent / "available"
if sys.argv[1]=="hardware":
    data={"unified":True,"arch":"aarch64","native":{"cuda":"13.0"},"rdma":True,
          "available_mib":int(memory.read_text()) if memory.exists() else 115000,
          "gpus":[{"index":0,"name":"NVIDIA GB10"}]}
if sys.argv[1]=="deploy":
    memory.write_text("103000")
    data.update(state="ready",schema=True)
if sys.argv[1]=="card-plan":
    # One place on each machine, all expected to be too small.
    place = lambda node: {"node":node,"gpus":[0],"errors":[],"short":"Estimated",
                          "fits":"no","required":0,"available":0}
    data={"card":data["card"],"settings":data["settings"],"selected":None,
          "candidates":[place(node) for node in sorted(data["peers"])],
          "recommendation":None}
if sys.argv[1]=="stop":
    memory.write_text("115000")
    data.update(state="stopped")
file.write_text(json.dumps(data))
"""
)
blocked = threading.Event()
release = threading.Event()


class Worker(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if "hold-request" in str(req["input"]):
            blocked.set()
            release.wait(8)
        if "reject-request" in str(req["input"]):
            self.send_error(503)
            return
        self.send_response(200)
        self.end_headers()
        result = {
            "id": "resp_qa",
            "output": [
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "secret-output"}],
                }
            ],
            "status": "completed",
            "usage": {"input_tokens": 0, "output_tokens": 0},
        }
        if req["stream"]:
            for payload in [
                {"type": "response.output_text.delta", "delta": "secret-output"},
                {"type": "response.completed", "response": result},
            ]:
                self.wfile.write(b"data: " + json.dumps(payload).encode() + b"\n\n")
        else:
            self.wfile.write(json.dumps(result).encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
a, b = Node(fake=False), Node(fake=False)
b.admin("pair", a.admin("invite"))
spec = {
    "profile": "qwen3-small",
    "revision": "c1899de289a04d12100db370d81485cdf75e47ca",
    "clients": 8,
}


def local():
    return a.admin("status")["peers"][a.id]


def current():
    return local()["workers"]["qa"]


wait(
    lambda: (
        local()["hardware"].get("gpus")
        and a.admin("plan", spec)["recommendation"]["layout"] == "replicas"
    )
)
wait(
    lambda: (
        b.admin("plan", dict(spec, shared_prefix=True))["recommendation"]["layout"]
        == "tensor"
    )
)
a.call("/admin/profiles", {}, status=401)
a.admin("plan", dict(spec, revision="main"), status=400)
a.admin("worker", dict(spec, action="deploy", id="qa", port=server.server_port))
wait(lambda: current()["state"] == "ready")
wait(lambda: current()["performance"].get("peak_mib") == 12000)
before = current()["lease_epoch"]
body = {"model": "qa", "input": "hold-request", "store": False}
finished = []
thread = threading.Thread(target=lambda: finished.append(a.call("/v1/responses", body)))
thread.start()
assert blocked.wait(5)
assert current()["active"] == 1 and before != current()["lease_epoch"]
a.admin("worker", {"id": "qa", "action": "evict", "lease_epoch": before}, status=409)
a.admin("worker", {"id": "qa", "action": "stop"}, status=409)
release.set()
thread.join()
assert finished[0]["status"] == "completed"
if common.cli.exists():
    subprocess.check_output(
        [
            common.cli,
            "--data",
            a.root,
            "--user",
            "secret-person",
            "--stream",
            "respond",
            json.dumps(dict(body, input="secret-input")),
        ]
    )
for _ in range(3):
    a.call("/v1/responses", dict(body, input="secret-input"), user="secret-person")
a.call("/v1/responses", dict(body, input="reject-request"), status=503)
profiles = a.admin("profiles")
assert len(profiles["records"]) == 1
record = next(iter(profiles["records"].values()))
assert record["key"]["gpu"] == "NVIDIA GB10" and record["failures"] == 1
bucket = record["buckets"]["short_1"]
assert (
    bucket["visible_bytes_per_second"] > 0 and "output_tokens_per_second" not in bucket
)
assert bucket["samples"] == 4 + int(common.cli.exists())
if common.cli.exists():
    assert bucket["ttft_ms"] >= 0
a.stop()
saved = (a.root / "performance.json").read_text()
assert "secret-" not in saved and a.key not in saved and "cache_salt" not in saved
a.start()
assert a.admin("profiles") == profiles
wait(lambda: current()["state"] == "ready")
(b.root / "available").write_text("5000")
wait(lambda: b.admin("status")["peers"][b.id]["hardware"].get("available_mib") == 5000)
b.admin("worker", dict(spec, id="oom", action="deploy"), status=409)
assert "oom" not in b.admin("status")["peers"][b.id]["workers"]
# A library model is measured under its settings as the helper filled them in. Its plan
# then goes by that, on the machine that measured it, and by the estimate elsewhere.
a.admin("worker", {"id": "qa", "action": "stop"})
wait(lambda: current()["state"] == "stopped")
wait(lambda: local()["hardware"]["available_mib"] == 115000)
card = {"family": "llm", "repo": "org/model", "revision": "c" * 40}
settings = {"preset": "latency", "context_length": 8192, "concurrency": 4}
place = {"runtime": "native", "sglang_version": "1.0.0"}
a.admin(
    "worker",
    {
        **place,
        "profile": "card",
        "action": "deploy",
        "id": "library",
        "card": card,
        "tuning": settings,
        "port": server.server_port,
    },
)
deployed = lambda: local()["workers"]["library"]
wait(lambda: deployed().get("performance", {}).get("peak_mib") == 12000)


def places(**changes):
    query = {**place, "card": card, "settings": settings, **changes}
    plan = a.admin("plan", query)
    return plan["recommendation"], {c["node"]: c for c in plan["candidates"]}


best, spots = places()
assert best["node"] == a.id and best["fits"] == "yes" and best["short"] == ""
assert best["measured"] == 12000 * 1024**2
# The same figure the launch asks for.
assert best["required"] == deployed()["required_mib"] * 1024**2
assert spots[b.id]["fits"] == "no" and "measured" not in spots[b.id]
# Another machine's plan reads it from the one that measured.
spots = {
    c["node"]: c
    for c in b.admin("plan", {**place, "card": card, "settings": settings})[
        "candidates"
    ]
}
assert spots[a.id]["fits"] == "yes" and "measured" not in spots[b.id]
# Other settings haven't been measured.
best, spots = places(settings={**settings, "concurrency": 8})
assert best is None and "measured" not in spots[a.id]
(a.root / "available").write_text("13000")
wait(lambda: local()["hardware"]["available_mib"] == 13000)
best, spots = places()
assert best is None and spots[a.id]["fits"] == "no" and spots[a.id]["measured"]
if os.getenv("MC_TEST_IDLE_EVICTION"):
    wait(lambda: current()["idle_ms"] >= 60000, timeout=75)
    a.admin(
        "worker", {"id": "qa", "action": "evict", "lease_epoch": before}, status=409
    )
    a.admin(
        "worker",
        {"id": "qa", "action": "evict", "lease_epoch": current()["lease_epoch"]},
    )
    wait(lambda: current()["state"] == "stopped")
server.shutdown()
