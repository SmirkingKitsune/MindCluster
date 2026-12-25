"""Nothing a model server starts may outlive it.

SGLang's schedulers are processes of their own, and one that fails sends SIGQUIT to
its parent. If the server is gone by then, the parent is whichever process adopts
orphans. On a desktop that is the user's systemd, which ends the session. This runs a
stand-in server that behaves the same way. The test adopts the orphans itself, and the
stand-in scheduler signals nothing but the test's own processes."""

import ctypes
import io
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import native
import serve

SERVER = """
import os, signal, subprocess, sys, time
folder, mode = sys.argv[1:3]
os.chdir(folder)

def child(name, *command, **options):
    process = subprocess.Popen([sys.executable, "-c", *command], **options)
    with open(name + ".tmp", "w") as out:
        out.write(str(process.pid))
    os.rename(name + ".tmp", name + ".pid")

def drain(number, frame):
    open("drained", "w").close()
    sys.exit(0)

signal.signal(signal.SIGTERM, drain)
# It starts for a while, then fails and signals its parent, as SGLang's does.
child("scheduler", '''
import os, signal, time
time.sleep(2)
parent = os.getppid()
name = open(f"/proc/{parent}/comm").read().strip()
open("signalled", "w").write(name)
if name.startswith("python") and str(parent) in os.environ["TEST_PIDS"].split():
    os.kill(parent, signal.SIGQUIT)
time.sleep(60)
''')
# A helper in a session of its own.
child("helper", "import time; time.sleep(60)", start_new_session=True)
# Python's resource tracker ignores SIGTERM and cleans up once the others have gone.
reader, writer = os.pipe()
open("shared", "w").close()
child("tracker", f'''
import os, signal, time
"multiprocessing.resource_tracker"
signal.signal(signal.SIGTERM, signal.SIG_IGN)
os.close({writer})
os.read({reader}, 1)
time.sleep(0.3)
os.unlink("shared")
''', pass_fds=(reader, writer))
print("Falling back to another way.", flush=True)
open("started", "w").close()
if mode == "fails":
    os.kill(os.getpid(), signal.SIGKILL)
if mode == "exits":
    sys.exit(3)
time.sleep(60)
"""

quits = []
signal.signal(signal.SIGQUIT, lambda *_: quits.append(time.monotonic()))
assert not ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
root = Path(tempfile.mkdtemp())
(root / "server.py").write_text(SERVER)


def wait(done, what, limit=10):
    deadline = time.monotonic() + limit
    while not done():
        assert time.monotonic() < deadline, what
        time.sleep(0.02)


def start(name, mode="runs", kept=True):
    """A stand-in server, started as native.spawn starts one."""
    folder = root / name
    folder.mkdir()
    launcher = [ROOT / "scripts/serve.py", "api-key"] if kept else []
    with native.server_log(folder).open("wb") as log:
        proc = subprocess.Popen(
            [sys.executable, "-I", *launcher, root / "server.py", folder, mode],
            env={
                **os.environ,
                "MC_WORKER_KEY": "k" * 64,
                "TEST_PIDS": str(os.getpid()),
            },
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
        )
    token = native.identity(proc.pid)
    assert token
    native.write_record(folder / "process.json", {"pid": proc.pid, "identity": token})
    wait((folder / "started").exists, "the stand-in never started")
    return folder, proc


def alive(folder, name):
    state = native.process_state(int((folder / (name + ".pid")).read_text()))
    return bool(state) and state[0] != b"Z"


def left(folder):
    return [name for name in ("scheduler", "helper", "tracker") if alive(folder, name)]


# Stopping a server that is still starting ends all it started. The server gets its
# chance to shut down, and the tracker to clean up.
folder, proc = start("stopped")
assert left(folder) == ["scheduler", "helper", "tracker"]
native.stop(folder)
assert not left(folder), left(folder)
assert proc.wait(timeout=5) == 0 and (folder / "drained").exists()
assert not (folder / "shared").exists(), "the resource tracker was cut off"
assert not (folder / "process.json").exists()

# So does the end of a server that fails or exits by itself, with no one to stop it. The
# log says if a signal ended it, and not the harmless line a server wrote last.
for mode, code, reason in (
    ("fails", 128 + signal.SIGKILL, "Another program ended SGLang (SIGKILL)."),
    ("exits", 3, "Falling back to another way."),
):
    folder, proc = start(mode, mode)
    assert proc.wait(timeout=10) == code, proc.returncode
    assert native.last_error(folder) == reason, native.server_log(folder).read_text()
    assert not left(folder), (mode, left(folder))
    native.stop(folder)

# A failing scheduler can't end the process that looks after the server.
folder, proc = start("signalled")
os.kill(proc.pid, signal.SIGQUIT)
time.sleep(0.2)
assert native.running(folder) and alive(folder, "scheduler")
native.stop(folder)
assert not left(folder)

# If that process is killed, the server goes too, and stopping ends what remains.
folder, proc = start("killed")
proc.kill()
proc.wait(timeout=5)
assert alive(folder, "scheduler") and not native.running(folder)
native.stop(folder)
assert not alive(folder, "scheduler"), "an orphan was left running"

# A server started by an earlier version has no such process.
folder, proc = start("earlier", kept=False)
native.stop(folder)
assert not alive(folder, "scheduler"), "an orphan was left running"

# Another process that has the recorded number now is left alone.
other = subprocess.Popen(["sleep", "60"], start_new_session=True)
for token in (
    [native.boot_id(), "0"],
    ["another boot", native.identity(other.pid)[1]],
    None,
):
    record = {"pid": other.pid, "identity": token}
    assert native.survivors(record) == []
    native.write_record(root / "process.json", record)
    native.stop(root)
    assert other.poll() is None, "stopped a process that isn't the worker's"
other.kill()
other.wait(timeout=5)

# Linux counts the processes it ends for lack of memory, by systemd unit or for the
# whole machine.
unit = "/sys/fs/cgroup/user.slice/app.scope/memory.events"
counts = {
    "/proc/self/cgroup": "0::/user.slice/app.scope\n",
    unit: "low 0\noom 2\noom_kill 1\noom_group_kill 0\n",
    "/proc/vmstat": "nr_free_pages 9\noom_kill 7\n",
}


def pretend(path, *_):
    if path not in counts:
        raise FileNotFoundError(path)
    return io.StringIO(counts[path])


with patch.object(serve, "open", pretend, create=True):
    assert serve.memory_kills() == 1
    del counts[unit]
    assert serve.memory_kills() == 7
    counts.clear()
    assert serve.memory_kills() == 0

# Every scheduler would have signalled by now.
time.sleep(2.2)
assert not quits, "a scheduler signalled the process that adopted it"
assert not list(root.glob("*/signalled")), "a scheduler outlived its server"
for path in root.glob("*/*.pid"):
    # Only helpers in sessions of their own can be left, where nothing looked after them.
    if alive(path.parent, path.stem):
        assert path.stem in ("helper", "tracker"), path
        assert path.parent.name in ("killed", "earlier"), path
        os.kill(int(path.read_text()), signal.SIGKILL)

shutil.rmtree(root)
print("server processes ok")
