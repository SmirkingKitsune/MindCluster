"""Exercise native selection, recovery and the CLI with no model download."""

import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import venv
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from common import Node, port, tmp, wait

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import native
import worker

base = Path(tmp.name) / "native-test"
base.mkdir()
spec = {"id": "qa", "gpus": [0], "profile": "qwen3", "port": 30000}
assert worker.backend(spec) == "native"
assert worker.backend(dict(spec, image="legacy")) == "docker"
args = worker.server_args(
    dict(spec, rank=1, nodes=2, rendezvous="node:5000", startup_seconds=1800),
    "/weights",
)
assert args[args.index("--host") + 1] == "127.0.0.1"
assert args[args.index("--tp-size") + 1] == "2"
assert args[args.index("--dist-timeout") + 1] == "1800"
assert "--enable-response-store" not in args
oss = dict(spec, profile="gpt-oss")
with patch.object(worker.platform, "machine", return_value="aarch64"):
    for deployment in (oss, dict(oss, nodes=2, rank=1, rendezvous="node:50100")):
        flags = worker.server_args(deployment, "/weights")
        assert flags[flags.index("--mem-fraction-static") + 1] == "0.91"
        assert flags[flags.index("--max-total-tokens") + 1] == "147456"
        assert "--weight-loader-disable-mmap" in flags
        assert "--weight-loader-drop-cache-after-load" in flags
        loader = json.loads(flags[flags.index("--model-loader-extra-config") + 1])
        assert loader == {"enable_multithread_load": False, "num_threads": 1}
    assert "--weight-loader-disable-mmap" not in worker.server_args(spec, "/weights")
    assert "--weight-loader-disable-mmap" not in worker.server_args(
        oss, "/weights", True
    )
with patch.object(worker.platform, "machine", return_value="x86_64"):
    assert "--weight-loader-disable-mmap" not in worker.server_args(oss, "/weights")
native.server_log(base).write_text(
    "ValueError: insufficient KV memory\n\nReceived sigquit from a child process.\n"
)
assert native.last_error(base) == "ValueError: insufficient KV memory"
native.server_log(base).write_text(
    "Traceback (most recent call last):\n"
    "subprocess.CalledProcessError: Command '['gcc', 'driver.c']' returned 1.\n"
    "[2026-12-24 14:44:34] Received sigquit from a child process.\n"
)
assert native.last_error(base).startswith("subprocess.CalledProcessError: Command")
spark = dict(
    oss, environment={"arch": "aarch64", "version": "1.0.0", "path": "runtimes/test"}
)
with patch.object(native, "detect"), patch.object(native, "run") as compile_kernel:
    native.prepare_kernels(base, dict(spark, profile="qwen3"))
    compile_kernel.assert_not_called()
    native.prepare_kernels(base, spark)
    compile_kernel.assert_called_once()
    command, env, _ = compile_kernel.call_args.args
    assert command[0] == base / "runtimes/test/bin/python"
    assert env["CUDA_VISIBLE_DEVICES"] == "0"
    assert env["MAX_JOBS"] == native.compile_jobs(4)
    compile(command[-1], "<kernel preparation>", "exec")
    # A card with 4-bit experts needs the same kernel.
    native.prepare_kernels(base, dict(spark, profile="card"))
    compile_kernel.assert_called_once()
    native.prepare_kernels(base, dict(spark, profile="card"), True)
    assert compile_kernel.call_count == 2
for free, limit, jobs in [(120, 4, "4"), (26, 20, "3"), (26, 2, "2"), (3, 4, "1")]:
    text = f"MemTotal: 1 kB\nMemAvailable:   {free << 20} kB\n"
    with patch.object(native.Path, "read_text", return_value=text):
        assert native.compile_jobs(limit) == jobs
with patch.object(native.Path, "read_text", side_effect=OSError):
    assert native.compile_jobs(4) == "1"
