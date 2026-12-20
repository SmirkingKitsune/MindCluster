"""Run the standalone test on two compatible Linux hosts, using SSH only for setup."""

import argparse
import os
import shlex
import shutil
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

# Receive a matching executable and NCCL library in a private ephemeral directory.
# Read the fixed-size files unbuffered so rank one's stdin begins at the unique ID.
REMOTE = """
import os, sys, subprocess, tempfile
with tempfile.TemporaryDirectory(prefix="mc-nccl-") as path:
    for name, size in zip(("nccl_smoke", "libnccl.so.2"), sys.argv[1:3]):
        with open(os.path.join(path, name),"xb") as f:
            left=int(size)
            while left:
                buf=os.read(0,min(left,1024*1024))
                if not buf:
                    raise SystemExit("Incomplete NCCL staging")
                f.write(buf)
                left-=len(buf)
    binary=os.path.join(path,"nccl_smoke")
    os.chmod(binary,0o700)
    os.environ["LD_LIBRARY_PATH"]=path+":"+os.environ.get("LD_LIBRARY_PATH","/usr/local/cuda/lib64")
    print("ready",flush=True)
    sys.exit(subprocess.call(["timeout","-k","5",sys.argv[3],binary,"1"]))
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="SSH host or user@host")
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--local-if", required=True, help="Rank 0 bootstrap NIC")
    parser.add_argument("--remote-if", required=True, help="Rank 1 bootstrap NIC")
    parser.add_argument("--transport", choices=("Socket", "IB", "Auto"), required=True)
    parser.add_argument(
        "--hca", help="Comma-separated RDMA adapters, identical on both hosts"
    )
    parser.add_argument("--gid-index", type=int)
    parser.add_argument(
        "--binary", type=Path, default=Path("build/nccl-test/nccl_smoke")
    )
    parser.add_argument(
        "--library",
        type=Path,
        default=Path("build/nccl-test/nvidia/nccl/lib/libnccl.so.2"),
    )
    parser.add_argument("--logs", type=Path, default=Path("build/nccl-test"))
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    if args.host.startswith("-") or args.timeout <= 0:
        parser.error("Invalid host or timeout")
    args.logs.mkdir(parents=True, exist_ok=True)
    settings = {
        "NCCL_DEBUG": "INFO",
        "NCCL_DEBUG_SUBSYS": "INIT,NET,BOOTSTRAP",
        "NCCL_SOCKET_FAMILY": "AF_INET",
    }
    if args.transport != "Auto":
        settings["NCCL_NET"] = args.transport
    if args.hca:
        settings["NCCL_IB_HCA"] = "=" + args.hca
    if args.gid_index is not None:
        settings["NCCL_IB_GID_INDEX"] = str(args.gid_index)
    ssh = [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "StrictHostKeyChecking=yes",
    ]
    if args.identity:
        ssh.extend(["-o", "IdentitiesOnly=yes", "-i", str(args.identity)])
    files = [args.binary.resolve(), args.library.resolve()]
    remote = [
        "env",
        "-u",
        "NCCL_NET",
        "-u",
        "NCCL_IB_GID_INDEX",
        "-u",
        "NCCL_IB_HCA",
        *[f"{k}={v}" for k, v in settings.items()],
        "NCCL_SOCKET_IFNAME==" + args.remote_if,
        "python3",
        "-c",
        REMOTE,
        *(str(f.stat().st_size) for f in files),
        str(args.timeout),
    ]
    logs = [args.logs / f"{args.transport}-rank{i}.log" for i in range(2)]
    with ExitStack() as stack:
        err0, err1 = [stack.enter_context(path.open("wb")) for path in logs]
        peer = stack.enter_context(
            subprocess.Popen(
                [*ssh, args.host, shlex.join(remote)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=err1,
            )
        )
        try:
            for file in files:
                with file.open("rb") as src:
                    shutil.copyfileobj(src, peer.stdin, 1024 * 1024)
            peer.stdin.flush()
            if peer.stdout.readline() != b"ready\n":
                raise SystemExit(f"Peer setup failed. See {logs[1]}")
            env = dict(os.environ)
            for key in ("NCCL_NET", "NCCL_IB_GID_INDEX", "NCCL_IB_HCA"):
                env.pop(key, None)
            env.update(settings)
            env["NCCL_SOCKET_IFNAME"] = "=" + args.local_if
            env["LD_LIBRARY_PATH"] = (
                str(files[1].parent)
                + ":"
                + env.get("LD_LIBRARY_PATH", "/usr/local/cuda/lib64")
            )
            local = stack.enter_context(
                subprocess.Popen(
                    ["timeout", "-k", "5", str(args.timeout), str(files[0]), "0"],
                    stdout=peer.stdin,
                    stderr=err0,
                    env=env,
                )
            )
            peer.stdin.close()
            first = local.wait()
            second = peer.wait()
        except BrokenPipeError:
            raise SystemExit(f"SSH stream closed. See {logs[1]}") from None
    passed = first == second == 0
    for i, path in enumerate(logs):
        lines = path.read_text().splitlines()
        for line in lines:
            if (
                line.startswith(("rank=", "PASS"))
                or "Using network" in line
                or "WARN" in line
            ):
                print(line)
        passed &= f"PASS rank={i} world=2" in lines
    if not passed:
        print(
            f"Rank exits {first}, {second}. See {logs[0]} and {logs[1]}",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
