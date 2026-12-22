"""Node-local, versioned SGLang environments and Linux process ownership."""

import base64
import contextlib
import ctypes
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

VERSION = "1.0.0"
UV_VERSION = "0.13.15"
REPOSITORY = "https://github.com/sgl-project/sglang.git"
RELEASES = {"1.0.0": "168f85b3a1d85935da845cef2dd7fdd777329db1"}
# Each SGLang release resolves its dependencies against the package index as it stood
# at this time, so peers that install it at different times get the same versions.
# 1.0.0's is the time of the install that ran its GPT-OSS validation.
RESOLVED = {"1.0.0": "2026-12-16T07:31:37Z"}
# Exact package sets, named variant-version-arch-cudaMAJOR.txt, for the releases and
# platforms that were validated.
LOCKS = Path(__file__).resolve().parent / "locks"
# Optional dependency groups of an engine's package that its install adds, each with
# the packages it keeps at the versions the plain install chose.
# SGLang-Omni's fishaudio group holds the DAC codec that Fish Audio's Drama 3 and
# S2 Pro load. Its descript-audiotools 0.7.2 caps protobuf below 3.20, under SGLang
# 1.0.0's protobuf>=6.33.5, so the group can't resolve as published. audiotools
# reaches protobuf only through tensorboard, which accepts current releases.
EXTRAS = {"omni": {"fishaudio": ["protobuf"]}}


def left_out(variant):
    """Optional packages this variant's install leaves out on this machine, because
    they have no wheel for it and build only against libraries the host lacks.

    SGLang-Omni needs pynini through nemo-text-processing and dots.tts. pynini
    publishes x86_64 wheels only and otherwise compiles against OpenFst. Without it,
    Zonos2 and Ming-Omni skip text normalization, as upstream intends for hosts
    without the wheel, and dots.tts models can't load."""
    if variant == "omni" and platform.machine() != "x86_64":
        return ["pynini"]
    return None


class Stopped(RuntimeError):
    """The daemon that started this job exited."""

    def __init__(self):
        super().__init__("Stopped because the daemon exited")


_stop = {"requested": False, "shield": 0, "group": False, "parent": None}


def _stopping(signum, frame):
    if _stop["requested"]:
        return
    _stop["requested"] = True
    if _stop["shield"]:
        return
    # End the downloads, installs and builds this job is running. Model servers
    # run in sessions of their own; the job's cleanup stops one it started.
    if _stop["group"]:
        os.killpg(0, signal.SIGTERM)
    raise Stopped()


def tether():
    """Stop this job when the daemon that started it exits, however it exits.

    The kernel sends SIGTERM when the parent dies. The job then unwinds through
    its usual failure handling, so partial installs are removed and a partial
    download resumes on the next deployment."""
    parent = _stop["parent"] = os.getppid()
    with contextlib.suppress(OSError):
        os.setpgid(0, 0)
        _stop["group"] = True
    signal.signal(signal.SIGTERM, _stopping)
    with contextlib.suppress(OSError, AttributeError):
        ctypes.CDLL(None, use_errno=True).prctl(
            1, int(signal.SIGTERM)
        )  # PR_SET_PDEATHSIG
    if os.getppid() != parent:
        _stopping(signal.SIGTERM, None)


def orphaned():
    """Whether the daemon that started this job has exited."""
    return _stop["parent"] is not None and os.getppid() != _stop["parent"]


def stopped():
    """Raise if the daemon exited. Called before each step that takes time."""
    if _stop["requested"]:
        raise Stopped()


@contextlib.contextmanager
def shielded():
    """Let a step that must not be cut short finish. The next check stops the job."""
    _stop["shield"] += 1
    try:
        yield
    finally:
        _stop["shield"] -= 1