# SGLang moves FlashInfer's cache when it is imported, and the server imports it
# first. The build must do the same, or the server compiles the kernel again.
kernels = base / "runtimes/kernels"
venv.create(kernels, symlinks=True)
packages = kernels / "lib/python{}.{}/site-packages".format(*sys.version_info[:2])
(packages / "flashinfer/fused_moe").mkdir(parents=True)
(packages / "torch").mkdir()
(packages / "sglang").mkdir()
(packages / "sglang/__init__.py").write_text(
    'import os\nos.environ.setdefault("FLASHINFER_WORKSPACE_BASE", "sglang-cache")\n'
)
(packages / "torch/__init__.py").write_text(
    "class cuda:\n    get_device_capability = staticmethod(lambda: (12, 1))\n"
)
# Like FlashInfer, the fake reads the variable once, when it is imported.
(packages / "flashinfer/__init__.py").write_text(
    'import os\nWORKSPACE = os.environ.get("FLASHINFER_WORKSPACE_BASE")\n'
)
(packages / "flashinfer/fused_moe/__init__.py").write_text("")
(packages / "flashinfer/fused_moe/core.py").write_text(
    "import os\nimport flashinfer\n\n"
    "def get_cutlass_fused_moe_module(arch):\n"
    '    with open(os.environ["MC_TEST_KERNEL"], "w") as record:\n'
    '        record.write(arch + " " + str(flashinfer.WORKSPACE))\n'
)
record = base / "kernel.txt"
built = dict(spark, environment=dict(spark["environment"], path="runtimes/kernels"))
# A cache the operator chose still applies to both.
for chosen in (None, str(base / "shared")):
    with (
        patch.object(native, "detect"),
        patch.dict(os.environ, MC_TEST_KERNEL=str(record)),
    ):
        os.environ.pop("FLASHINFER_WORKSPACE_BASE", None)
        if chosen:
            os.environ["FLASHINFER_WORKSPACE_BASE"] = chosen
        native.prepare_kernels(base, built)
    assert record.read_text() == "121 " + (chosen or "sglang-cache"), record.read_text()
# A toolkit without curand.h would start a model that fails on its first request.
toolkit = base / "toolkit"
for part in ("bin/nvcc", "bin/c++", "include/cuda.h"):
    (toolkit / part).parent.mkdir(parents=True, exist_ok=True)
    (toolkit / part).write_text("#!/bin/sh\necho 'release 13.1'\n")
    (toolkit / part).chmod(0o755)
found = {"CUDA_HOME": str(toolkit), "PATH": os.environ["PATH"]}
try:
    native.detect(dict(found))
except RuntimeError as exc:
    assert str(exc).startswith("CUDA Toolkit incomplete: curand.h"), exc
else:
    raise AssertionError("An incomplete toolkit should be refused")
(toolkit / "include/curand.h").touch()
assert native.detect(dict(found)) == "13.1"

# Debian and Ubuntu leave pip out of Python. uv's wheel is then fetched directly, and
# used only if it matches its recorded hash.
packed = io.BytesIO()
with zipfile.ZipFile(packed, "w") as archive:
    archive.writestr(f"uv-{native.UV_VERSION}.data/scripts/uv", "#!/bin/sh\necho uv\n")
packed = packed.getvalue()
digest = hashlib.sha256(packed).hexdigest()


def pypi(url, timeout):
    if url.endswith("/json"):
        files = [
            {"url": "https://files.example/other", "digests": {"sha256": "0" * 64}},
            {"url": "https://files.example/uv", "digests": {"sha256": listed}},
        ]
        return io.BytesIO(json.dumps({"urls": files}).encode())
    assert url == "https://files.example/uv"
    return io.BytesIO(served)


