"""Multi-host allocation and partial-launch recovery, with a synthetic hardware helper."""

from common import *
import common
import shutil
import hashlib

prefix = Path(tmp.name) / "runtime"
helper = prefix / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(prefix / "bin").mkdir()
common.daemon = prefix / "bin/mindclusterd"
shutil.copy2(daemon, common.daemon)
helper.write_text(
    monitor_adapter
    + """
import json,sys
from pathlib import Path
op=sys.argv[1]
path=Path(sys.argv[2])
job=json.loads(path.read_text())
if op=="hardware":
    job={"arch":"aarch64","gpus":[{"name":"Test GPU"}]}
elif op=="deploy":
    if job.get("rank")==1 and (path.parent/"fail").exists():
        path.write_text(json.dumps({"error":"rank failed"}))
        sys.exit(1)
    job.update(state="member" if job.get("rank") else "ready",fake=True,schema=True)
elif op=="stop":
    job.update(state="stopped")
path.write_text(json.dumps(job))
"""
)

a, b = Node(), Node()
b.admin("pair", a.admin("invite"))


def view(n):
    return n.admin("status")["peers"]


def worker(n):
    return view(n)[n.id]["workers"]["shared"]


wait(lambda: all(view(a)[node.id]["hardware"]["gpus"] for node in (a, b)))
q = {
    "id": "shared",
    "members": [a.id, b.id],
    "action": "deploy",
    "gpus": [0],
    "profile": "qwen3",
    "pp": 1,
    "image": "lmsysorg/sglang@sha256:" + "a" * 64,
    "revision": "a" * 40,
    "rendezvous": "127.0.0.1:50000",
}
a.admin("group", dict(q, revision="main"), status=400)
(b.root / "fail").touch()
a.admin("group", q)
wait(lambda: worker(b)["state"] == "failed")
wait(lambda: worker(a)["state"] == "stopped", timeout=28)
(b.root / "fail").unlink()
a.admin("group", q)
wait(lambda: worker(a)["state"] == "ready" and worker(b)["state"] == "member")
assert worker(a)["group_id"] == worker(b)["group_id"]
assert worker(b)["rank"] == 1
a.admin("group", dict(q, id="competing"), status=409)
wait(lambda: view(a)[b.id]["workers"]["shared"]["state"] == "member")
assert a.respond(model="shared")["status"] == "completed"
a.admin("group", dict(q, action="stop"))
wait(lambda: worker(a)["state"] == worker(b)["state"] == "stopped")
