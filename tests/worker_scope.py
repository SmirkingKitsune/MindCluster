"""Workers of a daemon run as a systemd user service get systemd scopes of their own."""

import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import native

root = Path(tempfile.mkdtemp(prefix="mc-scope-"))
folder = root / "qwen3 small:1-0123456789abcdef"
folder.mkdir()
command = ["/runtime/bin/python", "-I", "-m", "sglang.launch_server", "--port", "1"]

# A stand-in systemd-run that records how it was called. Its probe, which runs
# `true`, exits with FAKE_PROBE.
fake = root / "bin"
fake.mkdir()
calls = root / "calls"
(fake / "systemd-run").write_text(
    "#!/bin/sh\n"
    f'echo "$*" >> "{calls}"\n'
    "for last; do :; done\n"
    '[ "$last" = true ] && exit "${FAKE_PROBE:-0}"\n'
    "exit 0\n"
)
(fake / "systemd-run").chmod(0o755)
env = {"PATH": f"{fake}:/usr/bin:/bin", "MC_SYSTEMD_SCOPE": "user"}

# A daemon that isn't a systemd service runs workers as they are, without asking systemd.
assert native.scoped(folder, command, {"PATH": env["PATH"]}) == command
assert not calls.exists()

# Under the service, the worker runs in a scope named after its folder.
wrapped = native.scoped(folder, command, env)
systemd_run = str(fake / "systemd-run")
assert wrapped[:5] == [systemd_run, "--user", "--scope", "--quiet", "--collect"], (
    wrapped
)
unit = wrapped[5]
assert unit.startswith("--unit=mindcluster-worker-qwen3_small_1-0123456789abcdef-"), (
    unit
)
assert len(unit.rsplit("-", 1)[1]) == 8, unit
assert wrapped[6] == f"--description=MindCluster worker {folder.name}"
assert wrapped[7:] == ["--", *command]
assert calls.read_text() == "--user --scope --quiet --collect -- true\n"
# Each launch gets its own scope, so a previous one that is still stopping can't clash.
assert native.scoped(folder, command, env)[5] != unit

# If systemd can't make a scope, or systemd-run is missing, the worker runs as it is.
assert native.scoped(folder, command, env | {"FAKE_PROBE": "1"}) == command
assert native.scoped(folder, command, env | {"PATH": "/nonexistent"}) == command

# On a host with a systemd user manager, the real worker keeps the process ID and
# session that native.identity() records, and runs in its scope.
real = shutil.which("systemd-run")
if (
    real
    and not subprocess.run(
        [real, "--user", "--scope", "--quiet", "--collect", "--", "true"],
        capture_output=True,
        check=False,
    ).returncode
):
    env = os.environ | {"MC_SYSTEMD_SCOPE": "user"}
    proc = subprocess.Popen(
        native.scoped(folder, ["sleep", "30"], env),
        env=env,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 10
        # systemd-run's own command line names sleep too. Wait for it to become sleep,
        # which it runs by its full path.
        program = Path(f"/proc/{proc.pid}/cmdline")
        while Path(program.read_text().split("\0")[0]).name != "sleep":
            assert time.monotonic() < deadline, "systemd-run never started the worker"
            time.sleep(0.05)
        assert native.identity(proc.pid), "the worker lost its session"
        cgroup = Path(f"/proc/{proc.pid}/cgroup").read_text()
        assert "/mindcluster-worker-qwen3_small_1-0123456789abcdef-" in cgroup, cgroup
        assert cgroup.strip().endswith(".scope"), cgroup
    finally:
        proc.terminate()
        proc.wait(timeout=10)
else:
    print("No systemd user manager: skipped the real scope check")

shutil.rmtree(root)
print("worker scopes ok")
