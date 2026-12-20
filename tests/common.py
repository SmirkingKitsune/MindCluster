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


class Node:
    def __init__(self, **options):
        self.root = Path(tmp.name) / str(len(nodes))
        self.root.mkdir()
        nodes.append(self)
        self.cfg = dict(fake=True, port=port(), peer_port=port()) | options
        self.url = f"http://127.0.0.1:{self.cfg['port']}"
        self.proc = None
        self.start()

    def start(self):
        config = self.root / "config.json"
        config.write_text(json.dumps(self.cfg))
        self.proc = subprocess.Popen([daemon, "--config", config, "--data", self.root])
        wait(lambda: urllib.request.urlopen(self.url + "/health", timeout=1).status == 200)
        self.key = (self.root / "app.key").read_text()
        self.admin_key = (self.root / "admin.key").read_text()
        self.id = self.admin("status")["id"]

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)

    def call(self, path, body=None, method=None, key=None, user="u", status=200):
        headers = {"Authorization": "Bearer " + (key or self.key), "Content-Type": "application/json"}
        if user:
            headers["X-MindCluster-User"] = user
        req = urllib.request.Request(self.url + path, None if body is None else json.dumps(body).encode(), headers, method=method)
        try:
            r = urllib.request.urlopen(req, timeout=15)
        except urllib.error.HTTPError as e:
            r = e
        data = json.load(r)
        assert r.status == status, (path, status, r.status, data)
        return data

    def admin(self, path, body=None, **kwargs):
        return self.call("/admin/" + path, body or {}, key=self.admin_key, **kwargs)

    def respond(self, msg="test", **opts):
        return self.call("/v1/responses", {"input": msg, "model": "test-model", **opts})


@atexit.register
def cleanup():
    for node in nodes:
        node.stop()
