"""The monitor keeps one helper process for its periodic checks instead of starting one
per check. It recovers when that helper dies, and the helper stops with the daemon."""

import atexit
import signal
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


def helpers(node):
    """(pid, action) for each helper the daemon runs now."""
    found = set()
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            parent = int((entry / "stat").read_text().rsplit(")", 1)[1].split()[1])
            argv = (entry / "cmdline").read_bytes().split(b"\0")
        except (OSError, IndexError):
            continue
        if parent == node.proc.pid and len(argv) > 2 and argv[1].endswith(b"worker.py"):
            found.add((int(entry.name), argv[2].decode()))
    return found


def watch(node, seconds):
    seen = set()
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        seen |= helpers(node)
        time.sleep(0.05)
    return seen


def state(node, alias):
    return node.admin("status")["peers"][node.id]["workers"][alias]["state"]


server = ThreadingHTTPServer(("127.0.0.1", 0), Health)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"

# A native worker whose recorded server process runs, and one whose process is gone.
quiet = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
sleeper = subprocess.Popen(["sleep", "300"], start_new_session=True, **quiet)
atexit.register(sleeper.kill)
stat = Path(f"/proc/{sleeper.pid}/stat").read_text().rsplit(")", 1)[1].split()
boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
n = Node()
n.stop()
for alias in ("running", "gone"):
    (n.root / "models" / alias).mkdir(parents=True)
record = {"pid": sleeper.pid, "identity": [boot, stat[19]]}
(n.root / "models/running/process.json").write_text(json.dumps(record))
worker = {"managed": True, "runtime": "native", "state": "ready", "url": url}
worker |= {"gpus": [], "rank": 0}
workers = {alias: worker | {"id": alias} for alias in ("running", "gone")}
(n.root / "workers.json").write_text(json.dumps(workers))
n.start()

# Several ticks use one helper, which checks both processes and samples the hardware.
seen = watch(n, 10)
assert {action for _, action in seen} == {"monitor"}, seen
assert len(seen) == 1, seen
wait(lambda: state(n, "running") == "ready" and state(n, "gone") == "failed")
assert "Native process" in n.admin("status")["peers"][n.id]["workers"]["gone"]["error"]
hardware = n.admin("status")["peers"][n.id]["hardware"]
assert "gpus" in hardware and hardware["disk_free"] > 0, hardware

# A helper that dies is replaced, and its loss doesn't fail a worker.
[(first, _)] = seen
os.kill(first, signal.SIGKILL)
wait(lambda: helpers(n) and first not in {pid for pid, _ in helpers(n)})
[(second, _)] = helpers(n)
watch(n, 4)
assert state(n, "running") == "ready"

# The helper exits with the daemon.
n.stop()
wait(lambda: not Path(f"/proc/{second}").exists(), timeout=5)
server.shutdown()
print("One monitor helper serves the periodic checks")
