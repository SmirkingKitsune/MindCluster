"""Multi-host allocation and partial-launch recovery, with a synthetic hardware helper."""

from common import *
import common
import shutil
import re

prefix = Path(tmp.name) / "runtime"
helper = prefix / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(prefix / "bin").mkdir()
common.daemon = prefix / "bin/mindclusterd"
shutil.copy2(daemon, common.daemon)
# A machine whose folder holds a "gone" file reports what it says about its workers.
answer = "print(json.dumps(reply), flush=True)"
assert answer in monitor_adapter
helper.write_text(
    monitor_adapter.replace(
        answer,
        """gone = job.parent / "gone"
        if gone.exists():
            reply.update(json.loads(gone.read_text()), members=dict.fromkeys(members, False))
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
def held(name):
    if (root/name).exists():
        (root/(name+"-started")).touch()
    while (root/name).exists():
        time.sleep(0.05)
if op=="hardware":
    job={"arch":"aarch64","gpus":[{"name":"Test GPU"}]}
elif op=="validate-card":
    pass
elif op=="deploy" and (root/"joint").exists():
    held("slow")
    if (root/"broken").exists():
        path.write_text(json.dumps({"error":"No space left"}))
        sys.exit(1)
    (root/"deployed.json").write_text(json.dumps(job))
    job.update(state="waiting")
elif op=="load":
    (root/"loads").open("a").write(f"{time.time()}\\n")
    held("loading")
    job.update(state="member" if job.get("rank") else "ready",fake=True,schema=True)
    if (root/"real").exists():
        job.pop("fake")
elif op=="deploy":
    if job.get("rank")==1 and (root/"fail").exists():
        path.write_text(json.dumps({"error":"rank failed"}))
        sys.exit(1)
    job.update(state="member" if job.get("rank") else "ready",fake=True,schema=True)
elif op=="stop":
    held("stopping")
    job.update(state="stopped")
path.write_text(json.dumps(job))
"""
)


def view(n):
    return n.admin("status")["peers"]


def worker(n):
    return view(n)[n.id]["workers"]["shared"]


def states(*pair):
    return [worker(n)["state"] for n in pair]


def pair():
    first, second = Node(name="studio"), Node(name="attic")
    second.admin("pair", first.admin("invite"))
    return first, second


(a, b), *others = [pair() for _ in range(5)]
for first, second in [(a, b), *others]:
    wait(lambda: all(view(first)[n.id]["hardware"]["gpus"] for n in (first, second)))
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


def split(first, second, **extra):
    """The same request for another pair, which chooses where its parts meet."""
    spec = dict(q, members=[first.id, second.id], **extra)
    del spec["rendezvous"]
    return spec


def joint(*pair):
    for n in pair:
        (n.root / "joint").touch()


def loads(n):
    path = n.root / "loads"
    return [float(t) for t in path.read_text().split()] if path.exists() else []


def together(first, second):
    """Each part waits for the slowest, then they load at once. When one can't load, the
    other gives up at once and says why."""
    joint(first, second)
    card = {
        "id": "big",
        "name": "Big",
        "family": "llm",
        "repo": "org/big",
        "revision": "a" * 40,
        "parts": {"draft": {"repo": "org/draft", "revision": "main"}},
    }
    spec = split(first, second, profile="card", card=card)
    refused = first.admin("group", spec, status=400)
    assert "Pin the revision of draft" in json.dumps(refused), refused
    card["parts"]["draft"]["revision"] = "b" * 40
    voice = dict(spec, card=dict(card, family="tts"))
    refused = first.admin("group", voice, status=400)
    assert "run on one machine" in json.dumps(refused), refused
    # A refused request leaves both machines free.
    (second.root / "slow").touch()
    first.admin("group", spec)
    wait(lambda: states(first, second) == ["waiting", "provisioning"])
    # The daemon checks on its parts every 3 seconds.
    time.sleep(4)
    assert states(first, second) == ["waiting", "provisioning"]
    assert not loads(first)
    # Waiting keeps the GPU, and a second model can't take it.
    taken = {"id": "other", "action": "deploy", "profile": "qwen3", "port": 30001}
    assert "GPU reserved" in json.dumps(first.admin("worker", taken, status=409))
    (first.root / "loading").touch()
    (second.root / "slow").unlink()
    wait(lambda: loads(first) and loads(second))
    assert abs(loads(first)[0] - loads(second)[0]) < 7, (loads(first), loads(second))
    assert worker(first)["state"] == "updating"
    (first.root / "loading").unlink()
    wait(lambda: states(first, second) == ["ready", "member"])
    sent = [json.loads((n.root / "deployed.json").read_text()) for n in (first, second)]
    assert [s["rank"] for s in sent] == [0, 1] and sent[0]["nodes"] == 2
    # Another suite can hold the first ports, so only their shape is certain.
    assert sent[0]["rendezvous"] == sent[1]["rendezvous"]
    assert re.fullmatch(r"127\.0\.0\.1:28\d\d0", sent[0]["rendezvous"]), sent[0]
    # It takes requests once a heartbeat has brought the other part's state.
    wait(lambda: view(first)[second.id]["workers"]["shared"]["state"] == "member")
    assert first.respond(model="shared")["status"] == "completed"
    first.admin("group", dict(spec, action="stop"))
    wait(lambda: states(first, second) == ["stopped", "stopped"])

    # The first part is loading when the second one goes. 15 minutes would pass before
    # it noticed by itself.
    (first.root / "loading-started").unlink()
    (first.root / "loading").touch()
    first.admin("group", spec)
    wait(lambda: (first.root / "loading-started").exists())
    second.admin("worker", {"id": "shared", "action": "stop"})
    wait(lambda: worker(first)["state"] == "failed")
    assert "It was stopped there" in worker(first)["error"], worker(first)
    (first.root / "loading").unlink()


def refuses(first, second):
    """A part that can't get ready fails the one waiting for it, and the deployment it
    replaced doesn't come back in its place."""
    joint(first, second)
    first.admin("group", split(first, second))
    wait(lambda: states(first, second) == ["ready", "member"])
    first.admin("group", dict(split(first, second), action="stop"))
    wait(lambda: states(first, second) == ["stopped", "stopped"])
    (second.root / "broken").touch()
    first.admin("group", split(first, second))
    wait(lambda: states(first, second) == ["failed", "failed"])
    assert worker(second)["error"] == "No space left"
    assert worker(first)["error"] == (
        "The part on attic didn’t start. No space left"
    ), worker(first)
    # Failed parts free their machines.
    (second.root / "broken").unlink()
    first.admin("group", split(first, second))
    wait(lambda: states(first, second) == ["ready", "member"])


def cancels(first, second):
    """A split model can be stopped while one of its machines is still downloading."""
    joint(first, second)
    (second.root / "slow").touch()
    first.admin("group", split(first, second))
    wait(lambda: states(first, second) == ["waiting", "provisioning"])
    wait(lambda: (second.root / "slow-started").exists())
    first.admin("group", dict(split(first, second), action="stop"))
    wait(lambda: states(first, second) == ["stopped", "stopped"])
    assert "error" not in worker(second), worker(second)
    assert not loads(first) and not loads(second)
    assert not view(second)[second.id]["busy"]
    (second.root / "slow").unlink()
    # The ports after the first one offered are taken, so it goes on to the next ten.
    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 28003))
        busy.listen()
        first.admin("group", split(first, second))
    wait(lambda: states(first, second) == ["ready", "member"])
    sent = json.loads((second.root / "deployed.json").read_text())
    assert int(sent["rendezvous"].split(":")[1]) >= 28010, sent["rendezvous"]
    first.admin("group", dict(split(first, second), action="stop"))
    wait(lambda: states(first, second) == ["stopped", "stopped"])

    # A large model takes seconds to stop. When the second part is done first, the first
    # one was still stopped, and didn't fail.
    for name in ("loading", "stopping"):
        (first.root / name).touch()
    first.admin("group", split(first, second))
    wait(lambda: (first.root / "loading-started").exists())
    first.admin("group", dict(split(first, second), action="stop"))
    wait(lambda: (first.root / "stopping-started").exists())
    wait(lambda: view(first)[second.id]["workers"]["shared"]["state"] == "stopped")
    # The daemon checks on its parts every 3 seconds.
    time.sleep(4)
    for name in ("loading", "stopping"):
        (first.root / name).unlink()
    wait(lambda: states(first, second) == ["stopped", "stopped"])
    assert "error" not in worker(first), worker(first)


def loses(first, second):
    """A running part that exits says why, and that it had been running."""
    joint(first, second)
    for n in (first, second):
        (n.root / "real").touch()
    native = split(first, second, runtime="native")
    del native["image"]
    first.admin("group", native)
    wait(lambda: states(first, second) == ["ready", "member"])
    # The second machine notices in its next round, every 3 s, that the model is running.
    wait(lambda: view(second)[first.id]["workers"]["shared"]["state"] == "ready")
    time.sleep(4.5)
    why = "torch.OutOfMemoryError: CUDA out of memory."
    (second.root / "gone").write_text(json.dumps({"reasons": {"shared": why}}))
    (first.root / "gone").write_text(json.dumps({"reasons": {"shared": ""}}))
    wait(lambda: states(first, second) == ["failed", "failed"], timeout=20)
    assert worker(second)["error"] == why, worker(second)
    assert worker(first)["error"] == "SGLang exited", worker(first)
    assert worker(first)["ran"] and worker(second)["ran"]


background = ThreadPoolExecutor(4)
running = [
    background.submit(check, *nodes)
    for check, nodes in zip((together, refuses, cancels, loses), others)
]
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
for check in running:
    check.result()
