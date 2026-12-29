"""Which SGLang each machine has, looking for a newer one, and updating it from a peer."""

import json
import re
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import common
from common import Node, daemon, monitor_adapter, tmp, wait

source = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(source / "scripts"))
import engine
import native

# The daemon and its helper agree on what a machine without any newer release uses.
header = (source / "include/mc/engine.hpp").read_text()
assert f'base = "{native.VERSION}"' in header
# Every release offered as an update has a commit and an index time of its own.
assert native.RELEASES.keys() == native.RESOLVED.keys()
assert native.VERSION in native.RELEASES
assert engine.order("1.0.10") > engine.order("1.0.9.post1") > engine.order("1.0.9")

NEWEST = max(native.RELEASES, key=engine.order)
base = Path(tmp.name) / "engines"
arch = native.platform.machine()
family = base / "runtimes" / f"{arch}-cuda13.0-py312"


def ready(version, inside="", **record):
    folder = family / version / inside / "wheel-1"
    folder.mkdir(parents=True)
    (folder / "ready.json").write_text(json.dumps({"version": version, **record}))


# A machine without any environment, or without the CUDA toolkit, uses the default.
for cuda in ("13.0", None):
    assert engine.report(base, cuda) == {
        "installed": [],
        "version": native.VERSION,
        "releases": sorted(native.RELEASES, key=engine.order),
    }
ready("1.0.0")
ready("1.0.0", "diffusion")
ready("0.3.0", "omni")
half = family / "1.0.1/wheel-2"
half.mkdir(parents=True)
# MindCluster 0.6.0 could install 1.0.1 with PyPI's PyTorch, which it can't use.
ready("1.0.1", lock=None)
# A release this version doesn't know is listed, but isn't what new deployments use.
ready("7.0.0")
found = engine.report(base, "13.0")
assert found["version"] == "1.0.0"
assert found["installed"] == [
    {"engine": "sglang", "version": "7.0.0"},
    {"engine": "sglang", "version": "1.0.0"},
    {"engine": "diffusion", "version": "1.0.0"},
], found
(half / "ready.json").write_text(
    json.dumps({"torch_index": native.TORCH["1.0.1"]["index"]})
)
assert engine.report(base, "13.0")["version"] == "1.0.1"
assert engine.report(base, "12.8")["installed"] == []
shutil.rmtree(family / "1.0.1")

# An update installs the release for each engine the machine has, and no others.
host = {"gpus": [{"index": 0}, {"index": 1}], "native": {"cuda": "13.0"}}


def prepare(_base, spec):
    inside = "" if spec["engine"] == "sglang" else spec["engine"]
    ready(spec["sglang_version"], inside, torch_index=native.TORCH["1.0.1"]["index"])


def refused(version, on, problem):
    try:
        engine.update(base, version, on)
    except ValueError as exc:
        assert problem in str(exc), exc
    else:
        raise AssertionError("The update must be refused: " + problem)


with patch.object(native, "prepare", side_effect=prepare) as install:
    refused("7.0.0", host, "can’t install SGLang 7.0.0")
    refused("1.0.1", dict(host, gpus=[]), "GPU unavailable")
    refused("1.0.1", dict(host, native={"error": "No toolkit"}), "No toolkit")
    with patch.object(engine.shutil, "disk_usage") as disk:
        disk.return_value.free = 20 * 10**9
        refused("1.0.1", host, "30 GB of free disk space")
    assert not install.called
    after = engine.update(base, "1.0.1", host)
    assert [c.args[1]["engine"] for c in install.call_args_list] == [
        "sglang",
        "diffusion",
    ]
    assert all(c.args[1]["gpus"] == [0, 1] for c in install.call_args_list)
    assert after["version"] == "1.0.1" and len(after["installed"]) == 5
    assert engine.update(base, "1.0.1", host) == after and install.call_count == 2

# The newest release is the newest stable one with a wheel for this machine.
listing = {"files": []}
asked = []


class Index(BaseHTTPRequestHandler):
    def do_GET(self):
        asked.append((self.path, dict(self.headers)))
        body = json.dumps(listing).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


index = ThreadingHTTPServer(("127.0.0.1", 0), Index)
threading.Thread(target=index.serve_forever, daemon=True).start()
place = f"http://127.0.0.1:{index.server_port}/simple/"


def wheel(version, tags=f"cp312-cp312-manylinux_2_28_{arch}", **extra):
    return {
        "filename": f"sglang-{version}-{tags}.whl",
        "upload-time": "2026-12-19T10:00:00Z",
        **extra,
    }