def bootstrap(folder):
    with (
        patch.object(native.shutil, "which", return_value=None),
        patch.object(native.importlib.util, "find_spec", return_value=None),
        patch.object(native.platform, "machine", return_value="x86_64"),
        patch.dict(native.UV_WHEELS, {"x86_64": digest}),
        patch.object(native.urllib.request, "urlopen", side_effect=pypi) as fetched,
    ):
        found = Path(native.find_uv(base / folder, {}))
        assert native.find_uv(base / folder, {}) == str(found)
        assert fetched.call_count == 2, "a second launch reuses the first download"
        return found


listed, served = digest, packed
found = bootstrap("no-pip")
assert found.read_text().endswith("echo uv\n") and os.access(found, os.X_OK)
for listed, served, expected in (
    (digest, packed + b"x", "doesn't match its recorded hash"),
    ("1" * 64, packed, "Couldn't download uv"),
):
    try:
        bootstrap("refused")
    except RuntimeError as exc:
        assert expected in str(exc) and "Install uv on PATH" in str(exc), exc
    else:
        raise AssertionError("An unexpected uv download should be refused")
    assert not list((base / "refused/runtimes").iterdir())

# Docker counts only if this account can use it.
for failure, works in (
    (None, True),
    (subprocess.CalledProcessError(1, "docker"), False),
    (subprocess.TimeoutExpired("docker", 3), False),
):
    with (
        patch.object(worker.shutil, "which", return_value="/usr/bin/docker"),
        patch.object(worker, "command", side_effect=failure, return_value="29.0"),
    ):
        assert worker.docker_works() is works
with patch.object(worker.shutil, "which", return_value=None):
    assert worker.docker_works() is False

with (
    patch.object(native, "detect", return_value="13.0"),
    patch.object(native, "probe") as probe,
    patch.object(native, "install") as install,
):
    install.side_effect = [
        RuntimeError(
            "SGLang wheel installation failed: sglang==1.0.0 has no wheels with a matching Python ABI tag"
        ),
        {"version": "1.0.0", "method": "source"},
    ]
    info = native.prepare(base, spec)
    assert info["method"] == "source"
    assert native.prepare(base, spec) == info
    assert install.call_count == 2 and probe.call_count == 1
    install.side_effect = RuntimeError("Network error")
    try:
        native.prepare(base, dict(spec, sglang_version="2.0.0"))
    except RuntimeError as exc:
        assert "Network error" in str(exc) and install.call_count == 3
    else:
        raise AssertionError("Network failure should not trigger a source build")
    assert (base / info["path"] / "ready.json").exists()

with (
    patch.object(native, "run", return_value="sglang==1.0.0") as run,
    patch.object(native, "source_tree", return_value="b" * 40),
    patch.object(native, "find_uv", return_value="uv"),
    patch.object(native, "probe"),
):
    meta = native.install(base, base, "1.0.0", "source", {})
    assert meta["commit"] == "b" * 40
    assert any(base / "source/python" in x.args[0] for x in run.call_args_list)

# Every peer must install the same packages for a release. The validated platform gets
# an exact lock. Every release with a known index time resolves as of that time.
cutoff = native.RESOLVED["1.0.0"]
shipped = native.LOCKS / "sglang-1.0.0-aarch64-cuda13.txt"
edition = hashlib.sha256(shipped.read_bytes()).hexdigest()
with patch.object(native.platform, "machine", return_value="aarch64"):
    assert native.policy("1.0.0", "sglang", "13.0") == {
        "lock": "sglang-1.0.0-aarch64-cuda13",
        "lock_sha256": edition,
        "resolved_before": cutoff,
        "torch_index": None,
        "left_out": None,
        "extras": None,
    }
    assert native.policy("1.0.0", "sglang", "12.8")["lock"] is None
    assert native.policy("1.0.0", "diffusion", "13.0") == {
        "lock": None,
        "lock_sha256": None,
        "resolved_before": cutoff,
        "torch_index": None,
        "left_out": None,
        "extras": None,
    }
    # pynini has x86_64 wheels only. Elsewhere it would compile against OpenFst.
    assert native.policy("0.3.0", "omni", "13.0") == {
        "lock": None,
        "lock_sha256": None,
        "resolved_before": None,
        "torch_index": None,
        "left_out": ["pynini"],
        "extras": ["fishaudio"],
    }
    # 1.0.1's kernels need PyTorch's CUDA 13.4 build, which PyPI doesn't have. It has no
    # lock until it has been validated.
    for variant in ("sglang", "diffusion"):
        newer = native.policy("1.0.1", variant, "13.0")
        assert newer["torch_index"] == "https://download.pytorch.org/whl/cu134"
        assert newer["resolved_before"] and newer["lock"] is None
    assert native.policy("1.0.2", "sglang", "13.0")["resolved_before"] is None