def write_record(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(data, f)
    os.replace(f.name, path)


def environment(base):
    env = os.environ.copy()
    for k in (
        "PYTHONPATH",
        "PYTHONHOME",
        "VIRTUAL_ENV",
        "HF_TOKEN",
        "HUGGING_FACE_HUB_TOKEN",
    ):
        env.pop(k, None)
    env.update(
        UV_PYTHON_INSTALL_DIR=str(base / "runtimes/python"),
        UV_CACHE_DIR=str(base / "runtimes/cache"),
        PYTHONNOUSERSITE="1",
        UV_NO_PROGRESS="1",
        HF_HUB_DISABLE_TELEMETRY="1",
    )
    return env


def run(args, env, step, timeout=3600):
    stopped()
    try:
        completed = subprocess.run(
            args,
            check=False,
            env=env,
            timeout=timeout,
            text=True,
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
    except subprocess.TimeoutExpired as e:
        raise RuntimeError(f"{step} timed out") from e
    except OSError as e:
        raise RuntimeError(f"{step}: cannot run {Path(args[0]).name}") from e
    if completed.returncode:
        detail = re.sub(r"https?://\S+", "[url]", completed.stderr.strip())
        raise RuntimeError(f"{step} failed: {detail[-900:] or completed.returncode}")
    return completed.stdout.strip()


def find_uv(base, env):
    installed = shutil.which("uv")
    if installed:
        return installed
    tools = base / "runtimes" / ("uv-" + UV_VERSION)
    uv = tools / "bin/uv"
    if not uv.is_file():
        tools.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=tools.parent) as temp:
            target = Path(temp) / "tool"
            run(
                [
                    sys.executable,
                    "-m",
                    "pip",
                    "install",
                    "--only-binary=:all:",
                    "--no-deps",
                    "--target",
                    target,
                    f"uv=={UV_VERSION}",
                ],
                env,
                "uv bootstrap (install uv on PATH or make python3 -m pip available)",
            )
            target.rename(tools)
    return str(uv)


def detect(env):
    nvcc = shutil.which("nvcc", path=env["PATH"])
    root = Path(
        env.get("CUDA_HOME")
        or (Path(nvcc).resolve().parents[1] if nvcc else "/usr/local/cuda")
    )
    if not (root / "include/cuda.h").exists() or not (root / "bin/nvcc").exists():
        raise RuntimeError(
            "CUDA Toolkit missing. Set CUDA_HOME to the toolkit containing nvcc and cuda.h."
        )
    env["CUDA_HOME"] = str(root)
    env["PATH"] = str(root / "bin") + os.pathsep + env["PATH"]
    version = re.search(
        r"release (\d+\.\d+)", run(["nvcc", "--version"], env, "CUDA detection")
    )
    if not version or not version[1].startswith("13."):
        raise RuntimeError("This native runtime requires the CUDA 13 Toolkit")
    if not shutil.which("c++", path=env["PATH"]):
        raise RuntimeError("Install a C++ compiler for JIT kernels")
    return version[1]


def source_tree(path, version, env):
    for binary in ("git", "cargo", "rustc"):
        if not shutil.which(binary, path=env["PATH"]):
            raise RuntimeError(f"SGLang source build requires {binary}")
    run(
        [
            "git",
            "clone",
            "--depth=1",
            "--branch",
            "v" + version,
            "--recurse-submodules",
            "--shallow-submodules",
            REPOSITORY,
            path,
        ],
        env,
        "SGLang source checkout",
    )
    commit = run(["git", "-C", path, "rev-parse", "HEAD"], env, "Source identification")
    if not re.fullmatch("[a-f0-9]{40}", commit) or commit != RELEASES.get(
        version, commit
    ):
        raise RuntimeError("Unexpected SGLang release commit")
    return commit


def probe(root, version, env, variant="sglang"):
    program = """
import importlib.metadata as md, torch, sys, pathlib, sysconfig
if sys.argv[3] == "omni":
    import sglang_omni.cli
    import dac  # Fish Audio's codec, from the fishaudio extra
elif sys.argv[3] == "diffusion":
    import sglang.multimodal_gen
else:
    from sglang.srt.entrypoints.openai.serving_responses import OpenAIServingResponses
package = "sglang-omni" if sys.argv[3] == "omni" else "sglang"
assert md.version(package).split('+')[0] == sys.argv[1], 'Unexpected runtime version'
assert (pathlib.Path(sysconfig.get_path('include'))/'Python.h').exists(), 'Missing Python headers'
assert torch.cuda.is_available(), 'PyTorch cannot access CUDA'
assert torch.cuda.device_count() == int(sys.argv[2]), 'Unexpected number of visible GPUs'
"""
    run(
        [
            root / "bin/python",
            "-I",
            "-c",
            program,
            version,
            str(len(env["CUDA_VISIBLE_DEVICES"].split(","))),
            variant,
        ],
        env,
        "Runtime validation",
        180,
    )


def policy(version, variant, cuda):
    """The lock, index time, left-out packages and extras of an install of this
    release on this host."""
    name = f"{variant}-{version}-{platform.machine()}-cuda{cuda.split('.')[0]}"
    path = LOCKS / (name + ".txt")
    lock = digest = None
    if path.is_file():
        # The digest tells an environment installed from an earlier edition of this
        # lock apart, so peers replace it rather than keep different packages.
        lock, digest = name, hashlib.sha256(path.read_bytes()).hexdigest()
    # RESOLVED is keyed by SGLang release. Omni versions number sglang-omni instead.
    resolved = None if variant == "omni" else RESOLVED.get(version)
    return {
        "lock": lock,
        "lock_sha256": digest,
        "resolved_before": resolved,
        "left_out": left_out(variant),
        "extras": sorted(EXTRAS.get(variant, {})) or None,
    }


def pins(text):
    """Maps each listed package to its version, or to None for a build from a path."""
    found = {}
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        name, pinned, version = line.partition("==")
        if not pinned:
            name, version = line.split("@", 1)[0], None
        name = re.sub(r"[-_.]+", "-", name.strip()).lower()
        found[name] = version and version.strip()
    return found


def check_lock(frozen, lock):
    """Every installed package must be in the lock at the locked version."""
    expected, problems = pins(lock), []
    for name, version in sorted(pins(frozen).items()):
        # The probe checks SGLang's version. A source build records a path instead.
        if name == "sglang":
            continue
        if name not in expected:
            problems.append(f"{name} {version} is not in the lock")
        elif expected[name] != version:
            problems.append(f"{name} is {version}, the lock has {expected[name]}")
    if problems:
        raise RuntimeError(
            "Installed packages differ from the lock: " + "; ".join(problems)
        )


def install(
    base,
    root,
    version,
    method,
    env,
    variant="sglang",
    lock=None,
    resolved=None,
    excluded=None,
    extras=None,
):
    uv = [find_uv(base, env), "--no-config"]
    freeze = uv + ["pip", "freeze", "--python", root / "bin/python"]
    run(
        uv + ["venv", "--managed-python", "--python", "3.12", root],
        env,
        "Python environment",
    )
    # A prerelease is installed only when a requirement names one, as SGLang releases
    # sometimes do for FlashInfer, or when a package has no other release.
    pip = uv + ["pip", "install", "--python", root / "bin/python"]
    if resolved:
        pip += ["--exclude-newer", resolved]
    if lock:
        pip += ["--constraint", LOCKS / (lock + ".txt")]
    if excluded:
        listing = root / "excluded.txt"
        listing.write_text("".join(name + "\n" for name in excluded))
        pip += ["--excludes", listing]
    commit = None
    if variant != "sglang":
        package = "sglang-omni" if variant == "omni" else "sglang[diffusion]"
        run(pip + [package + "==" + version], env, package + " installation")
        if extras:
            installed = pins(run(freeze, env, "Dependency inventory"))
            held = root / "held.txt"
            held.write_text(
                "".join(
                    f"{name}=={installed[name]}\n"
                    for extra in extras
                    for name in EXTRAS[variant][extra]
                    if installed.get(name)
                )
            )
            grouped = f"{package}[{','.join(extras)}]"
            run(
                pip + ["--overrides", held, grouped + "==" + version],
                env,
                grouped + " installation",
            )
    elif method == "wheel":
        run(
            pip + ["--only-binary", "sglang", "sglang==" + version],
            env,
            "SGLang wheel installation",
        )
    else:
        checkout = root / "source"
        commit = source_tree(checkout, version, env)
        run(pip + [checkout / "python"], env, "SGLang source build", 7200)
    probe(root, version, env, variant)
    frozen = run(freeze, env, "Dependency inventory")
    (root / "requirements.txt").write_text(frozen + "\n")
    if lock:
        check_lock(frozen, (LOCKS / (lock + ".txt")).read_text())
    return {
        "version": version,
        "method": method,
        "commit": commit,
        "packages_sha256": hashlib.sha256(frozen.encode()).hexdigest(),
    }


def prepare(base, spec):
    variant = spec.get("engine", "sglang")
    version = spec.get("sglang_version", VERSION)
    mode = spec.get("install", "auto")
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:\.post\d+)?", version) or mode not in (
        "auto",
        "wheel",
        "source",
    ):
        raise ValueError(
            "Specify an exact SGLang release and auto, wheel or source installation"
        )
    env = environment(base)
    env["CUDA_VISIBLE_DEVICES"] = ",".join(map(str, spec["gpus"]))
    cuda = detect(env)
    family = base / "runtimes" / f"{platform.machine()}-cuda{cuda}-py312" / version
    if variant != "sglang":
        family = family / variant
        mode = "wheel"
    family.mkdir(parents=True, exist_ok=True)
    methods = ("wheel", "source") if mode == "auto" else (mode,)
    rules = policy(version, variant, cuda)
    # Do not rename a virtual environment. Its generated entry points use absolute paths.
    # Publish a ready marker only after the probe succeeds. Reuse only an environment
    # installed with the same lock, index time, left-out packages and extras, so a peer
    # that installed before them, or under other ones, matches the others after its
    # next deployment.
    for method in methods:
        for marker in sorted(family.glob(method + "-*/ready.json"), reverse=True):
            try:
                info = json.loads(marker.read_text())
                if info["version"] != version or info["method"] != method:
                    continue
                if any(info.get(key) != value for key, value in rules.items()):
                    continue
                probe(marker.parent, version, env, variant)
                return info
            except (ValueError, OSError, KeyError, RuntimeError):
                continue
    for method in methods:
        root = Path(
            tempfile.mkdtemp(
                prefix=method + "-" + str(time.time_ns()) + "-", dir=family
            )
        )
        try:
            info = install(
                base,
                root,
                version,
                method,
                env,
                variant,
                rules["lock"],
                rules["resolved_before"],
                rules["left_out"],
                rules["extras"],
            )
            info.update(
                path=str(root.relative_to(base)),
                cuda=cuda,
                arch=platform.machine(),
                **rules,
            )
            write_record(root / "ready.json", info)
            return info
        except Exception as exc:
            shutil.rmtree(root, ignore_errors=True)
            # Compile only when the requested SGLang release lacks a compatible wheel.
            # Authentication, connectivity and unrelated dependency failures must surface.
            reason = str(exc).lower()
            if not (
                mode == "auto"
                and method == "wheel"
                and "sglang wheel installation" in reason
                and re.search(
                    r"sglang(?:==[\w.]+)? (?:has no wheels|only has wheels|has no usable wheels|has no compatible wheels|has no source distribution)",
                    reason,
                )
            ):
                raise