with patch.dict(engine.os.environ, {"MC_ENGINE_INDEX": place}):
    listing["files"] = [
        wheel("1.0.9"),
        wheel("1.0.10"),
        wheel("1.0.11", yanked="broken"),
        wheel("1.0.12rc1"),
        wheel("1.0.13", "cp312-cp312-manylinux_2_28_riscv64"),
        wheel("1.0.14", f"cp313-cp313-manylinux_2_28_{arch}"),
        {"filename": "sglang-1.0.15.tar.gz"},
    ]
    assert engine.newest() == {"latest": "1.0.10", "published": "2026-12-19"}
    path, headers = asked[-1]
    assert path == "/simple/sglang/" and "Authorization" not in headers
    # The request says nothing about this machine or MindCluster.
    assert re.fullmatch(r"Python-urllib/[\d.]+", headers["User-Agent"]), headers
    listing["files"] = [
        wheel("1.0.10"),
        wheel("1.1.0", "py3-none-any"),
        wheel("1.2.0.post1", f"cp310-abi3-manylinux_2_28_{arch}"),
    ]
    assert engine.newest()["latest"] == "1.2.0.post1"
    for listing, problem in (
        ({"files": []}, "no SGLang release for this machine"),
        ({"files": [{}]}, "Couldn’t read SGLang’s releases"),
        ([], "Couldn’t read SGLang’s releases"),
    ):
        try:
            engine.newest()
        except RuntimeError as exc:
            assert problem in str(exc), exc
        else:
            raise AssertionError("Expected: " + problem)
index.shutdown()

# The daemon, with a helper that says what the files in its folder say.
prefix = Path(tmp.name) / "runtime"
helper = prefix / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(prefix / "bin").mkdir()
common.daemon = prefix / "bin/mindclusterd"
shutil.copy2(daemon, common.daemon)
answer = "print(json.dumps(reply), flush=True)"
assert answer in monitor_adapter
helper.write_text(
    monitor_adapter.replace(
        answer,
        """has = job.parent / "has.json"
        if has.exists():
            reply["engine"] = json.loads(has.read_text())
        """
        + answer,
    )
    + """
import json,sys,time
from pathlib import Path
op=sys.argv[1]
path=Path(sys.argv[2])
job=json.loads(path.read_text())
root=path.parent
def fail(why):
    path.write_text(json.dumps({"error":why}))
    sys.exit(1)
if op=="hardware":
    job={"arch":"aarch64","gpus":[{"name":"Test GPU"}]}
elif op=="engine-release":
    (root/"asked").open("a").write("x")
    if not (root/"index.json").exists():
        fail("Couldn’t read SGLang’s releases from PyPI")
    job=json.loads((root/"index.json").read_text())
elif op=="engine-update":
    while (root/"slow").exists():
        time.sleep(0.05)
    if (root/"broken").exists():
        fail("SGLang wheel installation failed: no space")
    has=json.loads((root/"has.json").read_text())
    has["installed"].insert(0,{"engine":"sglang","version":job["version"]})
    has["version"]=job["version"]
    (root/"has.json").write_text(json.dumps(has))
    job=has
elif op=="deploy":
    (root/"deployed.json").write_text(json.dumps(job))
    job.update(state="member" if job.get("rank") else "ready",fake=True,schema=True)
elif op=="stop":
    job.update(state="stopped")
path.write_text(json.dumps(job))
"""
)
OLD = {
    "installed": [{"engine": "sglang", "version": "1.0.0"}],
    "version": "1.0.0",
    "releases": ["1.0.0", "1.0.1"],
}


def has(node, report):
    (node.root / "has.json").write_text(json.dumps(report))


def seen(node, of=None):
    """The SGLang of one machine, as another machine of the cluster sees it."""
    return node.admin("status")["peers"][(of or node).id].get("engine", {})


def state(report):
    return (report["job"] or {}).get("state")


a = Node(name="studio", engine_check_ms=600)
b = Node(name="attic")
b.admin("pair", a.admin("invite"))
wait(lambda: seen(a, b)["version"] == "1.0.0" and seen(b, a)["version"] == "1.0.0")
# Nothing is installed, so there is nothing to update.
assert seen(a)["update"] is None and seen(a)["job"] is None
# A machine that has just started hasn't listed what it can install. It isn't mistaken for
# one that runs an older MindCluster.
assert seen(a, b)["releases"] == []
early = a.admin("engine", {"action": "install", "node": b.id}, status=503)
assert "still finding out" in json.dumps(early), early
first = {"action": "deploy", "id": "first", "profile": "qwen3", "runtime": "native"}
a.admin("worker", dict(first, node=b.id, sglang_version="1.0.1"))
wait(lambda: (b.root / "deployed.json").exists())
b.admin("worker", {"action": "stop", "id": "first"})