with patch.object(native.platform, "machine", return_value="x86_64"):
    assert native.policy("1.0.0", "sglang", "13.1") == {
        "lock": None,
        "lock_sha256": None,
        "resolved_before": cutoff,
        "torch_index": None,
        "left_out": None,
        "extras": None,
    }
    assert native.policy("0.3.0", "omni", "13.0")["left_out"] is None
# A shipped lock pins every package exactly, once.
for lock in native.LOCKS.glob("*.txt"):
    variant, version, arch, cuda = lock.stem.split("-")
    lines = [
        line
        for line in lock.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]
    pinned = native.pins(lock.read_text())
    assert len(pinned) == len(lines) and all(pinned.values()), lock
    assert pinned["sglang"] == version and "torch" in pinned, lock
# 1.0.0's lock holds stable releases only. nvidia-cuda-nvcc 13.5.79, which PyPI yanked
# because its commands shadow the system CUDA Toolkit, stays out.
validated = native.pins(shipped.read_text())
assert validated["torch"] == "2.14.1" and validated["flashinfer-python"] == "0.7.4"
assert all(re.fullmatch(r"\d+(\.\d+)*(\.post\d+)?", v) for v in validated.values())
assert validated["nvidia-cuda-nvcc"] != "13.5.79"


def frozen(packages):
    return lambda args, env, step, timeout=3600: (
        packages if step == "Dependency inventory" else ""
    )