def prepare_kernels(base, spec):
    """Compile the GB10 MoE kernel before loading GPT-OSS into unified RAM."""
    info = spec["environment"]
    if (
        spec["profile"] != "gpt-oss"
        or info["arch"] != "aarch64"
        or info["version"] != "1.0.0"
    ):
        return
    root = (base / info["path"]).resolve()
    if not root.is_relative_to((base / "runtimes").resolve()):
        raise RuntimeError("Invalid native environment")
    env = environment(base)
    detect(env)
    env.update(
        CUDA_VISIBLE_DEVICES=",".join(map(str, spec["gpus"])),
        VIRTUAL_ENV=str(root),
        PATH=str(root / "bin") + os.pathsep + env["PATH"],
        MAX_JOBS="4",
    )
    # Importing SGLang moves FlashInfer's cache into SGLang's own, unless
    # FLASHINFER_WORKSPACE_BASE is set. The server imports it before FlashInfer, so
    # the build must too, or the server compiles the kernel again during startup.
    run(
        [
            root / "bin/python",
            "-I",
            "-c",
            """import sglang
import torch
if torch.cuda.get_device_capability() == (12, 1):
    from flashinfer.fused_moe.core import get_cutlass_fused_moe_module
    get_cutlass_fused_moe_module("121")
""",
        ],
        env,
        "GPT-OSS FlashInfer preparation",
    )