# A check that fails says so, and isn't repeated until later.
wait(lambda: "PyPI" in seen(a)["check_error"])
assert a.admin("status")["options"]["engine_check_ms"] == 600
assert b.admin("status")["options"]["engine_check_ms"] == 0
# One that works is shared, so the other machine doesn't ask. It never does here.
assert seen(a)["unsupported"] is None
(a.root / "index.json").write_text(
    json.dumps({"latest": "1.0.2", "published": "2026-12-27"})
)
a.admin("engine", {"action": "check"})
wait(lambda: seen(b)["latest"] == "1.0.2" and seen(b)["published"] == "2026-12-27")
assert "check_error" not in seen(a) and not (b.root / "asked").exists()
assert json.loads((b.root / "engine.json").read_text())["latest"] == "1.0.2"

# Both machines advertise what they have, and that they could have a newer one.
has(a, OLD)
has(b, OLD)
wait(lambda: seen(a, b)["update"] == "1.0.1" and seen(b, a)["update"] == "1.0.1")
assert seen(a, b)["installed"] == OLD["installed"]
# Neither knows how to install the newest one, which needs a newer MindCluster.
assert seen(a)["unsupported"] == seen(b)["unsupported"] == "1.0.2"
listed = a.admin("engine")
assert {(m["name"], m["engine"]["version"]) for m in listed} == {
    ("studio", "1.0.0"),
    ("attic", "1.0.0"),
}

# One machine updates the other, which goes on answering, and refuses a second update.
(b.root / "slow").touch()
request = {"node": b.id, "action": "install", "version": "1.0.1"}
started = a.admin("engine", request)
assert started["job"]["state"] == "installing", started
assert started["job"]["version"] == "1.0.1"
wait(lambda: state(seen(a, b)) == "installing")
again = a.admin("engine", request, status=409)
assert "already installing" in json.dumps(again), again
(b.root / "broken").touch()
(b.root / "slow").unlink()
wait(lambda: state(seen(a, b)) == "failed")
assert "no space" in seen(a, b)["job"]["error"] and seen(a, b)["update"] == "1.0.1"
(b.root / "broken").unlink()
a.admin("engine", request)
wait(lambda: seen(a, b)["version"] == "1.0.1")
assert seen(a, b)["job"] is None and seen(a, b)["update"] is None
assert seen(a)["version"] == "1.0.0" and seen(a)["update"] == "1.0.1"

# Requests that can't work are refused before anything runs.
for body, status, problem in (
    ({"action": "remove"}, 400, "Expected install or check"),
    ({"action": "install", "version": "1.0"}, 400, "exact SGLang release"),
    ({"action": "install", "version": "1.0.2"}, 409, "can’t install SGLang 1.0.2"),
    ({"action": "install", "node": "node_missing"}, 404, "Unknown peer"),
):
    reply = a.admin("engine", body, status=status)
    assert problem in json.dumps(reply, ensure_ascii=False), reply

# A model split over both runs the newest release both use, unless it names another.
wait(lambda: all(seen(a, n)["version"] for n in (a, b)))
split = {
    "id": "shared",
    "members": [a.id, b.id],
    "action": "deploy",
    "gpus": [0],
    "profile": "qwen3",
    "revision": "a" * 40,
    "runtime": "native",
}


def deployed(node):
    return json.loads((node.root / "deployed.json").read_text())["sglang_version"]


def clear():
    a.admin("group", dict(split, action="stop"))
    wait(
        lambda: all(
            a.admin("status")["peers"][n.id]["workers"]["shared"]["state"] == "stopped"
            for n in (a, b)
        )
    )
    for n in (a, b):
        (n.root / "deployed.json").unlink()


a.admin("group", split)
wait(lambda: deployed(a) == deployed(b) == "1.0.0")
clear()
a.admin("group", dict(split, sglang_version="1.0.1"))
wait(lambda: deployed(a) == deployed(b) == "1.0.1")
clear()

# On its own, a machine deploys with the release it has.
single = {"action": "deploy", "id": "one", "profile": "qwen3", "runtime": "native"}
a.admin("worker", dict(single, node=b.id))
wait(lambda: deployed(b) == "1.0.1")
a.admin("worker", single)
wait(lambda: deployed(a) == "1.0.0")

# A machine that doesn't know a release would install it wrongly, so it isn't asked to.
has(b, dict(OLD, releases=["1.0.0"]))
wait(lambda: seen(a, b)["releases"] == ["1.0.0"])
for path, body in (
    ("group", dict(split, id="other", sglang_version="1.0.1")),
    ("worker", dict(single, id="two", node=b.id, sglang_version="1.0.1")),
):
    reply = a.admin(path, body, status=409)
    assert "Update MindCluster on attic to run SGLang 1.0.1" in json.dumps(reply), reply

# The newest release outlives a restart, and a machine that is off can't be updated.
b.stop()
wait(lambda: not a.admin("status")["peers"][b.id]["online"])
assert "attic is offline" in json.dumps(a.admin("engine", request, status=503))
b.start()
assert seen(b)["latest"] == "1.0.2"
print("SGLang versions, release checks and remote updates passed")