with (
    patch.object(native, "find_uv", return_value="uv"),
    patch.object(native, "source_tree", return_value="b" * 40),
    patch.object(native, "probe"),
):
    lock = "sglang-1.0.0-aarch64-cuda13"
    exact = "sglang==1.0.0\ntorch==2.14.1\nFlashinfer_Python==0.7.4"
    with patch.object(native, "run", side_effect=frozen(exact)) as run:
        native.install(base, base, "1.0.0", "wheel", {}, "sglang", lock, cutoff)
    command = next(c.args[0] for c in run.call_args_list if "install" in c.args[0])
    assert "--prerelease" not in command
    assert command[command.index("--exclude-newer") + 1] == cutoff
    assert command[command.index("--constraint") + 1] == native.LOCKS / (lock + ".txt")
    # A source build records SGLang as a path, which the probe has already checked.
    local = "sglang @ file:///src/python\ntorch==2.14.1"
    with patch.object(native, "run", side_effect=frozen(local)):
        native.install(base, base, "1.0.0", "source", {}, "sglang", lock, cutoff)
    for packages, problem in (
        (exact.replace("2.14.1", "2.15.0"), "torch is 2.15.0, the lock has 2.14.1"),
        (exact + "\nextra==1.0", "extra 1.0 is not in the lock"),
    ):
        with patch.object(native, "run", side_effect=frozen(packages)):
            try:
                native.install(base, base, "1.0.0", "wheel", {}, "sglang", lock)
            except RuntimeError as exc:
                assert problem in str(exc), exc
            else:
                raise AssertionError("An install outside the lock must fail")
    # Without a lock or index time, uv resolves as before, but without prereleases.
    with patch.object(native, "run", side_effect=frozen("sglang==1.0.2")) as run:
        native.install(base, base, "1.0.2", "wheel", {})
    command = next(c.args[0] for c in run.call_args_list if "install" in c.args[0])
    assert command[-1] == "sglang==1.0.2"
    assert not {"--prerelease", "--exclude-newer", "--constraint", "--excludes"} & set(
        command
    )
    # 1.0.1 takes PyTorch's packages, and only those, from PyTorch's index.
    for variant, package in (("sglang", "sglang"), ("diffusion", "sglang[diffusion]")):
        with patch.object(native, "run", side_effect=frozen("sglang==1.0.1")) as run:
            native.install(base, base, "1.0.1", "wheel", {}, variant)
        command = next(c.args[0] for c in run.call_args_list if "install" in c.args[0])
        project = tomllib.loads(
            Path(command[command.index("--requirements") + 1]).read_text()
        )
        torch = {"torch==2.15.0", "torchvision==0.29.2", "torchaudio==2.11.1"}
        assert set(project["project"]["dependencies"]) == torch | {package + "==1.0.1"}
        (index,) = project["tool"]["uv"]["index"]
        assert index["explicit"] and index["url"].endswith("/cu134")
        assert set(project["tool"]["uv"]["sources"]) == {
            "torch",
            "torchvision",
            "torchaudio",
        }
        assert ("--only-binary" in command) == (variant == "sglang")
    # A left-out package stays out of resolution, through a listing in the environment.
    # An extra is added afterwards, keeping the packages it would conflict on at the
    # versions the plain install chose.
    omni = "sglang-omni==0.3.0\nprotobuf==7.37.1"
    with patch.object(native, "run", side_effect=frozen(omni)) as run:
        native.install(
            base,
            base,
            "0.3.0",
            "wheel",
            {},
            "omni",
            None,
            None,
            ["pynini"],
            ["fishaudio"],
        )
    plain, grouped = [c.args[0] for c in run.call_args_list if "install" in c.args[0]]
    assert plain[plain.index("--excludes") + 1].read_text() == "pynini\n"
    assert "sglang-omni==0.3.0" in plain and "--overrides" not in plain
    assert grouped[grouped.index("--overrides") + 1].read_text() == "protobuf==7.37.1\n"
    assert "--excludes" in grouped and grouped[-1] == "sglang-omni[fishaudio]==0.3.0"
    with patch.object(native, "run", side_effect=frozen(omni)) as run:
        native.install(base, base, "0.3.0", "wheel", {}, "omni")
    assert sum("install" in c.args[0] for c in run.call_args_list) == 1

# An environment installed before the lock, under another one or from an earlier
# edition of it isn't reused.
policy_base = base / "policy"
with (
    patch.object(native.platform, "machine", return_value="aarch64"),
    patch.object(native, "detect", return_value="13.0"),
    patch.object(native, "probe") as probe,
    patch.object(
        native, "install", return_value={"version": "1.0.0", "method": "wheel"}
    ),
):
    family = policy_base / "runtimes/aarch64-cuda13.0-py312/1.0.0"
    family.mkdir(parents=True)
    for name, record in (
        ("wheel-1", {}),
        ("wheel-2", {"lock": None, "resolved_before": cutoff}),
        (
            "wheel-3",
            {
                "lock": "sglang-1.0.0-aarch64-cuda13",
                "lock_sha256": "0" * 64,
                "resolved_before": cutoff,
            },
        ),
    ):
        (family / name).mkdir()
        native.write_record(
            family / name / "ready.json",
            {"version": "1.0.0", "method": "wheel", **record},
        )
    locked = native.prepare(policy_base, dict(spec, install="wheel"))
    assert locked["lock"] == "sglang-1.0.0-aarch64-cuda13"
    assert locked["lock_sha256"] == edition and locked["resolved_before"] == cutoff
    recorded = json.loads((policy_base / locked["path"] / "ready.json").read_text())
    assert recorded == locked and probe.call_count == 0
    assert native.prepare(policy_base, dict(spec, install="wheel")) == locked
    assert probe.call_count == 1