def process_record(folder):
    return folder / "process.json"


def server_log(folder):
    return folder / "server.log"


def harmony_vocab(folder):
    """Build the exact o200k vocabulary from GPT-OSS's byte-level BPE."""
    directory = folder / "encodings"
    path = directory / "o200k_base.tiktoken"
    expected = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d"
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == expected:
        return directory
    vocab = json.loads((folder / "weights/tokenizer.json").read_text())["model"][
        "vocab"
    ]
    # Reverse the byte-to-Unicode alphabet used by the HF tokenizer.
    table = {
        chr(i): i
        for i in range(256)
        if 33 <= i <= 126 or 161 <= i <= 172 or 174 <= i <= 255
    }
    escaped = [i for i in range(256) if chr(i) not in table]
    table.update({chr(256 + n): i for n, i in enumerate(escaped)})
    data = b"".join(
        base64.b64encode(bytes(table[c] for c in token)) + f" {rank}\n".encode()
        for token, rank in sorted(vocab.items(), key=lambda pair: pair[1])
    )
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("GPT-OSS tokenizer does not match the o200k_base vocabulary")
    directory.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
        temp.write(data)
    os.replace(temp.name, path)
    return directory


def last_error(folder):
    """Prefer the scheduler error over a generic supervisor exit message."""
    try:
        with server_log(folder).open("rb") as f:
            f.seek(max(0, f.seek(0, os.SEEK_END) - 16384))
            lines = f.read().decode(errors="replace").splitlines()
    except OSError:
        return ""
    lines = [line.strip() for line in lines if line.strip()]
    for line in reversed(lines):
        if line.startswith(
            (
                "ValueError:",
                "RuntimeError:",
                "torch.OutOfMemoryError:",
                "torch.distributed.DistStoreError:",
            )
        ):
            return line[:400]
    return lines[-1][:400] if lines else ""


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] != "Z" and int(fields[2]) == pid and int(fields[3]) == pid:
            return [
                Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                fields[19],
            ]
    except (ProcessLookupError, FileNotFoundError):
        pass
    return None


