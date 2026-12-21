"""Helper job files can hold a worker's key, so they don't outlive their job. The daemon
removes a job's file however the job ends and, at startup, removes what a killed daemon
left. A helper whose daemon has exited removes its own job file."""

import atexit
import contextlib
import shutil
import signal
import subprocess
import sys
import threading

import common
from common import *

prefix = Path(tmp.name) / "runtime"
helper = prefix / "share/mindcluster/scripts/worker.py"
helper.parent.mkdir(parents=True)
(prefix / "bin").mkdir()
common.daemon = prefix / "bin/mindclusterd"
shutil.copy2(daemon, common.daemon)
helper.write_text(
    monitor_adapter
    + """
import json, os, sys, time
from pathlib import Path
op, job = sys.argv[1], Path(sys.argv[2])
spec = json.loads(job.read_text())
if op == "hardware":
    job.write_text(json.dumps({"arch": "aarch64", "gpus": []}))
elif op == "cards" and spec.get("action") == "garbled":
    # A helper killed while writing its result.
    job.write_text('{"cards": [')
    sys.exit(1)
elif op == "cards" and spec.get("action") == "hold":
    parent = os.getppid()
    (job.parent / "held").write_text(json.dumps([job.name, os.getpid()]))
    while os.getppid() == parent:
        time.sleep(0.05)
else:
    job.write_text(json.dumps({"cards": []}))
"""
)


def jobs(node):
    return sorted(p.name for p in node.root.glob("job-*"))


def hold():
    # The daemon is killed before it answers.
    with contextlib.suppress(OSError):
        n.admin("cards", {"action": "hold"})


def gone(pid):
    """Whether a process has exited. Its new parent may not have reaped it yet."""
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z"
    except OSError:
        return True


n = Node()

# A job's file is removed when the job succeeds, and when its helper leaves a partial
# result.
n.admin("cards", {"action": "list"})
assert jobs(n) == [], jobs(n)
failed = n.admin("cards", {"action": "garbled"}, status=503)
assert failed["error"]["message"] == "Worker helper failed", failed
assert jobs(n) == [], jobs(n)

# A daemon killed during a job leaves its file.
threading.Thread(target=hold, daemon=True).start()
wait(lambda: (n.root / "held").exists())
held, holder = json.loads((n.root / "held").read_text())
assert jobs(n) == [held], jobs(n)
n.proc.kill()
n.proc.wait()
# Until it exits, the synthetic helper holds the daemon's listening sockets.
wait(lambda: gone(holder))

# Startup removes job files and the temporary files of unfinished writes. It leaves
# other files, directories and links alone.
outside = Path(tmp.name) / "outside"
outside.write_text("kept")
leftovers = [
    held,
    "job-" + "0" * 32,
    "job-" + "1" * 32 + ".0123456789ab",
    "workers.json.abcdef012345",
]
for name in leftovers[1:]:
    (n.root / name).write_text("{}")
kept = ["held", "job-notes", "notes.0123456789AB", "job-" + "2" * 32, "job-" + "3" * 32]
(n.root / "job-notes").write_text("")
(n.root / "notes.0123456789AB").write_text("")
(n.root / kept[3]).mkdir()
(n.root / kept[4]).symlink_to(outside)
n.start()
n.admin("status")
assert not [name for name in leftovers if (n.root / name).exists()], jobs(n)
assert all((n.root / name).exists() or (n.root / name).is_symlink() for name in kept)
assert outside.read_text() == "kept"
n.stop()

# The real helper removes its job file when its daemon exits during the job.
scripts = Path(__file__).resolve().parent.parent / "scripts"
place = Path(tmp.name) / "orphan"
place.mkdir()
job = place / ("job-" + "4" * 32)
job.write_text(json.dumps({"id": "alias", "key": "worker-key"}))
helper_code = f"""
import os, sys, time
sys.path.insert(0, {str(scripts)!r})
import worker
def slow(action, spec, base):
    (base / "started").write_text(str(os.getpid()))
    while True:
        time.sleep(0.05)
worker.worker = slow
worker.main(["worker.py", "deploy", {str(job)!r}])
"""
# A stand-in daemon starts the helper, then is killed.
daemon_code = f"""
import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", {helper_code!r}])
time.sleep(60)
"""
stand_in = subprocess.Popen([sys.executable, "-c", daemon_code])
atexit.register(stand_in.kill)
wait(lambda: (place / "started").exists() and (place / "started").read_text())
pid = int((place / "started").read_text())
atexit.register(lambda: gone(pid) or os.kill(pid, signal.SIGKILL))
assert job.exists()
stand_in.kill()
stand_in.wait()
wait(lambda: gone(pid))
assert not job.exists(), job.read_text()
print("Job files don't outlive their jobs")
