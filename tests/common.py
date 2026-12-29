import atexit
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

daemon = Path(sys.argv[1])
cli = daemon.with_name("mindcluster")
tmp = tempfile.TemporaryDirectory()
nodes = []


# Prepended to a synthetic worker.py that implements only job files. The daemon's
# monitor keeps one helper running and sends it a JSON line per check. This answers
# each with the synthetic helper's own hardware job, and reports every worker process
# as running.
monitor_adapter = """
import json, subprocess, sys
from pathlib import Path
if sys.argv[1] == "monitor":
    job = Path(sys.argv[2]).parent / "monitor-job"
    for line in sys.stdin:
        request = json.loads(line)
        job.write_text("{}")
        subprocess.run([sys.executable, __file__, "hardware", str(job)], check=True)
        members = {m["id"]: True for m in request.get("members", [])}
        reply = {"hardware": json.loads(job.read_text()), "members": members}
        print(json.dumps(reply), flush=True)
    sys.exit()
"""


def wait(predicate, timeout=12):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if predicate():
                return
        except (OSError, KeyError, AssertionError):
            pass
        time.sleep(0.08)
    raise AssertionError("timed out: " + str(predicate))


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class DaemonExited(AssertionError):
    """A test daemon stopped before it answered /health."""


class Node:
    def __init__(self, **options):
        self.root = Path(tmp.name) / str(len(nodes))
        self.root.mkdir()
        nodes.append(self)
        # port() frees a port before the daemon binds it, and when suites run in
        # parallel another process can take it in between. The daemon then exits, so
        # a first start picks new ports and tries again. A restart keeps its ports,
        # which its peers already know.
        for attempt in range(3):
            self.cfg = dict(fake=True, port=port(), peer_port=port()) | options
            self.url = f"http://127.0.0.1:{self.cfg['port']}"
            self.proc = None
            try:
                self.start()
                return
            except DaemonExited:
                if attempt == 2 or {"port", "peer_port"} <= options.keys():
                    raise

    def start(self):
        config = self.root / "config.json"
        config.write_text(json.dumps(self.cfg))
        self.proc = subprocess.Popen([daemon, "--config", config, "--data", self.root])
        end = time.monotonic() + 12
        while True:
            if self.proc.poll() is not None:
                code = self.proc.returncode
                raise DaemonExited(f"The daemon exited with status {code}")
            try:
                health = urllib.request.urlopen(self.url + "/health", timeout=1)
                if health.status == 200:
                    break
            except OSError:
                pass
            if time.monotonic() > end:
                raise AssertionError("The daemon didn't answer /health in time")
            time.sleep(0.08)
        self.key = (self.root / "app.key").read_text()
        self.admin_key = (self.root / "admin.key").read_text()
        self.id = self.admin("status")["id"]

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)

    def call(self, path, body=None, method=None, key=None, user="u", status=200):
        headers = {
            "Authorization": "Bearer " + (key or self.key),
            "Content-Type": "application/json",
        }
        if user:
            headers["X-MindCluster-User"] = user
        req = urllib.request.Request(
            self.url + path,
            None if body is None else json.dumps(body).encode(),
            headers,
            method=method,
        )
        try:
            r = urllib.request.urlopen(req, timeout=15)
        except urllib.error.HTTPError as e:
            r = e
        data = json.load(r)
        assert r.status == status, (path, status, r.status, data)
        return data

    def admin(self, path, body=None, **kwargs):
        return self.call("/admin/" + path, body or {}, key=self.admin_key, **kwargs)

    def serving(self):
        """The models that are ready, without those that are still loading."""
        models = self.call("/v1/models?lifecycle[]=active")["data"]
        return {model["id"] for model in models}

    def respond(self, msg="test", **opts):
        return self.call("/v1/responses", {"input": msg, "model": "test-model", **opts})


def backlog(node, changes=400):
    """Write more changes on `node` than its peers' next few syncs can copy."""
    with ThreadPoolExecutor(8) as pool:
        list(
            pool.map(
                lambda _: node.call("/v1/conversations", {}, user="backlog"),
                range(changes),
            )
        )


@atexit.register
def cleanup():
    for node in nodes:
        node.stop()