def running(folder):
    record = process_record(folder)
    if not record.is_file():
        return False
    info = json.loads(record.read_text())
    return bool(info["identity"]) and identity(info["pid"]) == info["identity"]


def stop(folder):
    record = process_record(folder)
    if running(folder):
        pid = json.loads(record.read_text())["pid"]
        for sig, limit in ((signal.SIGTERM, 30), (signal.SIGKILL, 5)):
            if not running(folder):
                break
            try:
                # SGLang's supervisor drains requests and stops its own children.
                # Terminating its detokenizer first triggers crash handling.
                if sig == signal.SIGTERM:
                    os.kill(pid, sig)
                else:
                    os.killpg(pid, sig)
            except ProcessLookupError:
                break
            deadline = time.monotonic() + limit
            while running(folder) and time.monotonic() < deadline:
                time.sleep(0.1)
        if running(folder):
            raise RuntimeError("Native process did not exit")
    record.unlink(missing_ok=True)


LORA_ATTENTION = {"q_proj", "k_proj", "v_proj"}


def check_lora_layout(key, config, version):
    """Refuse an adapter SGLang 1.0.0 can't serve, from its adapter_config.json."""
    # Post releases of 1.0.0 get the same limits: refusing an adapter one could
    # serve is safer than serving one wrongly.
    if version.split(".post")[0] != "1.0.0":
        return
    name = "Adapter " + key
    if config.get("use_dora"):
        raise ValueError(f"{name} uses DoRA, which SGLang 1.0.0 can’t serve.")
    saved = config.get("modules_to_save")
    if saved:
        listed = ", ".join(map(str, saved)) if isinstance(saved, list) else saved
        raise ValueError(
            f"{name} saves full copies of {listed}. SGLang 1.0.0 loads only LoRA "
            "weights, so it would serve the adapter without them."
        )
    modules = config.get("target_modules")
    if modules in ("all", "all-linear"):
        return
    if not isinstance(modules, list) or not all(isinstance(m, str) for m in modules):
        raise ValueError(
            f"{name} must name its target modules in a list, or use all-linear. "
            "SGLang 1.0.0 can’t read a pattern."
        )
    # For every model, 1.0.0 fuses q_proj, k_proj and v_proj adapter weights into
    # one layer, starting from q_proj and requiring v_proj (k_proj may be zero).
    # Without v_proj, loading fails. Without q_proj, the adapter loads, then the
    # first request that uses it stops the worker.
    targets = {m.rsplit(".", 1)[-1] for m in modules}
    if targets & LORA_ATTENTION and not {"q_proj", "v_proj"} <= targets:
        found = ", ".join(sorted(targets & LORA_ATTENTION))
        raise ValueError(
            f"{name} targets {found}. SGLang 1.0.0 fuses an adapter’s attention "
            "projections and needs both q_proj and v_proj."
        )


