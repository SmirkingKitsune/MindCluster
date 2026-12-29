"""Exercise guarded cold starts and scaling across provisioned peer replicas."""

import json
import shutil
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import common
from common import Node, monitor_adapter, tmp, wait

project = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project / "scripts"))
from worker import gpu_topology

gpus = [{"index": 0}, {"index": 2}]
gpu_topology(
    "GPU0 GPU2 NIC0 CPU Affinity NUMA Affinity GPU NUMA ID\n"
    "GPU0 X NV4 PIX 0-15 0 N/A\nGPU2 NV4 X NODE 16-31 1 N/A\n",
    gpus,
)
assert gpus[0]["links"] == [
    {"device": "GPU2", "link": "NV4"},
    {"device": "NIC0", "link": "PIX"},
]
assert gpus[1]["cpu_affinity"] == "16-31" and gpus[1]["numa_node"] == 1

root = Path(tmp.name) / "intelligence"
helper = root / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(root / "bin").mkdir()
shutil.copytree(project / "profiles", helper.parents[1] / "profiles")
common.daemon = Path(shutil.copy2(common.daemon, root / "bin"))
helper.write_text(
    monitor_adapter
    + """
import json, sys
from pathlib import Path
op, path = sys.argv[1:3]
file = Path(path)
data = json.loads(file.read_text())
available = file.parent / "available"
if op == "hardware":
    memory = int(available.read_text()) if available.exists() else 105000
    data = {"unified":True,"arch":"aarch64","native":{"cuda":"13.0"},"rdma":True,
            "ram_mib":120000,"available_mib":memory,"gpus":[{"index":0,"name":"NVIDIA GB10",
                                                           "uuid":"GPU-qa", "util":42}]}
if op in ("deploy", "start"):
    data.update(state="ready", schema=True)
if op == "stop":
    data.update(state="stopped")
file.write_text(json.dumps(data))
"""
)