# Two installs of the same release run one after the other, and the second uses the
# environment of the first: an update can still run when a deployment starts.
shared_base = base / "shared"


def slowly(_base, root, version, method, _env, *_rules):
    time.sleep(0.3)
    return {"version": version, "method": method, "path": str(root.relative_to(_base))}


with (
    patch.object(native, "detect", return_value="13.0"),
    patch.object(native, "probe"),
    patch.object(native, "install", side_effect=slowly) as built,
    ThreadPoolExecutor(2) as pool,
):
    wanted = dict(spec, sglang_version="1.0.1", install="wheel")
    first, second = pool.map(lambda _: native.prepare(shared_base, wanted), range(2))
    assert first == second and built.call_count == 1

# Never signal a process when its recorded identity is stale.
native.write_record(
    base / "process.json", {"pid": os.getpid(), "identity": ["stale", "0"]}
)
with patch.object(native.os, "killpg") as kill, patch.object(native.os, "kill") as term:
    native.stop(base)
    kill.assert_not_called()
    term.assert_not_called()

# Give the supervisor a chance to shut down its own children before escalation.
native.write_record(base / "process.json", {"pid": 1234})
with (
    patch.object(native, "running", side_effect=[True, True, False, False, False]),
    patch.object(native.os, "killpg") as kill,
    patch.object(native.os, "kill") as term,
):
    native.stop(base)
    term.assert_called_once_with(1234, native.signal.SIGTERM)
    kill.assert_not_called()

small = worker.server_args(dict(spec, profile="qwen3-small"), "/weights")
assert worker.PROFILES["qwen3-small"]["repo"] == "Qwen/Qwen3-0.6B"
assert small[small.index("--max-running-requests") + 1] == "8"
assert small[small.index("--max-total-tokens") + 1] == "32768"
assert "--enable-cache-report" in small and "--enable-response-store" not in small

# Optional offline integration. Use real uv and a preseeded managed Python.
if not os.getenv("MC_TEST_UV_PYTHON"):
    print("Set MC_TEST_UV_PYTHON for the real uv integration.")
    sys.exit(0)
assert shutil.which("uv")
# 1.0.3 stands for a release without a lock, index time or PyTorch of its own.
wheels = base / "wheels"
wheels.mkdir()
for version in ["1.0.0", "1.0.3"]:
    dist = "sglang-" + version + ".dist-info/"
    files = {
        dist + "METADATA": f"Metadata-Version: 2.1\nName: sglang\nVersion: {version}\n",
        dist
        + "WHEEL": "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        "torch/__init__.py": "class cuda:\n    is_available=lambda: True\n    device_count=lambda: 1\n",
        "sglang/__init__.py": "",
        "sglang/srt/entrypoints/openai/serving_responses.py": "OpenAIServingResponses=object\n",
        "sglang/launch_server.py": """import os,sys
from http.server import BaseHTTPRequestHandler,HTTPServer
assert os.environ["CUDA_VISIBLE_DEVICES"]=="0"
assert os.environ["HF_HUB_OFFLINE"]=="1"
assert "HF_TOKEN" not in os.environ
assert "MC_WORKER_KEY" not in os.environ
key=sys.argv[sys.argv.index('--api-key')+1]
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        ok=self.path.startswith('/health') or self.headers.get('Authorization')=='Bearer '+key
        self.send_response(200 if ok else 401)
        self.end_headers()
        self.wfile.write(b'{}')
HTTPServer(('127.0.0.1',int(sys.argv[sys.argv.index('--port')+1])),Handler).serve_forever()
""",
    }
    files[dist + "RECORD"] = "".join(k + ",,\n" for k in [*files, dist + "RECORD"])
    with zipfile.ZipFile(
        wheels / ("sglang-" + version + "-py3-none-any.whl"), "w"
    ) as archive:
        for name, contents in files.items():
            archive.writestr(name, contents)


