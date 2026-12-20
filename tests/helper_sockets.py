"""Helpers get only standard input, output and error from the daemon, not its sockets.
So a helper that outlives a killed daemon doesn't keep its ports bound, and a restart
works."""

import atexit
import contextlib
import shutil
import signal
import threading

import common
from common import *

prefix = Path(tmp.name) / "runtime"
helper = prefix / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(prefix / "bin").mkdir()
common.daemon = prefix / "bin/mindclusterd"
shutil.copy2(daemon, common.daemon)
helper.write_text("""
import json, os, sys, time
from pathlib import Path


def inherited():
    # The listing's own descriptor is closed by the time it's read, and is skipped.
    found = {}
    for fd in os.listdir("/proc/self/fd"):
        with __import__("contextlib").suppress(OSError):
            if int(fd) > 2:
                found[fd] = os.readlink(f"/proc/self/fd/{fd}")
    return found


op, path = sys.argv[1], Path(sys.argv[2])
if op == "monitor":
    (path.parent / f"monitor-{os.getpid()}").write_text(json.dumps(inherited()))
    for line in sys.stdin:
        members = {m["id"]: True for m in json.loads(line).get("members", [])}
        reply = {"hardware": {"arch": "aarch64", "gpus": []}, "members": members}
        print(json.dumps(reply), flush=True)
    sys.exit()
spec = json.loads(path.read_text())
if spec.get("action") == "hold":
    # Like a helper that takes a while to stop after its daemon exits.
    parent = os.getppid()
    (path.parent / "held").write_text(str(os.getpid()))
    while os.getppid() == parent:
        time.sleep(0.05)
    time.sleep(5)
path.write_text(json.dumps({"inherited": inherited()}))
""")


def monitors(node):
    return {int(p.name.split("-")[1]): p for p in node.root.glob("monitor-*")}


def gone(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z"
    except OSError:
        return True


def hold():
    with contextlib.suppress(OSError):
        n.admin("cards", {"action": "hold"})


n = Node()

# A job's helper starts while the daemon is listening and serving this request.
assert n.admin("cards", {"action": "list"})["inherited"] == {}

# So does a monitor helper started again after the first one dies.
wait(lambda: monitors(n))
[(first, _)] = monitors(n).items()
os.kill(first, signal.SIGKILL)
wait(lambda: set(monitors(n)) - {first})
[second] = set(monitors(n)) - {first}
assert json.loads(monitors(n)[second].read_text()) == {}

# A daemon killed during a job starts again while that job's helper is still running.
threading.Thread(target=hold, daemon=True).start()
wait(lambda: (n.root / "held").exists() and (n.root / "held").read_text())
holder = int((n.root / "held").read_text())
atexit.register(lambda: gone(holder) or os.kill(holder, signal.SIGKILL))
n.proc.kill()
n.proc.wait()
n.start()
assert not gone(holder)
n.admin("status")
n.stop()
wait(lambda: gone(holder), timeout=10)
print("Helpers don't inherit the daemon's sockets")