holding = threading.Event()
release = threading.Event()
calls = []


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def serve(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def do_GET(self):
        assert self.path == "/health"
        self.serve({})

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append((self.server.server_port, self.path))
        if "hold-this-lease" in json.dumps(q):
            holding.set()
            assert release.wait(45)
        if self.path == "/v1/chat/completions":
            self.serve(
                {"choices": [{"message": {"role": "assistant", "content": "gateway"}}]}
            )
            return
        assert self.path == "/v1/responses" and q["store"] is False
        self.serve(
            {
                "id": "resp_" + uuid.uuid4().hex,
                "status": "completed",
                "output": [],
                "usage": {"output_tokens": 4},
            }
        )


def server():
    http = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
    threading.Thread(
        target=http.serve_forever, daemon=True, kwargs={"poll_interval": 0.05}
    ).start()
    return http


a, b, ingress = [Node(fake=False, extract=False, telemetry_seconds=2) for _ in range(3)]
primary, backup = server(), server()
name = "elastic"
a.admin("pair", ingress.admin("invite"))
b.admin("pair", ingress.admin("invite"))


def intel(action, via=ingress, **fields):
    return via.admin("intelligence", {"action": action, **fields})


def host(node, via=ingress):
    return via.admin("status")["peers"][node.id]


def worker(node):
    return host(node, node)["workers"][name]


def rule():
    return next((row for row in intel("list") if row["id"] == name), {})


wait(
    lambda: all(
        host(node)["online"] and host(node)["hardware"]["gpus"]
        for node in (a, b, ingress)
    )
)
for node, backend in [(a, primary), (b, backup)]:
    node.admin(
        "worker",
        {
            "action": "deploy",
            "id": name,
            "profile": "qwen3-small",
            "runtime": "native",
            "revision": "c1899de289a04d12100db370d81485cdf75e47ca",
            "gpus": [0],
            "port": backend.server_port,
            "capacity": 1,
        },
    )
    wait(lambda node=node: worker(node)["state"] == "ready")
wait(lambda: all(host(node)["workers"][name]["state"] == "ready" for node in (a, b)))
ingress.admin("aliases", {"action": "set", "alias": "autoscale", "target": name})
for node in (a, b):
    node.admin("worker", {"action": "stop", "id": name})
    wait(lambda node=node: worker(node)["state"] == "stopped")
# The controller and the ingress receive peer updates independently.
wait(
    lambda: all(
        host(node, via)["workers"][name]["state"] == "stopped"
        for via in (a, ingress)
        for node in (a, b)
    )
)
# Without a policy, requests leave a model alone that someone stopped.
unscaled = ingress.call("/v1/models/autoscale")
assert (unscaled["lifecycle"], unscaled["availability"]) == ("retired", "stopped")
message = {"model": "autoscale", "input": "not now"}
error = ingress.call("/v1/responses", message, status=503)["error"]
assert "stopped by hand" in error["message"], error

policy = intel(
    "save",
    owner=a.id,
    model=name,
    peers=[a.id, b.id],
    min_replicas=0,
    max_replicas=2,
    idle_seconds=10,
    minimum_free_mib=24576,
)
assert policy["owner"] == a.id
wait(lambda: ingress.call("/v1/models/autoscale")["availability"] == "sleeping")
assert (
    ingress.respond("first automatic load", model="autoscale")["status"] == "completed"
)
assert ingress.call("/v1/models/autoscale")["availability"] == "ready"
ready = next(node for node in (a, b) if worker(node)["state"] == "ready")
other = b if ready is a else a
assert worker(other)["state"] == "stopped"
before = worker(ready)["lease_epoch"]
with ThreadPoolExecutor(1) as pool:
    request = pool.submit(ingress.respond, "hold-this-lease", model="autoscale")
    try:
        assert holding.wait(8)
        wait(lambda: host(ready)["workers"][name]["active"] == 1)
        ready.admin(
            "worker",
            {
                "id": name,
                "action": "auto-stop",
                "replica_key": policy["replica_key"],
                "lease_epoch": before,
                "idle_ms": 10000,
            },
            status=409,
        )
        ingress.call(
            "/v1/responses",
            {"model": "autoscale", "input": "burst causes saturation"},
            status=429,
        )
        rejected_at = time.time()
        # Continue pressure through any post-load cooldown before the controller expands.
        end = time.monotonic() + 13
        while worker(other)["state"] != "ready" and time.monotonic() < end:
            time.sleep(0.3)
            try:
                ingress.call(
                    "/v1/responses",
                    {"model": "autoscale", "input": "more demand"},
                    status=429,
                )
                rejected_at = time.time()
            except AssertionError:
                if worker(other)["state"] == "ready":
                    break
                raise
        assert worker(other)["state"] == "ready"
        # Rejections are counted in 5 s buckets. One still counts as pressure after the
        # next bucket begins, so the controller never sees it vanish at a boundary.
        boundary = (rejected_at // 5 + 1) * 5
        time.sleep(max(0.0, boundary + 0.3 - time.time()))
        assert time.time() < boundary + 4.5, "the check started too late"
        demand = host(ingress)["intelligence"]["demand"]
        assert demand[name]["pressure"] > 0, demand
        # The ingress schedules from its heartbeat view of the new replica.
        wait(lambda: host(other)["workers"][name]["state"] == "ready", timeout=3)
        assert (
            ingress.respond(
                "other replica picked while first is active", model="autoscale"
            )["status"]
            == "completed"
        )
    finally:
        release.set()
    assert request.result()["status"] == "completed"
wait(
    lambda: any(
        event["reason"] == "capacity_pressure" for event in rule().get("events", [])
    )
)
decision = host(a, a)["intelligence"]["decisions"][name]
assert decision["requests_per_second"] > 0
assert (
    decision["forecast_concurrency"] >= decision["active"]
    and decision["lead_seconds"] >= 5
)

plan = intel("placement", model=name, node=a.id, clients=4, shared_prefix=True)
assert plan["kind"] == "distributed" and plan["options"]
assert any(
    row["layout"] == "tensor" and row["fabric"] == "rdma_capable"
    for row in plan["options"]
)

wait(lambda: all(worker(node)["state"] == "stopped" for node in (a, b)), timeout=30)
wait(lambda: any(event["action"] == "stop" for event in rule().get("events", [])))
snap = intel("history", via=a, minutes=60)
assert snap["points"] and snap["points"][-1]["gpus"][0]["util"] == 42
assert any(point.get("requests_per_second", 0) > 0 for point in snap["points"])
assert "hold-this-lease" not in (a.root / "utilization.jsonl").read_text()
# Each model has its own counts, which add up to the machine's.
owned = [
    point["models"][name] for point in snap["points"] if name in point.get("models", {})
]
assert any(row["requests_per_second"] > 0 for row in owned)
assert all("ttft_ms" not in row or row["ttft_ms"] >= 0 for row in owned)
for point in snap["points"]:
    if "models" in point:
        total = sum(row["requests_per_second"] for row in point["models"].values())
        assert abs(total - point["requests_per_second"]) < 1e-6, point
# Each machine times its own link to the others.
assert "reply_ms" not in host(a, a)
assert 0 < host(b, a)["reply_ms"] < 3000 and host(a, b)["reply_ms"] > 0

for node in (a, b):
    (node.root / "available").write_text("5000")
wait(lambda: all(host(node)["hardware"]["available_mib"] == 5000 for node in (a, b)))
ingress.call(
    "/v1/responses",
    {"model": "autoscale", "input": "blocked by GPU headroom"},
    status=503,
)
assert all(worker(node)["state"] == "stopped" for node in (a, b))
wait(
    lambda: (
        host(a, a)["intelligence"]["decisions"][name]["reason"] == "no_eligible_replica"
    )
)
for node in (a, b):
    (node.root / "available").unlink()
wait(lambda: host(b)["hardware"]["available_mib"] > 5000)
chat = ingress.call(
    "/v1/chat/completions",
    {
        "model": "autoscale",
        "messages": [{"role": "user", "content": "Load via the gateway"}],
    },
)
assert chat["choices"][0]["message"]["content"] == "gateway"

wait(lambda: all(worker(node)["state"] == "stopped" for node in (a, b)), timeout=30)
# The cold-start window is longer than this policy's idle timeout. Give the
# controller several cycles to prove stale demand doesn't restart the worker.
last_stop = intel("list", via=a)[0]["events"][-1]
assert last_stop["action"] == "stop"
time.sleep(2.5)
assert intel("list", via=a)[0]["events"][-1] == last_stop
assert all(worker(node)["state"] == "stopped" for node in (a, b))
agent = ingress.admin(
    "agents",
    {
        "action": "save",
        "name": "Scheduled workload",
        "model": "autoscale",
        "memory": "off",
    },
)
routine = ingress.admin(
    "agents",
    {
        "action": "routine-save",
        "agent": agent["id"],
        "name": "Wake a replica",
        "prompt": "Scheduled inference",
        "start_at": int(time.time() * 1000) + 200,
    },
)


def finished_routine():
    details = ingress.admin("agents", {"action": "details", "agent": agent["id"]})
    return any(
        run.get("routine") == routine["id"] and run["status"] == "completed"
        for run in details["runs"]
    )


wait(finished_routine, timeout=20)

assert not intel("save", model=name, enabled=False)["enabled"]
a.stop()
# Samples from an earlier version count no models. They still draw the machine's charts.
history = a.root / "utilization.jsonl"
lines = [json.loads(line) for line in history.read_text().splitlines()]
for line in lines:
    del line["totals"]["models"]
history.write_text("".join(json.dumps(line) + "\n" for line in lines))
a.start()
points = intel("history", via=a, minutes=60)["points"]
assert any(point["at"] == snap["points"][0]["at"] for point in points)
assert any("requests_per_second" in point for point in points)
assert not any("models" in point for point in points if point["at"] <= lines[-1]["at"])
wait(lambda: not rule().get("enabled", True))
primary.shutdown()
backup.shutdown()