def fixture(name, version, contents, requires=()):
    dist = f"{name}-{version}.dist-info/"
    contents = dict(contents)
    contents[dist + "METADATA"] = (
        f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n"
        + "".join(f"Requires-Dist: {r}\n" for r in requires)
    )
    contents[dist + "WHEEL"] = (
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    )
    contents[dist + "RECORD"] = "".join(
        k + ",,\n" for k in [*contents, dist + "RECORD"]
    )
    with zipfile.ZipFile(wheels / f"{name}-{version}-py3-none-any.whl", "w") as archive:
        for path, data in contents.items():
            archive.writestr(path, data)


# SGLang 1.0.2 needs dep, whose newest release is a prerelease.
for version in ["1.0", "2.0", "2.1rc1"]:
    fixture("dep", version, {"dep/__init__.py": ""})
fixture(
    "sglang",
    "1.0.2",
    {k: v for k, v in files.items() if not k.startswith("sglang-1.0.3.dist-info/")},
    ["dep"],
)

(base / "bin").mkdir()
(base / "include").mkdir()
for header in ("cuda.h", "curand.h"):
    (base / "include" / header).touch()
for name, output in [("nvidia-smi", "0, Test, 123, 123, 0"), ("nvcc", "release 13.0")]:
    binary = base / "bin" / name
    binary.write_text("#!/bin/sh\necho '" + output + "'\n")
    binary.chmod(0o700)
os.environ.update(
    UV_NO_INDEX="1",
    UV_OFFLINE="1",
    UV_FIND_LINKS=str(wheels),
    CUDA_HOME=str(base),
    PATH=str(base / "bin") + ":" + os.environ["PATH"],
    HF_TOKEN="test",
)
n = Node()
runtime = n.root / "runtimes"
runtime.mkdir()
(runtime / "python").symlink_to(
    Path(os.environ["MC_TEST_UV_PYTHON"]).resolve(), target_is_directory=True
)


# Exercise uv's build path with a tiny PEP 517 project in place of the upstream checkout.
def fixture_source(path, version, env):
    project = path / "python"
    project.mkdir(parents=True)
    (project / "pyproject.toml").write_text(
        '[build-system]\nrequires=[]\nbuild-backend="fixture"\nbackend-path=["."]\n'
    )
    (project / "fixture.py").write_text(
        "import zipfile,os\nfiles="
        + repr(files)
        + """
def build_wheel(wheel_directory,config_settings=None,metadata_directory=None):
    filename="sglang-1.0.3-py3-none-any.whl"
    with zipfile.ZipFile(os.path.join(wheel_directory,filename),"w") as archive:
        for name,data in files.items():
            archive.writestr(name,data)
    return filename
"""
    )
    return "b" * 40


with patch.object(native, "source_tree", side_effect=fixture_source):
    built = native.prepare(n.root, dict(spec, sglang_version="1.0.3", install="source"))
    assert built["commit"] == "b" * 40 and built["method"] == "source"

# Without a lock, a newer prerelease stays out. A lock installs its own versions, and an
# environment from before the lock, or from an earlier edition of it, isn't reused. A
# package outside the lock stops the install, and the candidate gets no ready marker.
locks = n.root / "locks"
locks.mkdir()
latest = dict(spec, sglang_version="1.0.2", install="wheel")


def installed(info):
    return native.pins((n.root / info["path"] / "requirements.txt").read_text())


