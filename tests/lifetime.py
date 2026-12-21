"""A deployment job stops with the daemon that started it, however the daemon exits."""

from common import *
import hashlib
import signal

bin_dir = Path(tmp.name) / "bin"
bin_dir.mkdir()
log = Path(tmp.name) / "docker.log"
grandchild = Path(tmp.name) / "grandchild"
# Stand-ins for the NVIDIA driver and Docker. "docker pull" hangs with a child of
# its own, like a slow download, unless PULL_RETURNS exists.
(bin_dir / "nvidia-smi").write_text("#!/bin/sh\necho '0, Test GPU, 24564, 24000, 0'\n")
(bin_dir / "docker").write_text(
    f"""#!/bin/bash
echo "$*" >> {log}
case "$1" in
  pull)
    [ -e {tmp.name}/PULL_RETURNS ] && exit 0
    sleep 300 & echo $! > {grandchild}; wait ;;
  image) echo "lmsysorg/sglang@sha256:{"a" * 64}" ;;
  run) echo container ;;
  inspect) echo true ;;
esac
"""
)
for stub in bin_dir.iterdir():
    stub.chmod(0o755)
os.environ["PATH"] = f"{bin_dir}:{os.environ['PATH']}"


def helpers(node):
    out = subprocess.run(
        ["pgrep", "-f", f"worker.py deploy {node.root}/"],
        capture_output=True,
        text=True,
    )
    return out.stdout.split()


def alive(pid):
    try:
        os.kill(int(pid), 0)
        return Path(f"/proc/{pid}/stat").read_text().split()[2] != "Z"
    except (ProcessLookupError, FileNotFoundError):
        return False


def worker_state(node, alias):
    return node.admin("status")["peers"][node.id]["workers"][alias]


def deploy(node, alias, **extra):
    spec = dict(
        action="deploy",
        id=alias,
        profile="qwen3",
        runtime="docker",
        gpus=[0],
        port=port(),
        **extra,
    )
    node.admin("worker", spec)


def stops_with_daemon(how, error):
    node = Node()
    log.write_text("")
    grandchild.unlink(missing_ok=True)
    deploy(node, "slow")
    wait(lambda: grandchild.read_text().strip())
    child = grandchild.read_text().strip()
    assert helpers(node) and alive(child)
    node.proc.send_signal(how)
    node.proc.wait(timeout=10)
    wait(lambda: not helpers(node) and not alive(child), timeout=8)
    node.start()
    state = worker_state(node, "slow")
    assert state["state"] == "failed" and state["error"] == error, state
    node.stop()


# Asked to exit, the daemon stops the job and records why. Killed outright, it
# finds the job unfinished when it next starts.
stops_with_daemon(signal.SIGTERM, "Stopped because the daemon exited")
stops_with_daemon(signal.SIGKILL, "Deployment interrupted")

# Stopped while the new server starts: the job removes the container and puts
# the model folder back, so the next deployment starts cleanly.
(Path(tmp.name) / "PULL_RETURNS").touch()
node = Node()
log.write_text("")
imported = node.root / "imports" / "late"
(imported / "weights").mkdir(parents=True)
weights = imported / "weights" / "model.safetensors"
weights.write_bytes(b"weights")
manifest = {
    "repo": "Qwen/Qwen3-8B",
    "revision": "b" * 40,
    "files": {
        weights.name: {"size": 7, "sha256": hashlib.sha256(b"weights").hexdigest()}
    },
}
(imported / "manifest.json").write_text(json.dumps(manifest))
deploy(node, "late", **{"import": True})
wait(lambda: "inspect -f" in log.read_text())
node.proc.terminate()
node.proc.wait(timeout=10)
wait(lambda: not helpers(node), timeout=8)
assert any(
    line.startswith("rm -f ") and line.endswith("-late")
    for line in log.read_text().splitlines()
), log.read_text()
assert imported.is_dir() and not (node.root / "models" / "late").exists()
print("Deployment jobs stop with the daemon")