def keyed(root, command):
    """The command, started through serve.py so the server requires its key.

    The key reaches serve.py in the environment, not the command line, which any
    local account can read."""
    launcher = Path(__file__).resolve().with_name("serve.py")
    python = [root / "bin/python", "-I", launcher]
    if command[0] == root / "bin/python":
        # SGLang's language-model server, run as a module or through lora_server.py.
        return [*python, "api-key", *command[2:]]
    # Omni and Diffusion servers have no key option. Their console scripts run in
    # serve.py's process, with the check added to uvicorn.
    return [*python, "guard", *command]


def scoped(folder, command, env):
    """The command, run in a systemd scope of its own when the daemon runs as a
    systemd user service, which sets MC_SYSTEMD_SCOPE=user. Stopping or restarting
    the service then leaves the worker running, as stopping a daemon the desktop
    started does. systemd-run executes the command in its own process, so the
    worker keeps the process ID and session that identity() records. A scope
    carries no environment, so the worker's key stays out of systemd. Elsewhere,
    or if systemd can't create a scope, the command runs as it is."""
    if env.get("MC_SYSTEMD_SCOPE") != "user":
        return command
    systemd_run = shutil.which("systemd-run", path=env.get("PATH"))
    if not systemd_run:
        return command
    scope = [systemd_run, "--user", "--scope", "--quiet", "--collect"]
    try:
        probe = subprocess.run(
            [*scope, "--", "true"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return command
    if probe.returncode:
        return command
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", folder.name)[:100]
    return [
        *scope,
        f"--unit=mindcluster-worker-{name}-{os.urandom(4).hex()}",
        f"--description=MindCluster worker {folder.name}",
        "--",
        *command,
    ]


def spawn(spec, folder, args):
    stopped()
    if running(folder):
        raise RuntimeError("Native worker already running")
    base = folder.parent.parent
    root = (base / spec["environment"]["path"]).resolve()
    if (
        not root.is_relative_to((base / "runtimes").resolve())
        or json.loads((root / "ready.json").read_text()) != spec["environment"]
    ):
        raise RuntimeError("Native environment changed. Redeploy the worker.")
    env = environment(base)
    if (
        detect(env) != spec["environment"]["cuda"]
        or platform.machine() != spec["environment"]["arch"]
    ):
        raise RuntimeError("Host CUDA or architecture changed. Redeploy the worker.")
    if spec.get("profile") == "gpt-oss":
        env["TIKTOKEN_ENCODINGS_BASE"] = str(harmony_vocab(folder))
        if platform.machine() == "aarch64":
            env["MAX_JOBS"] = "1"
    if not spec.get("rank", 0):
        with socket.socket() as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(("127.0.0.1", spec["port"]))
            except OSError as exc:
                raise RuntimeError(
                    "Worker port unavailable. Choose another port."
                ) from exc
    env.update(
        CUDA_VISIBLE_DEVICES=",".join(map(str, spec["gpus"])),
        HF_HUB_OFFLINE="1",
        VIRTUAL_ENV=str(root),
        PATH=str(root / "bin") + os.pathsep + env["PATH"],
    )
    # Each launch starts a fresh log.
    server_log(folder).write_bytes(b"")
    command = [root / "bin/python", "-I", "-m", "sglang.launch_server"]
    if spec.get("engine") == "omni":
        command = [root / "bin/sgl-omni", "serve"]
    elif spec.get("engine") == "diffusion":
        command = [root / "bin/sglang", "serve", "--model-type", "diffusion"]
    elif spec.get("card", {}).get("adapters"):
        # Every SGLang release goes through the entry point. It applies the
        # Responses adapter fix, or stops the worker if the release's code differs.
        for key in spec["card"]["adapters"]:
            path = folder / "parts" / ("adapter-" + key) / "weights/adapter_config.json"
            check_lora_layout(
                key, json.loads(path.read_text()), spec["environment"]["version"]
            )
        command = [
            root / "bin/python",
            "-I",
            Path(__file__).resolve().with_name("lora_server.py"),
        ]
    if spec.get("key"):
        command = keyed(root, command)
        env["MC_WORKER_KEY"] = spec["key"]
    command = scoped(folder, [*command, *args], env)
    with server_log(folder).open("ab") as log:
        proc = subprocess.Popen(
            command,
            env=env,
            cwd=folder,
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    try:
        token = identity(proc.pid)
        if not token:
            raise RuntimeError("Worker exited immediately")
        write_record(process_record(folder), {"pid": proc.pid, "identity": token})
    except Exception:
        proc.terminate()
        proc.wait(timeout=10)
        raise
    return proc