with patch.object(native, "LOCKS", locks):
    free = native.prepare(n.root, latest)
    assert installed(free)["dep"] == "2.0" and free["lock"] is None
    lock = f"sglang-1.0.2-{native.platform.machine()}-cuda13"
    (locks / (lock + ".txt")).write_text("sglang==1.0.2\ndep==1.0\n")
    pinned = native.prepare(n.root, latest)
    assert installed(pinned)["dep"] == "1.0" and pinned["lock"] == lock
    assert pinned["path"] != free["path"]
    (locks / (lock + ".txt")).write_text("sglang==1.0.2\ndep==2.0\n")
    edited = native.prepare(n.root, latest)
    assert installed(edited)["dep"] == "2.0" and edited["path"] != pinned["path"]
    assert edited["lock_sha256"] != pinned["lock_sha256"]
    for info in (pinned, edited):
        (n.root / info["path"] / "ready.json").unlink()
    (locks / (lock + ".txt")).write_text("sglang==1.0.2\n")
    try:
        native.prepare(n.root, latest)
    except RuntimeError as exc:
        assert "dep 2.0 is not in the lock" in str(exc), exc
    else:
        raise AssertionError("A package outside the lock must stop the install")
    ready = list((n.root / free["path"]).parent.glob("*/ready.json"))
    assert ready == [n.root / free["path"] / "ready.json"], ready
print("Locks pin real uv installs, and prereleases stay out without one")

folder = n.root / "models" / "qa"


def status():
    return n.admin("status")["peers"][n.id]["workers"]["qa"]


def until(state):
    def done():
        s = status()
        if s.get("error"):
            raise RuntimeError(s["error"])
        return s["state"] == state

    wait(done, timeout=20)
    if state == "ready":
        guarded()


def guarded():
    """The worker refuses requests without its key, which no command line shows."""
    key = json.loads((n.root / "workers.json").read_text())["qa"]["key"]
    url = f"http://127.0.0.1:{spec['port']}/v1/models"
    try:
        urllib.request.urlopen(url, timeout=5)
    except urllib.error.HTTPError as error:
        assert error.code == 401, error.code
    else:
        raise AssertionError("The worker answered without its key")
    keyed = urllib.request.Request(url, headers={"Authorization": "Bearer " + key})
    assert urllib.request.urlopen(keyed, timeout=5).status == 200
    for cmdline in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            assert key.encode() not in cmdline.read_bytes(), cmdline
        except OSError:
            pass


def deploy(version):
    imported = n.root / "imports" / "qa"
    (imported / "weights").mkdir(parents=True)
    (imported / "manifest.json").write_text(
        json.dumps({"repo": "Qwen/Qwen3-8B", "revision": "a" * 40, "files": {}})
    )
    n.admin(
        "worker",
        {**spec, "action": "deploy", "sglang_version": version, "import": True},
    )
    until("ready")


spec["port"] = port()
try:
    n.admin(
        "worker",
        {**spec, "action": "deploy", "runtime": "native", "image": "x"},
        status=400,
    )
    deploy("1.0.0")
    original = status()["environment"]
    assert original["method"] == "wheel" and native.running(folder)
    assert original["resolved_before"] == native.RESOLVED["1.0.0"]
    n.stop()
    n.start()
    until("ready")
    deploy("1.0.3")
    assert status()["environment"] == built
    n.admin("worker", {"id": "qa", "action": "rollback"})
    until("ready")
    assert status()["environment"] == original
    # Force the candidate to miss readiness. The restored worker must accept
    # requests again even though it was drained before the attempted upgrade.
    n.admin("worker", {"id": "qa", "action": "drain"})
    imported = n.root / "imports" / "qa"
    shutil.copytree(folder / "weights", imported / "weights")
    shutil.copyfile(folder / "manifest.json", imported / "manifest.json")
    n.admin(
        "worker",
        {
            **spec,
            "action": "deploy",
            "sglang_version": "1.0.3",
            "import": True,
            "startup_seconds": 0,
        },
    )
    wait(lambda: status().get("error"), timeout=20)
    recovered = status()
    assert recovered["state"] == "ready" and recovered["environment"] == original
    guarded()
    assert "readiness timeout" in recovered["error"] and native.running(folder)
    n.admin("worker", {"id": "qa", "action": "stop"})
    until("stopped")
    assert not native.running(folder)
    n.admin("worker", {"id": "qa", "action": "start"})
    until("ready")
    assert native.running(folder)
finally:
    n.stop()
    if folder.exists():
        native.stop(folder)
print("Real uv offline provisioning, restart and rollback passed")
