"""Unprivileged provisioning helper. Invoked by Runtime using one private job file."""

import contextlib
import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cards
import diagnostics
import downloads
import engine
import gguf_join
import layouts
import native
import peers
import provisioning

PROFILES = json.loads(
    (Path(__file__).resolve().parents[1] / "profiles/models.json").read_text()
)


def command(*argv, timeout=1800, env=None):
    native.stopped()
    return subprocess.run(
        argv, check=True, capture_output=True, text=True, timeout=timeout, env=env
    ).stdout.strip()


def read_deployment(path, key):
    """A saved deployment, to launch with the key the daemon gave this job."""
    spec = json.loads(path.read_text())
    spec.pop("key", None)
    if key:
        spec["key"] = key
    return spec


def save_deployment(path, spec):
    # The key stays with the daemon, which sends it with each job.
    path.write_text(json.dumps({k: v for k, v in spec.items() if k != "key"}))


def refuses_anonymous(url):
    """Whether the server at url refuses a request that carries no key."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url + "/v1/models", timeout=5):
            return False
    except urllib.error.HTTPError as exc:
        return exc.code in (401, 403)


def gpu_topology(output, gpus):
    """Parse the driver matrix without guessing links for missing devices."""
    output = re.sub(r"\x1b\[[0-9;]*m", "", output)
    rows = [line.split() for line in output.splitlines() if line.strip()]
    start = next(
        (i for i, row in enumerate(rows) if "CPU" in row and "Affinity" in row), None
    )
    if start is None:
        return
    header = rows[start]
    width = header.index("CPU")
    cards_by_label = {f"GPU{gpu['index']}": gpu for gpu in gpus}
    nic_names = dict(re.findall(r"^\s*(NIC\d+):\s*([^\s]+)", output, re.MULTILINE))
    for row in rows[start + 1 :]:
        if row[0] not in cards_by_label or len(row) <= width + 1:
            continue
        device = cards_by_label[row[0]]
        device["links"] = [
            {"device": nic_names.get(label, label), "link": link}
            for label, link in zip(header[:width], row[1 : width + 1])
            if label != row[0] and re.fullmatch(r"NV\d+|PIX|PXB|PHB|NODE|SYS", link)
        ]
        device["cpu_affinity"] = row[width + 1]
        if len(row) > width + 2 and row[width + 2].isdigit():
            device["numa_node"] = int(row[width + 2])


# Host details that rarely change. The monitor copies them from its last full sample.
STEADY = ("arch", "docker", "rdma", "rdma_ports", "networks", "native")
# GPU details that only change with the hardware.
WIRING = ("links", "cpu_affinity", "numa_node")


def system_memory():
    """The system's memory readings in MiB, by their names in /proc/meminfo."""
    return {
        s.split(":")[0]: int(s.split()[1]) // 1024
        for s in Path("/proc/meminfo").read_text().splitlines()
        if ":" in s
    }


def hardware(previous=None):
    """Host and GPU state. Given an earlier sample, only memory and GPU readings are
    measured again, and the rest is copied from it."""
    spark = platform.machine() == "aarch64"
    stats = {
        "arch": platform.machine(),
        "unified": spark,
        "gpus": [],
    }
    if previous:
        stats.update({k: previous[k] for k in STEADY if k in previous})
    else:
        steady(stats)
    mem = system_memory()
    stats.update(ram_mib=mem["MemTotal"], available_mib=mem["MemAvailable"])
    try:
        fields = "index,name,memory.total,memory.free,utilization.gpu"
        try:
            output = command(
                "nvidia-smi",
                "--query-gpu=" + fields + ",uuid,pci.bus_id,compute_cap",
                "--format=csv,noheader,nounits",
                timeout=4,
            )
        except subprocess.CalledProcessError:
            output = command(
                "nvidia-smi",
                "--query-gpu=" + fields,
                "--format=csv,noheader,nounits",
                timeout=4,
            )
        for row in output.splitlines():
            columns = [x.strip() for x in row.split(",")]
            if len(columns) < 5 or not columns[0].isdigit():
                continue
            idx, name, total, free, util, *extra = columns
            compute = extra[2] if len(extra) >= 3 else ""
            stats["gpus"].append(
                {
                    "index": int(idx),
                    "name": name,
                    **(
                        {"uuid": extra[0], "pci_bus": extra[1]}
                        if len(extra) >= 2
                        else {}
                    ),
                    "total_mib": int(total) if total.isdigit() else 0,
                    "free_mib": int(free) if free.isdigit() else 0,
                    "util": int(util) if util.isdigit() else None,
                    "sm": int(compute.replace(".", ""))
                    if re.fullmatch(r"\d+\.\d", compute)
                    else 0,
                }
            )
        # The wiring is copied only while the same GPUs are present.
        earlier = {
            g["uuid"]: g for g in (previous or {}).get("gpus", []) if g.get("uuid")
        }
        present = [g.get("uuid") for g in stats["gpus"]]
        if present and None not in present and set(present) == set(earlier):
            for gpu in stats["gpus"]:
                known = earlier[gpu["uuid"]]
                gpu.update({k: known[k] for k in WIRING if k in known})
        elif stats["gpus"]:
            try:
                gpu_topology(
                    command("nvidia-smi", "topo", "-m", timeout=3), stats["gpus"]
                )
            except (OSError, subprocess.SubprocessError):
                pass
        # ARM64 servers can also host discrete accelerators.
        if stats["gpus"]:
            spark = spark and all("GB10" in g["name"] for g in stats["gpus"])
            stats["unified"] = spark
        stats["free_ratio"] = (
            mem["MemAvailable"] / mem["MemTotal"]
            if spark
            else sum(x["free_mib"] for x in stats["gpus"])
            / max(1, sum(x["total_mib"] for x in stats["gpus"]))
        )
    except (OSError, subprocess.SubprocessError):
        stats["gpu_error"] = "NVIDIA driver unavailable"
    return stats


def docker_works():
    """Whether this account can use Docker here, not only whether it's installed."""
    if not shutil.which("docker"):
        return False
    try:
        command("docker", "version", "--format", "{{.Server.Version}}", timeout=3)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def steady(stats):
    stats["docker"] = docker_works()
    stats["rdma"] = False
    try:
        stats["rdma_ports"] = [
            {"device": path.parents[2].name, "port": int(path.parent.name)}
            for path in sorted(Path("/sys/class/infiniband").glob("*/ports/*/state"))
            if path.read_text().split()[-1] == "ACTIVE"
        ]
        stats["rdma"] = bool(stats["rdma_ports"])
    except OSError:
        pass
    stats["networks"] = peers.networks()
    stats["native"] = {
        "uv_on_path": bool(shutil.which("uv")),
        "source_tools_missing": [
            k for k in ("git", "rustc", "cargo") if not shutil.which(k)
        ],
    }
    try:
        stats["native"]["cuda"] = native.detect(os.environ.copy())
    except RuntimeError as exc:
        stats["native"]["error"] = str(exc)


def container_name(base, alias):
    return "mc-" + hashlib.sha256(str(base).encode()).hexdigest()[:10] + "-" + alias


def alive(spec, base):
    """Whether a worker's server process is still running."""
    if backend(spec) == "native":
        return native.running(base / "models" / spec["id"])
    name = container_name(base, spec["id"])
    state = command("docker", "inspect", "-f", "{{.State.Running}}", name, timeout=5)
    return state == "true"


# Seconds between full hardware samples in the monitor.
RESAMPLE = 300


def monitor(base, requests=sys.stdin, replies=sys.stdout):
    """Answer the daemon's periodic checks from one long-lived process, one JSON line
    per request, until the daemon closes the pipe. A request names whether to sample
    the hardware and which workers to check. Each check is true when the worker's
    process runs and false when it doesn't or can't be checked. `reasons` says why a
    worker exited, which only its own machine can tell. `library` is what this machine
    could load, and what each model would take."""
    previous, sampled = None, 0.0
    stock, seen = None, None
    for line in requests:
        request = json.loads(line)
        reply = {"members": {}, "reasons": {}}
        if request.get("hardware"):
            try:
                full = previous is None or time.monotonic() - sampled >= RESAMPLE
                stats = hardware(None if full else previous)
                if full:
                    previous, sampled = stats, time.monotonic()
                reply["hardware"] = {**stats, "disk_free": shutil.disk_usage(base).free}
                reply["engine"] = engine.report(
                    base, stats.get("native", {}).get("cuda")
                )
            except Exception as exc:  # noqa: BLE001 - the daemon keeps its last sample
                reply["hardware_error"] = str(exc)
            try:
                engines = reply.get("engine", {}).get("installed", [])
                # Sizing every model reads many files, so only when something changed.
                state = library_state(base, engines)
                if stock is None or state != seen:
                    stock, seen = library(base, engines), state
                reply["library"] = stock
            except Exception as exc:  # noqa: BLE001 - the daemon keeps its last answer
                reply["library_error"] = str(exc)
        for spec in request.get("members", []):
            try:
                running = reply["members"][spec["id"]] = alive(spec, base)
                if not running and backend(spec) == "native":
                    folder = base / "models" / spec["id"]
                    reply["reasons"][spec["id"]] = (
                        native.exit_reason(spec, folder)
                        if spec.get("nodes", 1) > 1
                        else native.last_error(folder, final=False)
                    )
            except Exception:  # noqa: BLE001 - a failed check counts as exited
                reply["members"][spec["id"]] = False
        replies.write(json.dumps(reply) + "\n")
        replies.flush()


def digest(path, halt=None):
    """A file's SHA-256, or None if `halt` was set before the end."""
    found, block = hashlib.sha256(), memoryview(bytearray(1 << 20))
    with path.open("rb", buffering=0) as f:
        while size := f.readinto(block):
            if halt and halt.is_set():
                return None
            found.update(block[:size])
    return found.hexdigest()


def safe_name(name):
    if (
        not re.fullmatch(r"[A-Za-z0-9_./+-]+", name)
        or ".." in name
        or name.startswith("/")
    ):
        raise ValueError("Invalid model filename")
    return name


def readers(folder):
    """How many files to check at once. One processor core checks less than a fast disk
    reads, and a spinning disk loses time going back and forth between files."""
    device = os.stat(folder).st_dev
    block = Path(f"/sys/dev/block/{os.major(device)}:{os.minor(device)}").resolve()
    # A partition's settings are its disk's.
    for path in (block, block.parent):
        with contextlib.suppress(OSError):
            if (path / "queue/rotational").read_text().strip() == "1":
                return 1
            break
    return max(1, min(8, (os.cpu_count() or 1) // 2))


def listed(folder):
    """A checkpoint's manifest, and the files it names with their records."""
    manifest = json.loads((folder / "manifest.json").read_text())
    files = [
        (name, folder / "weights" / safe_name(name), info)
        for name, info in manifest["files"].items()
    ]
    for key, expected in manifest.get("parts", {}).items():
        part, more = listed(folder / "parts" / safe_name(key))
        if part != expected:
            raise ValueError("Dependency manifest mismatch")
        files += more
    return manifest, files


def verify(folder):
    """Check every file of a checkpoint against its manifest, several at a time."""
    manifest, files = listed(folder)
    for name, path, info in files:
        if path.stat().st_size != info["size"]:
            raise ValueError("Model checksum mismatch: " + name)
    # The largest first, so that none of them is left to the end.
    files.sort(key=lambda entry: -entry[2]["size"])
    halt = threading.Event()
    with ThreadPoolExecutor(readers(folder)) as pool:
        try:
            checks = {pool.submit(digest, path, halt): (n, i) for n, path, i in files}
            for check in as_completed(checks):
                name, info = checks[check]
                if check.result() != info["sha256"]:
                    raise ValueError("Model checksum mismatch: " + name)
        except BaseException:
            # A job that is told to stop doesn't wait for the files under way.
            halt.set()
            pool.shutdown(wait=False, cancel_futures=True)
            raise
    return manifest


def hub_curl(source, tmp):
    # curl reads the token from stdin, so it never appears in process listings.
    return [
        "curl",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--retry",
        "4",
        "--continue-at",
        "-",
        "--output",
        str(tmp),
        "--header",
        "@-",
        source,
    ]


def header_lines(headers):
    return "".join(f"{k}: {v}\n" for k, v in headers.items())


class Hub:
    """Hugging Face as a source of a checkpoint's files. See peers.Lending."""

    def __init__(self, repo, revision, managed):
        self.at = f"https://huggingface.co/{repo}/resolve/{revision}/"
        self.headers = cards.headers()
        # Whether someone can resume this download by itself.
        self.managed = managed

    def has(self, item):
        return True

    def ended(self, process, item):
        """fetch() gives the reason when a download fails."""

    def start(self, item, tmp):
        process = subprocess.Popen(
            hub_curl(self.at + item["rfilename"], tmp),
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with contextlib.suppress(BrokenPipeError):
            process.stdin.write(header_lines(self.headers).encode())
        with contextlib.suppress(BrokenPipeError):
            process.stdin.close()
        return process

    def fetch(self, item, tmp, check=None):
        name = item["rfilename"]
        options = {"check": check, "managed": self.managed} if check else {}
        fetch(self.at + name, tmp, item["size"], self.headers, name, **options)


def fetch(source, tmp, size, headers, name, tries=3, check=None, managed=True):
    """Download to tmp, resuming after dropped connections.

    curl retries timeouts and some HTTP errors itself, but not a connection that
    breaks during a transfer, which large weights on a slow link run into. Keep
    resuming while each attempt makes progress."""
    if size == 0:
        tmp.write_bytes(b"")
        return
    stalled = 0
    while True:
        native.stopped()
        if check:
            check()
        before = tmp.stat().st_size if tmp.exists() else 0
        if before > size:
            tmp.unlink()
            before = 0
        if before == size:
            return
        params = hub_curl(source, tmp)
        try:
            header = header_lines(headers)
            if not check:
                subprocess.run(
                    params, input=header, text=True, check=True, capture_output=True
                )
            else:
                with subprocess.Popen(
                    params,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                ) as process:
                    try:
                        while True:
                            try:
                                _, stderr = process.communicate(
                                    input=header, timeout=0.4
                                )
                                break
                            except subprocess.TimeoutExpired:
                                header = None
                                check()
                        if process.returncode:
                            raise subprocess.CalledProcessError(
                                process.returncode, params, stderr=stderr
                            )
                    finally:
                        if process.poll() is None:
                            process.kill()
                            process.communicate()
            return
        except subprocess.CalledProcessError as exc:
            grew = tmp.exists() and tmp.stat().st_size > before
            stalled = 0 if grew else stalled + 1
            if stalled >= tries:
                lines = (exc.stderr or "").strip().splitlines()
                detail = re.sub(r"https?://\S+", "[url]", lines[-1] if lines else "")
                retry = "Resume" if check and managed else "Deploy again"
                raise RuntimeError(
                    f"Downloading {name} failed: {detail or f'curl exited with {exc.returncode}'}. "
                    f"{retry} to continue from where it stopped."
                ) from exc
            delay = 2 if grew else 5 * stalled
            if not check:
                time.sleep(delay)
            else:
                for _ in range(delay * 4):
                    check()
                    time.sleep(0.25)


def snapshot(
    repo,
    revision,
    folder,
    *,
    gguf=None,
    tokenizer=False,
    extra=False,
    check=None,
    inspected=None,
    subfolder="",
):
    if check:
        check()
    if inspected is None:
        meta = cards.metadata(repo, revision)
        rev = meta["sha"]
        items = list(
            provisioning.selected(
                repo,
                rev,
                meta["siblings"],
                gguf=gguf,
                tokenizer=tokenizer,
                extra=extra,
                folder=subfolder,
            ).values()
        )
    else:
        # Reuse the pinned file list and hashes from admission or disk planning.
        rev = inspected["revision"]
        cards.check(rev == revision, "Checkpoint revision changed after inspection")
        items = list(inspected["files"].values())
    hub = Hub(repo, rev, bool(check))
    manifest = {"repo": repo, "revision": rev, "files": {}}
    marker = folder / "revision"
    if marker.exists() and marker.read_text() != rev:
        folder.rename(folder.with_name(folder.name + "-partial-" + str(time.time_ns())))
    folder.mkdir(parents=True, exist_ok=True)
    marker.write_text(rev)

    # The desktop app compares the weights that have arrived with this size.
    size = {"bytes": sum(item["size"] for item in items)}

    def note(machine=None):
        origin = {"from": machine} if machine else {}
        native.write_record(folder / "download.json", size | origin)

    note()
    weights = folder / "weights"
    # A split GGUF is joined into one file once its files are verified, and they
    # are removed. A record of the join lets a resumed download skip them.
    joined = done = None
    if gguf and cards.gguf_split(gguf):
        joined = weights / safe_name(cards.gguf_joined(gguf))
        record = folder / "joined.json"
        done = json.loads(record.read_text()) if record.is_file() else None
        if not (
            done
            and done.get("revision") == rev
            and joined.is_file()
            and joined.stat().st_size == done["size"]
        ):
            done = None
    items = [i for i in items if not (done and i["rfilename"] in done["files"])]

    def place(item):
        return weights / safe_name(item["rfilename"])

    def partial(item):
        return place(item).with_suffix(place(item).suffix + ".part")

    def arrived(item):
        path = place(item)
        return path.exists() and path.stat().st_size == item["size"]

    for item in items:
        place(item).parent.mkdir(parents=True, exist_ok=True)
    missing = [item for item in items if not arrived(item)]
    lending = None
    if missing and peers.any_to_ask():
        chosen = {"repo": repo, "revision": rev, "gguf": gguf, "folder": subfolder}
        key = cards.part_key(chosen | {"tokenizer": tokenizer, "extra": extra})
        lending = peers.Lending(key, hub, note)
        lending.rank(missing, partial, check or native.stopped)

    def install(item, check=check):
        """Get one file and check it, and return its entry for the manifest."""
        path, source = place(item), lending or hub
        while True:
            if not arrived(item):
                source.fetch(item, partial(item), check)
                partial(item).replace(path)
            sha256 = digest(path)
            expected = item.get("lfs", {}).get("sha256")
            if expected:
                valid = expected == sha256
            else:
                # Git tracks small files by the SHA-1 of a length-prefixed blob.
                valid = (
                    hashlib.sha1(
                        f"blob {path.stat().st_size}\0".encode() + path.read_bytes()
                    ).hexdigest()
                    == item["blobId"]
                )
            if valid and arrived(item):
                if lending:
                    # A fast copy would fill the memory that a model needs to load.
                    release_file(path)
                return {"size": item["size"], "sha256": sha256}
            path.unlink()
            if source is hub:
                raise ValueError("Model checksum mismatch: " + item["rfilename"])
            source = hub

    if lending and lending.streams > 1:
        largest = sorted(items, key=lambda item: -item["size"])
        streams = min(lending.streams, readers(weights))
        entries = peers.together(install, largest, streams, check)
        found = {i["rfilename"]: e for i, e in zip(largest, entries, strict=True)}
        manifest["files"] = {i["rfilename"]: found[i["rfilename"]] for i in items}
    else:
        for item in items:
            if check:
                check()
            manifest["files"][item["rfilename"]] = install(item)
    if joined:
        parts = cards.gguf_files(gguf)
        cards.check(
            done or all(n in manifest["files"] for n in parts),
            "GGUF file not found at this revision",
        )
        if not done:
            done = join_gguf(folder, joined, parts, rev, manifest, check)
        for name in parts:
            manifest["files"].pop(name, None)
            (weights / safe_name(name)).unlink(missing_ok=True)
        manifest["files"][cards.gguf_joined(gguf)] = {
            "size": done["size"],
            "sha256": done["sha256"],
        }
        manifest["joined"] = {"from": done["files"]}
    if gguf:
        cards.check(
            cards.gguf_joined(gguf) in manifest["files"],
            "GGUF file not found at this revision",
        )
    elif tokenizer:
        cards.check(
            "config.json" in manifest["files"]
            and any(
                n.startswith(("tokenizer.", "vocab.", "spiece."))
                for n in manifest["files"]
            ),
            "Expected a tokenizer and config.json",
        )
    elif not any(
        n.endswith((".safetensors", ".bin", ".pt", ".pth")) for n in manifest["files"]
    ):
        raise ValueError("Expected a safetensors checkpoint")
    (folder / "manifest.json").write_text(json.dumps(manifest))
    return manifest


def join_gguf(folder, joined, parts, revision, manifest, check=None):
    """Join the verified files of a split GGUF and record it before they're removed."""
    weights = folder / "weights"
    tmp = joined.with_suffix(".joining")
    sha256 = gguf_join.join([weights / safe_name(n) for n in parts], tmp, check)
    tmp.replace(joined)
    done = {
        "revision": revision,
        "size": joined.stat().st_size,
        "sha256": sha256,
        "files": {n: manifest["files"][n] for n in parts},
    }
    native.write_record(folder / "joined.json", done)
    return done


def backend(spec):
    # Existing worker records and CLI scripts with an image remain Docker deployments.
    method = spec.get("runtime", "docker" if "image" in spec else "native")
    if method not in ("native", "docker"):
        raise ValueError("Expected native or docker runtime")
    return method


def validate_layout(spec):
    gpus = spec["gpus"]
    if (
        not gpus
        or any(type(x) is not int or x < 0 for x in gpus)
        or len(set(gpus)) != len(gpus)
    ):
        raise ValueError("Invalid GPU selection")
    rank, nodes = spec.get("rank", 0), spec.get("nodes", 1)
    if not 0 <= rank < nodes:
        raise ValueError("Invalid group rank")
    if (
        not isinstance(spec.get("pp", 1), int)
        or spec.get("pp", 1) < 1
        or (len(gpus) * nodes) % spec.get("pp", 1)
    ):
        raise ValueError("Invalid parallel layout")


def part_path(stage, part):
    """Where SGLang finds an adapter or draft staged in `stage`."""
    weights = stage / "weights"
    return weights / part["folder"] if part.get("folder") else weights


def standard_tokenizer(folder):
    """Give a Qwen4 deployment a tokenizer folder that needs no code of the model's own.

    These checkpoints name Python files in their repository for the tokenizer, the chat
    format and the image processor. MindCluster doesn't download or run those. The same
    checkpoints carry a standard tokenizer with a chat template in `tokenizer-compat`,
    and Transformers has the image processor that their settings describe. This puts both
    in `tokenizer` beside the weights, which stay as they were published. Returns whether
    there is such a folder."""
    weights, made = folder / "weights", folder / "tokenizer"
    if made.exists():
        shutil.rmtree(made)
    config = read_json(weights / "config.json") or {}
    own = read_json(weights / "tokenizer_config.json") or {}
    compat = weights / "tokenizer-compat"
    if (
        config.get("model_type") not in ("qwen4", "qwen4_moe")
        or "auto_map" not in own
        or not (compat / "tokenizer.json").is_file()
        or not (compat / "chat_template.jinja").is_file()
    ):
        return False
    shutil.copytree(compat, made)
    shutil.copyfile(weights / "config.json", made / "config.json")
    settings = read_json(made / "tokenizer_config.json") or {}
    if settings.pop("auto_map", None):
        native.write_record(made / "tokenizer_config.json", settings)
    processor = {"processor_class": "Qwen3VLProcessor"}
    for name in ("preprocessor_config.json", "video_preprocessor_config.json"):
        if settings := read_json(weights / name):
            settings.pop("auto_map", None)
            native.write_record(made / name, settings | processor)
            native.write_record(made / "processor_config.json", processor)
    return True


def server_args(spec, weights, container=False, checkpoint=None):
    validate_layout(spec)
    rank, nodes = spec.get("rank", 0), spec.get("nodes", 1)
    mapped = container and nodes == 1
    arm = platform.machine() == "aarch64"
    spark_oss = arm and not container and spec["profile"] == "gpt-oss"
    args = [
        "--model-path",
        str(weights),
        "--served-model-name",
        spec["id"],
        "--host",
        "0.0.0.0" if mapped else "127.0.0.1",
        "--port",
        "30000" if mapped else str(spec["port"]),
        "--enable-cache-report",
        # Warnings and errors only, so the server log stays small while it serves.
        "--log-level",
        "warning",
        "--mem-fraction-static",
        "0.91" if spark_oss else ("0.73" if arm else "0.84"),
        "--tp-size",
        str(len(spec["gpus"]) * nodes // spec.get("pp", 1)),
        "--pp-size",
        str(spec.get("pp", 1)),
    ]
    if nodes > 1:
        args += [
            "--nnodes",
            str(nodes),
            "--node-rank",
            str(rank),
            "--dist-init-addr",
            spec["rendezvous"],
            # The parts start together, but one can still be compiling kernels while
            # the others wait for it.
            "--dist-timeout",
            str(spec.get("startup_seconds", 900)),
        ]
    if spec["profile"] == "card":
        card = spec["card"]
        # A deployment made before vision-language cards were folded into text
        # generation keeps "vlm" in deployment.json.
        family = cards.canonical(card["family"])
        if family in cards.SPECIAL:
            flags = [
                "--model-path",
                str(weights),
                "--host",
                "127.0.0.1",
                "--port",
                str(spec["port"]),
            ]
            if family in cards.OMNI:
                if spec.get("omni_text_only"):
                    flags.append("--text-only")
                if spec.get("omni_codec"):
                    flags += ["--vocoder.factory.codec_path", str(weights)]
                stages = spec.get("engine_stages", [])
                if "cache_tokens" in spec:
                    for stage in stages:
                        flags += [
                            f"--{stage}.engine.max_total_tokens",
                            str(spec["cache_tokens"]),
                        ]
                if clients := spec.get("tuning", {}).get("concurrency"):
                    for stage in stages:
                        flags += [
                            f"--{stage}.engine.max_running_requests",
                            str(clients),
                        ]
                return flags + ["--model-name", spec["id"]]
            return flags + [
                "--num-gpus",
                str(len(spec["gpus"])),
                "--served-model-name",
                spec["id"],
                "--output-path",
                str(Path(weights).parent / "outputs"),
                # SGLang Diffusion picks a model's own settings by matching its name,
                # which the folder, named for the deployment, may not carry.
                "--model-id",
                diffusion_model_id(card),
            ]
        parts = Path(weights).parent / "parts"
        args += ["--model-impl", card["implementation"]]
        tuning = spec.get("tuning", {})
        if family in provisioning.TUNABLE and "context_length" in tuning:
            context, concurrency = tuning["context_length"], tuning["concurrency"]
            args += [
                "--context-length",
                str(context),
                "--max-running-requests",
                str(concurrency),
                "--max-total-tokens",
                str(context * concurrency),
            ]
        elif card["repo"] == PROFILES["qwen3-small"]["repo"] and family == "llm":
            args += [
                "--context-length",
                "8192",
                "--max-total-tokens",
                "32768",
                "--max-running-requests",
                "8",
            ]
        quant = card["quantization"]
        if quant == "gguf":
            args[1] = str(Path(weights) / cards.gguf_joined(card["gguf"]))
            args += [
                "--load-format",
                "gguf",
                "--tokenizer-path",
                str(parts / "tokenizer/weights"),
            ]
        if quant not in ("auto", "int4", "awq", "gptq"):
            args += ["--quantization", quant]
        args += provisioning.kernel_args(quant, checkpoint)
        if family == "diffusion-language":
            args += ["--dllm-algorithm", card["dllm"]]
        if family == "embedding":
            args += ["--is-embedding"]
        if spec.get("cross_encoder"):
            args += provisioning.CROSS_ENCODER_ARGS
        if (
            family == "llm"
            and not container
            and native.base_release(spec.get("sglang_version", native.VERSION))
            in native.RELEASES
        ):
            # Thinking and tool calls then arrive apart from the reply. SGLang reads
            # the formats from the chat template, and leaves a parser off when it
            # finds none. A Docker image can be a version without `auto`.
            args += ["--reasoning-parser", "auto", "--tool-call-parser", "auto"]
        if spec.get("standard_tokenizer") and not container:
            args += ["--tokenizer-path", str(Path(weights).parent / "tokenizer")]
        if spec.get("vision"):
            # SGLang leaves images off for some vision-language checkpoints, such as
            # Gemma 3 and Llama 4, unless asked.
            args += ["--enable-multimodal"]
        if card.get("adapters"):
            args += ["--enable-lora", "--lora-paths"]
            args += [
                f"{key}={part_path(parts / ('adapter-' + key), card['parts'][key])}"
                for key in card["adapters"]
            ]
            if card["max_rank"]:
                args += ["--max-lora-rank", str(card["max_rank"])]
        if card.get("draft"):
            args.append("--enable-metrics")
            draft = card["parts"][card["draft"]]
            args += [
                "--speculative-algorithm",
                draft["algorithm"],
                "--speculative-draft-model-path",
                str(part_path(parts / "draft", draft)),
            ]
            if quant != "auto":
                # A target's explicit quantizer should not be applied to a full-precision draft.
                args += ["--speculative-draft-model-quantization", "unquant"]
        elif card.get("builtin_draft"):
            # The draft is in the model's own checkpoint: its MTP layers, a DSpark
            # head in its weights, or a folder beside them.
            args.append("--enable-metrics")
            builtin = card["builtin_draft"]
            path = Path(weights) / builtin["folder"] if builtin["folder"] else weights
            args += [
                "--speculative-algorithm",
                builtin["algorithm"],
                "--speculative-draft-model-path",
                str(path),
            ]
    else:
        args += PROFILES[spec["profile"]]["args"]
    if spark_oss:
        # On GB10, private pages from mapped shards compete with CUDA for
        # the same RAM. Bound both staging and the post-load KV allocation.
        args += [
            "--max-running-requests",
            "8",
            "--max-total-tokens",
            "147456",
            "--chunked-prefill-size",
            "4096",
            "--model-loader-extra-config",
            '{"enable_multithread_load":false,"num_threads":1}',
            "--weight-loader-disable-mmap",
            "--weight-loader-drop-cache-after-load",
        ]
    return args


def docker_args(spec, root, name, checkpoint=None):
    validate_layout(spec)
    gpus, nodes = spec["gpus"], spec.get("nodes", 1)
    args = [
        "docker",
        "run",
        "-d",
        "--name",
        name,
        "--gpus",
        '"device=' + ",".join(map(str, gpus)) + '"',
        "--ipc",
        "host",
        "--log-driver",
        "json-file" if spec.get("card") else "none",
        "--restart",
        "unless-stopped",
        "-e",
        "HF_HUB_OFFLINE=1",
        "-e",
        "HF_HUB_DISABLE_TELEMETRY=1",
        "-v",
        str(root / "weights") + ":/weights:ro",
    ]
    if spec.get("card"):
        args += ["--log-opt", "max-size=1m", "--log-opt", "max-file=2"]
    if spec.get("card", {}).get("parts") or spec.get("card", {}).get("tokenizer"):
        args += ["-v", str(root / "parts") + ":/parts:ro"]
    if nodes == 1:
        args += ["-p", f"127.0.0.1:{spec['port']}:30000"]
    else:
        args += ["--network", "host"]
        for key, value in native.meeting_network(spec).items():
            args += ["-e", f"{key}={value}"]
    entry = ["-m", "sglang.launch_server"]
    if spec.get("key"):
        # Docker copies MC_WORKER_KEY from its own environment, so the key isn't
        # in this command line.
        launcher = Path(__file__).resolve().with_name("serve.py")
        args += ["-e", "MC_WORKER_KEY", "-v", f"{launcher}:/mindcluster/serve.py:ro"]
        entry = ["/mindcluster/serve.py", "api-key", *entry]
    return (
        args
        + ["--entrypoint", "python3", spec["image"], *entry]
        + server_args(spec, "/weights", True, checkpoint)
    )


def stop_worker(spec, folder, name):
    if backend(spec) == "native":
        native.stop(folder)
    else:
        command("docker", "rm", "-f", name)


def compute_capability(gpus):
    """The lowest compute capability of these GPUs, such as 89 for 8.9, or 0."""
    try:
        output = command(
            "nvidia-smi",
            "--query-gpu=index,compute_cap",
            "--format=csv,noheader",
            timeout=4,
        )
    except (OSError, subprocess.SubprocessError):
        return 0
    found = {}
    for line in output.splitlines():
        index, _, cap = (column.strip() for column in line.partition(","))
        if index.isdigit() and re.fullmatch(r"\d+\.\d", cap):
            found[int(index)] = int(cap.replace(".", ""))
    values = [found.get(gpu, 0) for gpu in gpus]
    return min(values) if values and all(values) else 0


def read_json(path):
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def cross_encoder(weights):
    """Whether a checkpoint is a reranker SGLang runs with options of its own."""
    config = read_json(weights / "config.json") or {}
    return provisioning.architecture(config) in provisioning.CROSS_ENCODERS


def reads_images(card, weights):
    """Whether a text generation checkpoint takes images: it has a vision encoder.

    A GGUF leaves its vision tower in an mmproj file, which SGLang doesn't load."""
    return card.get("quantization") != "gguf" and cards.vision(
        read_json(weights / "config.json")
    )


def checkpoint_kernel(spec, weights):
    """What kernel_args needs to choose an AWQ kernel for this launch."""
    card = spec.get("card") or {}
    if spec.get("profile") != "card" or card.get("family") in cards.SPECIAL:
        return None
    config = read_json(weights / "config.json") or {}
    settings = provisioning.quantization_settings(config)
    method = isinstance(settings, dict) and settings.get("quant_method")
    if card.get("quantization") != "awq" and str(method).lower() != "awq":
        return None
    # AutoAWQ checkpoints made before Transformers support keep a separate file.
    separate = read_json(weights / "quant_config.json") or read_json(
        weights / "quantize_config.json"
    )
    return {
        "settings": settings,
        "separate": separate,
        "sm": compute_capability(spec.get("gpus", [])),
    }


# Families whose workers answer /v1/audio/speech.
SPEAKING = {"omni", "tts", "audio"}
# Pipelines that answer /v1/audio/speech with a song: lyrics in `input`, the style in
# `instructions`. They take no voice, language or speed.
MUSIC = {"MiniMaxMusic3ForConditionalGeneration", "YuE2ForCausalLM"}
# Bumped when speech_options() reports more, so a saved answer is read again.
SPEECH_PROBE = 2
# Reads a speech model's request options from its SGLang-Omni pipeline config, without
# loading weights. Prints one line of JSON.
SPEECH_OPTIONS = """
import json, sys
from sglang_omni.config.manager import ConfigManager
config = ConfigManager.from_model_path(sys.argv[1]).config
fields = config.supported_speech_fields
custom = config.resolve_custom_voice_config()
if custom:
    voices = list(custom.speakers)
elif config.supports_uploaded_voice_references():
    voices = []
else:
    voices = None
print(json.dumps({
    "fields": None if fields is None else sorted(fields),
    "voices": voices,
    "architecture": type(config).architecture,
}))
"""


def speech_options(spec, folder):
    """What the Audio studio can send a speech model, or None if unknown.

    `kind` is "music" for a model that makes songs, otherwise "speech".
    `fields` are the request fields its pipeline takes, None for every field.
    `voices` are the voices it names. An empty list means it speaks only in its
    default voice or one uploaded to the server, as voice-cloning models do.
    None means it names none and may take others. The answer is kept for the
    runtime it came from, so a restart doesn't import SGLang-Omni again."""
    environment = spec["environment"]["path"]
    cache = folder / "speech.json"
    saved = read_json(cache)
    if (
        saved
        and saved.get("environment") == environment
        and saved.get("probe") == SPEECH_PROBE
    ):
        return saved.get("options")
    base = folder.parent.parent
    env = native.environment(base)
    env.update(HF_HUB_OFFLINE="1", CUDA_VISIBLE_DEVICES="")
    python = (base / environment).resolve() / "bin/python"
    try:
        found = native.run(
            [python, "-I", "-c", SPEECH_OPTIONS, folder / "weights"],
            env,
            "Speech options",
            180,
        )
        options = json.loads(found.splitlines()[-1])
    except native.Stopped:
        raise
    except (RuntimeError, ValueError, IndexError):
        return None
    if not isinstance(options, dict):
        return None
    names = (options.get(key) for key in ("fields", "voices"))
    if not all(
        value is None
        or (isinstance(value, list) and all(isinstance(v, str) for v in value))
        for value in names
    ):
        return None
    options = {
        "kind": "music" if options.get("architecture") in MUSIC else "speech",
        "fields": options.get("fields"),
        "voices": options.get("voices"),
    }
    native.write_record(
        cache, {"environment": environment, "probe": SPEECH_PROBE, "options": options}
    )
    return options


# Bumped when engine_stages() chooses differently, so a saved answer is read again.
CACHE_PROBE = 1
# Reads which stages of a pipeline run an SGLang engine that takes what it finds free.
# The models listed size their own cache. Prints one line of JSON.
CACHE_STAGES = """
import json, sys
from sglang_omni.cli.serve import engine_stage_names
from sglang_omni.config.manager import ConfigManager
config = ConfigManager.from_model_path(sys.argv[1], variant=sys.argv[2] or None).config
own = {
    "FunCosyVoice3SGLangModel",
    "HaruForConditionalGeneration",
    "NemotronVoiceChatForCausalLM",
    "YuE2ForCausalLM",
    "Zonos3ForCausalLM",
}
names = []
if type(config).architecture not in own:
    engines = {stage.name: stage.engine for stage in config.stages}
    for name in engine_stage_names(config):
        sizes = ("kv_cache_bytes", "max_total_tokens")
        if all(getattr(engines[name], size, None) is None for size in sizes):
            names.append(name)
print(json.dumps(names))
"""


def engine_stages(spec, folder):
    """The stages of an SGLang-Omni model whose cache and requests to limit, or [] if
    unknown.

    The answer is kept for the runtime it came from."""
    environment = spec["environment"]["path"]
    # As --text-only chooses it. Another variant's stages would stop the launch.
    variant = "text" if spec.get("omni_text_only") else ""
    key = {"environment": environment, "variant": variant, "probe": CACHE_PROBE}
    cache = folder / "cache.json"
    saved = read_json(cache)
    if saved and all(saved.get(name) == value for name, value in key.items()):
        return saved.get("stages") or []
    base = folder.parent.parent
    env = native.environment(base)
    env.update(HF_HUB_OFFLINE="1", CUDA_VISIBLE_DEVICES="")
    python = (base / environment).resolve() / "bin/python"
    try:
        found = native.run(
            [python, "-I", "-c", CACHE_STAGES, folder / "weights", variant],
            env,
            "Cache stages",
            180,
        )
        stages = json.loads(found.splitlines()[-1])
    except native.Stopped:
        raise
    except (RuntimeError, ValueError, IndexError):
        return []
    if not isinstance(stages, list) or not all(
        isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9_-]+", name)
        for name in stages
    ):
        return []
    native.write_record(cache, {**key, "stages": stages})
    return stages


def diffusion_model_id(card):
    """The name SGLang Diffusion knows a checkpoint by: its repository's own name."""
    return card["repo"].rstrip("/").split("/")[-1]


# Bumped when image_options() reports more, so a saved answer is read again.
IMAGE_PROBE = 1
# Reads an image model's tasks and default settings the way SGLang Diffusion resolves
# them at launch, without loading weights. Prints one line of JSON. Some pipelines
# import only with a GPU visible, so it runs with the worker's GPUs.
IMAGE_OPTIONS = """
import json, sys
from sglang.multimodal_gen.registry import get_model_info
info = get_model_info(sys.argv[1], model_id=sys.argv[2])
params = info.sampling_param_cls()
def read(name):
    value = getattr(params, name, None)
    if value is None:
        value = getattr(type(params), "_default_" + name, None)
    ok = isinstance(value, (int, float)) and not isinstance(value, bool)
    return value if ok else None
print(json.dumps({
    "tasks": [t.name for t in info.pipeline_config_cls().get_supported_task_types()],
    "steps": read("num_inference_steps"),
    "guidance": read("guidance_scale"),
    "true_cfg": read("true_cfg_scale"),
    "width": read("width"),
    "height": read("height"),
}))
"""
IMAGE_TASKS = {"T2I", "I2I", "TI2I"}


def image_options(spec, folder):
    """What the Image studio can ask an image model, or None if unknown.

    `tasks` are the image tasks its pipeline runs: T2I makes an image from text,
    I2I changes an image, TI2I does either. The rest are its default steps,
    guidance, true CFG scale, width and height, each None where the pipeline sets
    none. The answer is kept for the runtime and checkpoint it came from."""
    environment = spec["environment"]["path"]
    model_id = diffusion_model_id(spec["card"])
    key = {"environment": environment, "probe": IMAGE_PROBE, "model_id": model_id}
    cache = folder / "image.json"
    saved = read_json(cache)
    if saved and all(saved.get(k) == v for k, v in key.items()):
        return saved.get("options")
    base = folder.parent.parent
    env = native.environment(base)
    env.update(
        HF_HUB_OFFLINE="1", CUDA_VISIBLE_DEVICES=",".join(map(str, spec["gpus"]))
    )
    python = (base / environment).resolve() / "bin/python"
    try:
        found = native.run(
            [python, "-I", "-c", IMAGE_OPTIONS, folder / "weights", model_id],
            env,
            "Image options",
            300,
        )
        options = json.loads(found.splitlines()[-1])
    except native.Stopped:
        raise
    except (RuntimeError, ValueError, IndexError):
        return None
    if not isinstance(options, dict):
        return None
    tasks = options.get("tasks")
    if not (
        isinstance(tasks, list)
        and all(isinstance(t, str) for t in tasks)
        and IMAGE_TASKS & set(tasks)
    ):
        return None
    number = (int, float)
    options = {
        "tasks": [t for t in tasks if t in IMAGE_TASKS],
        **{
            k: v if isinstance(v, number) and not isinstance(v, bool) else None
            for k, v in options.items()
            if k in ("steps", "guidance", "true_cfg", "width", "height")
        },
    }
    native.write_record(cache, {**key, "options": options})
    return options


# Bumped when chat_options() reports more, so a saved answer is read again.
CHAT_PROBE = 1
# Reads how a text model thinks from its chat template, without loading weights. The
# template is rendered as SGLang renders it, because templates differ in the efforts they
# take and some fail on one they don't know. Prints one line of JSON.
CHAT_OPTIONS = """
import json, sys
from sglang.srt.hf_transformers import get_tokenizer
from sglang.srt.parser import template_detection as detection
tokenizer = get_tokenizer(sys.argv[1])
template = getattr(tokenizer, "chat_template", None)
force, config = detection.detect_reasoning_pattern(template)
context = detection.build_detection_context(template, tokenizer, config, force)
parser = context and detection.match_rules(
    context, detection.REASONING_PARSER_RULES, "reasoning parser"
)
tools = context and detection.match_rules(
    context, detection.TOOL_CALL_PARSER_RULES, "tool-call parser"
)
def render(**options):
    try:
        return tokenizer.apply_chat_template(
            [{"role": "user", "content": "Hello"}],
            tokenize=False,
            add_generation_prompt=True,
            **options,
        )
    except Exception:
        return None
def toggled(on, **options):
    return render(enable_thinking=on, thinking=on, **options)
levels = ("minimal", "low", "medium", "high", "xhigh", "max")
usual = render()
answer = None
if usual is not None:
    on, off = toggled(True), toggled(False)
    switch = None
    if on is not None and off is not None and on != off:
        switch = "toggle"
    else:
        on, off = usual, render(reasoning_effort="none")
    seen = {level: toggled(True, reasoning_effort=level) for level in levels}
    seen = {level: text for level, text in seen.items() if text is not None}
    # A template that takes any word would take a wrong one, so keep to the usual three.
    odd = toggled(True, reasoning_effort="mindcluster")
    if odd is not None and "mindcluster" in odd:
        efforts = [level for level in ("low", "medium", "high") if level in seen]
    else:
        efforts = []
        for level in ("high", "medium", "low", "xhigh", "max", "minimal"):
            if level in seen and seen[level] not in [seen[e] for e in efforts]:
                efforts.append(level)
        if len(efforts) < 2:
            efforts = []
    # Some templates take one effort by another name, which SGLang fills in for "low".
    # Any other effort is what they do anyway.
    if not efforts and config is not None and config.effort_kwarg:
        efforts, seen = ["low", "high"], {"high": on}
    if (
        switch is None
        and efforts
        and off is not None
        and "mindcluster" not in (odd or "")
        and off not in [seen.get(e) for e in efforts]
    ):
        switch = "effort"
    if switch:
        thinking = "switchable"
        usually = (
            "off"
            if usual == off
            else next((e for e in efforts if seen.get(e) == usual), "on")
        )
    else:
        thinking = "always" if parser else "never"
        usually = next((e for e in efforts if seen.get(e) == usual), None)
    if thinking == "never":
        efforts = []
        usually = None
    answer = {
        "thinking": thinking,
        "switch": switch,
        "efforts": [level for level in levels if level in efforts],
        "default": usually,
        "tools": bool(tools),
    }
print(json.dumps(answer))
"""


def chat_options(spec, folder):
    """What the Chat studio can ask a text model, or None if unknown.

    `thinking` is "never", "always" or "switchable". `switch` says how to turn it on and
    off: "toggle" for the template's own switch, or "effort". `efforts` are the levels the
    template takes, and `default` is the level it uses when none is asked for, or "on" or
    "off". `tools` is whether SGLang can read the model's tool calls. The answer is kept
    for the runtime and tokenizer it came from."""
    environment = spec["environment"]["path"]
    card = spec.get("card") or {}
    tokenizer = folder / "weights"
    if card.get("quantization") == "gguf":
        tokenizer = folder / "parts/tokenizer/weights"
    elif spec.get("standard_tokenizer"):
        tokenizer = folder / "tokenizer"
    key = {
        "environment": environment,
        "probe": CHAT_PROBE,
        "revision": spec.get("revision", ""),
    }
    cache = folder / "chat.json"
    saved = read_json(cache)
    if saved and all(saved.get(k) == v for k, v in key.items()):
        return saved.get("options")
    base = folder.parent.parent
    env = native.environment(base)
    env.update(HF_HUB_OFFLINE="1", CUDA_VISIBLE_DEVICES="")
    python = (base / environment).resolve() / "bin/python"
    try:
        found = native.run(
            [python, "-I", "-c", CHAT_OPTIONS, tokenizer], env, "Chat options", 180
        )
        options = json.loads(found.splitlines()[-1])
    except native.Stopped:
        raise
    except (RuntimeError, ValueError, IndexError):
        return None
    if not isinstance(options, dict):
        return None
    efforts = options.get("efforts")
    if (
        options.get("thinking") not in ("never", "always", "switchable")
        or options.get("switch") not in (None, "toggle", "effort")
        or not isinstance(efforts, list)
        or not all(isinstance(effort, str) for effort in efforts)
        or not isinstance(options.get("tools"), bool)
        or not isinstance(options.get("default"), (str, type(None)))
    ):
        return None
    options = {
        k: options.get(k) for k in ("thinking", "switch", "efforts", "default", "tools")
    }
    native.write_record(cache, {**key, "options": options})
    return options


def context_length(spec):
    """The context a running text worker serves, from its own model list, or None."""
    request = urllib.request.Request(spec["url"] + "/v1/models")
    if spec.get("key"):
        request.add_header("Authorization", "Bearer " + spec["key"])
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            rows = json.load(response).get("data")
        length = rows[0].get("max_model_len")
    except (OSError, ValueError, AttributeError, IndexError, KeyError, TypeError):
        return None
    return length if type(length) is int and length > 0 else None


def stored_json(folder, name):
    """A JSON file of a deployment's checkpoint, or {} when it has none by that name."""
    path = folder / "weights" / name
    return json.loads(path.read_text()) if path.is_file() else {}


def stored_weights(folder, config=None):
    """Bytes of the weights a deployment loads, with its adapters and draft. `config` is
    the config.json of a speech, music or omni model."""

    def files(part):
        return {
            path.relative_to(folder / part).as_posix(): {"size": path.stat().st_size}
            for path in (folder / part).rglob("*")
            if path.is_file()
        }

    return sum(
        provisioning.weight_bytes(
            settings, files(part), lambda name: stored_json(folder, name)
        )
        for part, settings in (("weights", config or {}), ("parts", {}))
    )


def omni_config(folder):
    """The config.json of a speech, music or omni model, and the engines in it."""
    config = stored_json(folder, "config.json")
    return config, provisioning.engines(config, lambda n: stored_json(folder, n))


def hold_back(spec, folder, patience=15):
    """Refuse to load a model that may not fit in the memory the system also uses.

    A worker that just stopped can take a few seconds to give its memory back."""
    family = cards.canonical((spec.get("card") or {}).get("family"))
    more, config = 0, {}
    if family in cards.OMNI:
        config, inner = omni_config(folder)
        more = provisioning.more_cache(family, config, spec.get("tuning", {}), inner)
    nodes = spec.get("nodes", 1)
    weights = stored_weights(folder, config) // nodes
    for wait in range(patience, -1, -1):
        memory = system_memory()
        problem = provisioning.shortfall(
            family, weights, memory["MemAvailable"], memory["MemTotal"], more, nodes
        )
        if not problem:
            return
        if wait:
            native.stopped()
            time.sleep(1)
    raise RuntimeError(problem)


def release_files(folder):
    """Let go of the memory that holds copies of files just downloaded or checked. The
    system gives it back when programs ask, but on a DGX Spark a model bigger than its
    memory can fill it all, and CUDA then fails to start."""
    for path in folder.rglob("*"):
        if path.is_file():
            release_file(path)


def release_file(path):
    with contextlib.suppress(OSError), path.open("rb") as f:
        os.fsync(f.fileno())
        os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)


def launch(spec, folder, name, shared=False, first=False):
    """Start a worker and wait until it answers. `shared` says that its GPU uses the
    system's memory, and `first` that nobody has measured what it needs."""
    proc = None
    try:
        if shared and spec.get("nodes", 1) > 1:
            release_files(folder)
        if shared and first:
            hold_back(spec, folder)
        # A first start also compiles the kernels this machine doesn't have yet.
        patience = spec.get("startup_seconds", 2700 if first else 900)
        card = spec.get("card") or {}
        if cards.canonical(card.get("family")) in cards.OMNI:
            config, _ = omni_config(folder)
            tuning = spec.get("tuning", {})
            if card.get("family") == "omni":
                spec["omni_text_only"] = (
                    config.get("model_type") == "qwen3_omni_moe"
                    and config.get("enable_audio_output") is False
                )
            # Drama 3 ships the S2-Pro codec its vocoder and preprocessing load.
            # SGLang-Omni otherwise fetches that same file from fishaudio/s2-pro,
            # which a worker can't do offline.
            spec["omni_codec"] = (
                config.get("model_type") == "fish_omni"
                and (folder / "weights/codec.pth").is_file()
            )
            spec.pop("speech", None)
            if (
                cards.canonical(card.get("family")) in SPEAKING
                and not spec.get("omni_text_only")
                and spec.get("environment")
            ):
                options = speech_options(spec, folder)
                if options:
                    spec["speech"] = options
            for key in ("engine_stages", "cache_tokens"):
                spec.pop(key, None)
            if spec.get("environment") and (shared or "concurrency" in tuning):
                spec["engine_stages"] = engine_stages(spec, folder)
                if shared:
                    spec["cache_tokens"] = provisioning.cache_tokens(
                        cards.canonical(card["family"]), config, tuning
                    )
        if (
            spec.get("profile") == "card"
            and cards.canonical(card.get("family")) == "llm"
        ):
            spec["vision"] = reads_images(card, folder / "weights")
        spec.pop("cross_encoder", None)
        if (
            spec.get("profile") == "card"
            and cards.canonical(card.get("family")) == "rerank"
            and cross_encoder(folder / "weights")
        ):
            spec["cross_encoder"] = True
        spec.pop("standard_tokenizer", None)
        if (
            spec.get("profile") == "card"
            and cards.canonical(card.get("family")) == "llm"
            and card.get("quantization") != "gguf"
            and backend(spec) == "native"
            and standard_tokenizer(folder)
        ):
            spec["standard_tokenizer"] = True
        # `image` is a Docker worker's image, so these go by another name.
        spec.pop("image_options", None)
        if (
            spec.get("profile") == "card"
            and card.get("family") == "diffusion-media"
            and spec.get("media_kind", card.get("media_kind", "auto")) != "video"
            and spec.get("environment")
        ):
            options = image_options(spec, folder)
            if options:
                spec["image_options"] = options
        spec.pop("chat_options", None)
        text = (
            spec.get("profile") != "card"
            or cards.canonical(card.get("family")) == "llm"
        ) and spec.get("rank", 0) == 0
        if text and spec.get("environment"):
            options = chat_options(spec, folder)
            if options:
                spec["chat_options"] = options
        checkpoint = checkpoint_kernel(spec, folder / "weights")
        timed = {**spec, "startup_seconds": patience}
        # A server must not start without the cleanup below.
        with native.shielded():
            if backend(spec) == "docker":
                env = {**os.environ, "MC_WORKER_KEY": spec["key"]}
                command(
                    *docker_args(timed, folder, name, checkpoint),
                    env=env if spec.get("key") else None,
                )
            else:
                flags = server_args(timed, folder / "weights", False, checkpoint)
                proc = native.spawn(spec, folder, flags, shared)
        for _ in range(patience):
            native.stopped()
            alive = (
                proc.poll() is None
                if proc
                else command("docker", "inspect", "-f", "{{.State.Running}}", name)
                == "true"
            )
            if not alive:
                if proc and spec.get("nodes", 1) > 1:
                    reason = native.exit_reason(spec, folder, started=False)
                    if reason.endswith(" didn’t start."):
                        raise RuntimeError(reason)
                else:
                    reason = native.last_error(folder) if proc else ""
                raise RuntimeError(
                    f"Worker exited during startup: {reason}"
                    if reason
                    else "Worker exited during startup. Check CUDA and model compatibility."
                )
            if spec.get("rank", 0) > 0:
                spec["state"] = "member"
                return
            try:
                with urllib.request.urlopen(
                    spec["url"] + "/health", timeout=2
                ) as response:
                    ready = response.status == 200
            except OSError:
                ready = False
            if ready:
                if spec.get("key") and not refuses_anonymous(spec["url"]):
                    raise RuntimeError(
                        "Worker accepted a request without its key. "
                        "Any local account could use it."
                    )
                context = context_length(spec) if text else None
                if context:
                    spec["chat_options"] = {
                        **spec.get("chat_options", {}),
                        "context": context,
                    }
                spec["state"] = "ready"
                return
            time.sleep(1)
        raise RuntimeError("SGLang readiness timeout")
    except Exception:
        with native.shielded():
            if proc:
                native.stop(folder)
                proc.wait(timeout=5)
            elif backend(spec) == "docker":
                # Don't leave a server running that failed its checks.
                subprocess.run(
                    ["docker", "rm", "-f", name], check=False, capture_output=True
                )
        raise


def fetch_part(card, key, folder, check=None, inspected=None):
    """Download one checkpoint of a card into folder and check it fits the card."""
    selection = cards.checkpoints(card)[key]
    manifest = snapshot(
        selection["repo"],
        selection["revision"],
        folder,
        gguf=selection["gguf"],
        tokenizer=selection["tokenizer"],
        extra=selection["extra"],
        check=check,
        inspected=inspected,
        subfolder=selection.get("folder", ""),
    )
    if key == "target" and card["quantization"] == "int4":
        config_path = folder / "weights/config.json"
        cards.check(config_path.is_file(), "INT4 requires a checkpoint config.json")
        provisioning.check_int4(json.loads(config_path.read_text()))
    if key.startswith("adapter-") or (key == "target" and card["family"] == "lora"):
        part = card if key == "target" else card["parts"][key[len("adapter-") :]]
        provisioning.adapter_config(
            part,
            {"files": manifest["files"], "folder": folder},
            0 if key == "target" else card["max_rank"],
        )
    return manifest


def weight_names(repo, revision):
    """The tensor names a checkpoint's index lists, or None without one."""
    try:
        index = json.loads(cards.hub_file(repo, revision, cards.SHARD_INDEX))
        return list(index["weight_map"])
    except (RuntimeError, ValueError, KeyError, TypeError):
        return None


def card_layout(base, data):
    """The parts of a card's own checkpoint. Hugging Face is asked only about one this
    peer hasn't downloaded, or about files beside a GGUF that SGLang doesn't load."""
    card = cards.validate(data)
    selection = layouts.own(card)
    found = layouts.cached(base, selection)
    if found and (not card.get("gguf") or "unloaded" in found):
        return found
    repo = card["repo"]
    meta = cards.metadata(repo, card["revision"])
    selection["revision"] = meta["sha"]
    if not found:
        files = provisioning.selected(
            repo,
            meta["sha"],
            meta["siblings"],
            gguf=selection["gguf"],
            extra=selection["extra"],
            folder=selection.get("folder", ""),
        )
        config = provisioning.model_config(
            card, {"revision": meta["sha"], "files": files}
        )
        names = weight_names(repo, meta["sha"]) if cards.SHARD_INDEX in files else None
        found = layouts.parts(files, config, names=names)
    if card.get("gguf"):
        found["unloaded"] = layouts.unloaded(meta["siblings"])
    return layouts.save(base, cards.part_key(selection), found)


def with_layouts(base, result):
    """A library listing with the layouts already saved, for its first drawing."""
    if "cards" in result:
        result["layouts"] = layouts.library(base, result["cards"], read=False)
    return result


def link_snapshot(source, folder):
    """Install a verified cached checkpoint as hard links, without copying weights."""
    manifest = verify(source)
    folder.mkdir(parents=True, exist_ok=True)
    weights = folder / "weights"
    if weights.exists():
        shutil.rmtree(weights)
    shutil.copytree(source / "weights", weights, copy_function=os.link)
    # Small records are copied, so later writes in the stage never reach the cache.
    for name in ("revision", "manifest.json"):
        shutil.copyfile(source / name, folder / name)
    # When these files last went into a deployment.
    (source / "used").touch()
    return manifest


def prepare_card(card, stage, check=None, metadata=None, cached=None):
    """Assemble a card's checkpoints in stage, linking the parts in `cached`."""
    metadata, cached = metadata or {}, cached or {}
    sources = provisioning.sources_for(card)
    manifest, parts = None, {}
    roots = provisioning.layout(stage, cards.checkpoints(card))
    for key, folder in roots.items():
        if key in cached:
            result = link_snapshot(cached[key], folder)
        else:
            result = fetch_part(card, key, folder, check, metadata.get(key))
        if key == "target":
            manifest = result
            card["revision"] = result["revision"]
        else:
            parts[key] = result
            sources[key]["revision"] = result["revision"]
    manifest = {**manifest, "parts": parts}
    native.write_record(stage / "manifest.json", manifest)
    return manifest


def download_card(base, request):
    card = cards.own(cards.catalog(base, {**request, "action": "resolve"}))
    cache_download(base, card)
    return cards.catalog(base, {})


def cache_download(base, card, check=None, prepare=None):
    """Download the checkpoints of a card that are not cached yet."""
    paths = cards.cache_paths(base, card)
    cards.check(paths, "Pin all checkpoint revisions before downloading")
    (base / "hub").mkdir(exist_ok=True)
    with contextlib.ExitStack() as held:
        cached, missing = {}, {}
        for key, path in paths.items():
            lock = held.enter_context(path.with_suffix(".lock").open("a"))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                if not path.is_dir():
                    raise ValueError("This card is already downloading") from exc
                # A deployment is using this finished part.
                fcntl.flock(lock, fcntl.LOCK_SH)
            (cached if path.is_dir() else missing)[key] = path
        metadata = prepare(cached) if prepare else None
        if not missing:
            for path in cached.values():
                verify(path)
            return
        partials = {key: path.with_suffix(".partial") for key, path in missing.items()}
        if metadata is None:
            metadata = provisioning.inspect(card, cached, download_only=True)
            provisioning.disk_check(
                base, provisioning.remaining_bytes(metadata, partials)
            )
        selections = cards.checkpoints(card)
        for key, partial in partials.items():
            manifest = fetch_part(card, key, partial, check, metadata.get(key))
            if check:
                check()
            native.write_record(
                partial / "source.json",
                {
                    "repo": selections[key]["repo"],
                    "revision": selections[key]["revision"],
                    "bytes": sum(info["size"] for info in manifest["files"].values()),
                    "selection": selections[key],
                },
            )
            partial.rename(missing[key])


def remove_download(base, key):
    cards.check(re.fullmatch("[a-f0-9]{64}", key), "Invalid cached checkpoint")
    folder = base / "hub" / key
    with folder.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if folder.is_dir():
            retired = folder.with_suffix(".retired")
            if retired.exists():
                shutil.rmtree(retired)
            folder.rename(retired)
            shutil.rmtree(retired)
    return cards.catalog(base, {})


def card_stage(base, spec, card):
    # Keyed on the checkpoints, so renaming a card keeps an interrupted download.
    identity = json.dumps(cards.checkpoints(card), sort_keys=True)
    return (
        base
        / "staging"
        / (spec["id"] + "-" + hashlib.sha256(identity.encode()).hexdigest()[:16])
    )


def deployed_parts(base):
    """The checkpoints in this peer's deployments, by the key each would be cached under.
    Deploying again, with other settings or after a failure, links them."""
    found = {}
    for record in sorted((base / "models").glob("*/deployment.json")):
        try:
            selections = cards.checkpoints(json.loads(record.read_text())["card"])
        except (OSError, ValueError, KeyError):
            continue
        for part, folder in provisioning.layout(record.parent, selections).items():
            if (folder / "manifest.json").is_file():
                found.setdefault(cards.part_key(selections[part]), folder)
    return found


def deployed_model(base, repo, revision):
    """A deployment that has a built-in model's files at this commit."""
    for path in sorted((base / "models").glob("*/manifest.json")):
        with contextlib.suppress(OSError, ValueError, KeyError):
            manifest = json.loads(path.read_text())
            built_in = json.loads((path.parent / "deployment.json").read_text())
            if (manifest["repo"], manifest["revision"]) == (repo, revision) and (
                built_in["profile"] != "card"
            ):
                return path.parent
    return None


def cached_parts(base, card):
    """The card's checkpoints this peer has, by part: downloaded or in a deployment."""
    cards.migrate(base, [card])
    paths = cards.cache_paths(base, card) or {}
    return present(paths, deployed_parts(base) if paths else {})


def present(paths, deployed):
    """The folders that have a card's checkpoints, out of where cache_paths() says they
    would be and what deployed_parts() found."""
    found = {}
    for key, path in paths.items():
        if (path / "manifest.json").is_file():
            found[key] = path
        elif path.name in deployed:
            found[key] = deployed[path.name]
    return found


def modified(path):
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return None


def library_state(base, engines):
    """Changes whenever library() could give another answer. A download arrives in the
    cache by a rename, and a deployment replaces its whole folder."""
    omni = sorted(map(str, (base / "runtimes").glob("*/*/omni/*/ready.json")))
    return (
        modified(base / "cards.json"),
        modified(base / "hub"),
        [(str(p), modified(p)) for p in sorted((base / "models").glob("*/*.json"))],
        engines,
        omni,
    )


def library(base, engines):
    """What this machine could load without downloading anything, and the memory each
    model would take: its saved cards that are models, and its deployments.

    `engines` is what engine.installed() found."""

    def size(family, weights):
        need = provisioning.expected(family, weights)
        mib = provisioning.MIB
        return {"weights_mib": weights // mib, "required_mib": -(-need // mib)}

    def weights(family, folder):
        omni = family in cards.OMNI
        return stored_weights(
            folder, stored_json(folder, "config.json") if omni else {}
        )

    path = base / "cards.json"
    saved = json.loads(path.read_text()) if path.is_file() else {}
    saved = {key: cards.current(card) for key, card in saved.items()}
    deployed = deployed_parts(base)
    found = {}
    for key, card in saved.items():
        family = card.get("family")
        if family in cards.AUXILIARY:
            continue
        entry = found[key] = {
            "card": {
                "id": key,
                "family": family,
                "adapters": card.get("adapters") or [],
                "media_kind": card.get("media_kind") or "auto",
            },
            "downloaded": False,
        }
        with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
            # With its adapters and draft, which it can't be deployed without.
            paths = cards.cache_paths(base, cards.resolve(card, saved)) or {}
            parts = present(paths, deployed)
            if not paths or len(parts) < len(paths):
                continue
            total = sum(
                weights(family if part == "target" else "", folder)
                for part, folder in parts.items()
            )
            entry.update(size(family, total), downloaded=True)
            if family == "llm":
                entry["vision"] = reads_images(card, parts["target"] / "weights")
            entry["sglang_version"] = engine.usable(base, family, engines)
    deployments = {}
    for record in sorted((base / "models").glob("*/deployment.json")):
        with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
            card = json.loads(record.read_text()).get("card") or {}
            family = cards.canonical(card.get("family"))
            if card:
                total = weights(family, record.parent)
            else:
                # GPT-OSS's repository has a second copy in a folder SGLang doesn't load.
                files = (record.parent / "weights").glob("*.safetensors")
                total = sum(file.stat().st_size for file in files)
            deployments[record.parent.name] = size(family, total)
    return {"cards": found, "deployments": deployments}


def stage_card(base, card, stage, metadata=None):
    """Link cached checkpoints into stage without the Hub, and download the rest."""
    metadata = metadata or {}
    paths = cards.cache_paths(base, card) or {}
    deployed = deployed_parts(base) if paths else {}
    with contextlib.ExitStack() as held:
        cached = {}
        for key, path in paths.items():
            if path.is_dir():
                lock = held.enter_context(path.with_suffix(".lock").open("a"))
                fcntl.flock(lock, fcntl.LOCK_SH)
                if (path / "manifest.json").is_file():
                    cached[key] = path
                    continue
            if path.name in deployed:
                cached[key] = deployed[path.name]
                continue
            if "folder" in metadata.get(key, {}):
                raise ValueError(
                    "Cached weights were removed. Deploy again to download."
                )
        return prepare_card(card, stage, metadata=metadata, cached=cached)


def worker(action, spec, base):
    if action == "checkpoint":
        return peers.lend(base, spec["key"], deployed_parts(base))
    if action == "download-run":
        downloads.run(base, spec["key"], cache_download)
        return {"done": True}
    if action == "cards":
        request = spec.get("action", "list")
        if request == "downloads":
            return downloads.listing(base, spec.get("active", ""))
        if request in ("start-download", "resume-download"):
            return downloads.enqueue(base, spec)
        if request in ("pause-download", "cancel-download"):
            downloads.control(base, spec)
            return downloads.listing(base, spec.get("active", ""))
        if spec.get("action") == "download":
            return download_card(base, spec)
        if spec.get("action") == "remove-download":
            return with_layouts(base, remove_download(base, spec["id"]))
        if request == "layout":
            return card_layout(base, spec["card"])
        if request == "layouts":
            return {"layouts": layouts.library(base, cards.catalog(base, {})["cards"])}
        return with_layouts(base, cards.catalog(base, spec))
    if action == "huggingface":
        request = spec.get("action")
        if request == "token":
            return cards.token_status(base)
        if request == "save-token":
            return cards.save_token(base, spec.get("token"))
        if request == "remove-token":
            return cards.remove_token(base)
        result = cards.huggingface(spec)
        if spec.get("architecture") and "revision" in result:
            repo = cards.source(spec)["repo"]
            for filename in ("config.json", "model_index.json"):
                config = provisioning.model_config(
                    {"repo": repo},
                    {"revision": result["revision"], "files": {filename: {}}},
                    filename,
                )
                if isinstance(config, dict) and config:
                    result.update(diagnostics.architecture(config))
                    if filename == "config.json":
                        result["vision"] = cards.vision(config)
                        result["drafts"] = cards.builtin_drafts(
                            config,
                            result["model_folders"],
                            weight_names(repo, result["revision"]),
                        )
                    break
        return result
    if action == "card-plan":
        card = cards.deployment(spec["card"])
        cached = cached_parts(base, card)
        machines = spec["peers"]
        paths = cards.cache_paths(base, card) or {}
        for peer in machines.values():
            # Other machines name the checkpoints they have by folder.
            stored = peer.get("stored") or []
            peer["cached"] = [key for key, path in paths.items() if path.name in stored]
        if spec["local"] in machines:
            machines[spec["local"]]["cached"] = list(cached)
        return provisioning.plan(
            card, provisioning.inspect(card, cached, spec=spec), spec, machines
        )
    if action == "validate-card":
        return cards.deployment(spec)
    if action == "engine-release":
        return engine.newest()
    if action == "engine-update":
        return engine.update(base, spec["version"], hardware())
    if action == "hardware":
        return {**hardware(), "disk_free": shutil.disk_usage(base).free}
    alias = spec["id"]
    # The daemon's key for this worker. A launch passes it to the server.
    key = spec.get("key", "")
    imported = base / "imports" / alias
    if action == "verify":
        return verify(imported)
    name = container_name(base, alias)
    folder = base / "models" / alias
    previous = base / "previous" / alias
    folder.parent.mkdir(exist_ok=True)
    previous.parent.mkdir(exist_ok=True)
    if action == "worker-details":
        if spec["detail"] == "weights":
            result = diagnostics.weights(folder, inspect=True)
            rollback = diagnostics.weights(previous)
            if rollback:
                result["previous"] = rollback
            return result
        if spec["detail"] == "speculation":
            return diagnostics.speculation(spec["port"])
        container = name if backend(spec) == "docker" else None
        path = base / "logs" / (alias + ".log")
        return {
            "startup": diagnostics.log(folder, container),
            "failed_startup": diagnostics.tail(path),
        }
    if action == "member":
        if not alive(spec, base):
            raise RuntimeError("Worker exited")
        return spec
    if action == "stop":
        with native.shielded():
            stop_worker(spec, folder, name)
        spec["state"] = "stopped"
        return spec
    host = hardware()
    if not host["gpus"]:
        raise ValueError(
            "NVIDIA GPU unavailable. Check nvidia-smi and the NVIDIA driver."
        )
    shared, first = host.get("unified", False), spec.pop("first_launch", False)
    # Whether the deployment this one replaces can run, if this one doesn't start.
    restore = spec.pop("restore", True)
    split = spec.get("nodes", 1) > 1
    if spec.get("card") and action in ("deploy", "start", "load", "rollback"):
        (base / "logs" / (alias + ".log")).unlink(missing_ok=True)
    if action == "deploy":
        card = spec.get("card")
        if spec["profile"] == "card":
            card = spec["card"] = cards.deployment(card)
            profile = {"repo": card["repo"], "schema": False}
        else:
            profile = PROFILES[spec["profile"]]
        spec["schema"] = profile["schema"]
        validate_layout(spec)
        spec["runtime"] = backend(spec)
        if card:
            cached = cached_parts(base, card)
            metadata, config, draft = provisioning.inspect(card, cached, spec=spec)
            if card.get("media_kind") == "auto":
                task = metadata["target"].get("task")
                if task in (
                    "text-to-image",
                    "image-to-image",
                    "text-to-video",
                    "image-to-video",
                    "video-to-video",
                ):
                    spec["media_kind"] = task.rsplit("-", 1)[-1]
                earlier = metadata["target"].get("folder", base) / "deployment.json"
                if not task and earlier.is_file():
                    kind = json.loads(earlier.read_text()).get("media_kind")
                    if kind:
                        spec["media_kind"] = kind
            settings = provisioning.tuning(card, config, spec.get("tuning", {}))
            current = provisioning.evaluate(
                card,
                metadata,
                config,
                draft,
                settings,
                host,
                spec["gpus"],
                spec["runtime"],
                spec.get("install", "auto"),
                spec.get("replacing_live", False),
                spec.get("nodes", 1),
                spec.get("pp", 1),
            )
            cards.check(not current["errors"], " ".join(current["errors"]))
            if shared and first and not spec.get("replacing_live"):
                # Before a download that can take hours. launch() checks again.
                problem = provisioning.shortfall(
                    card["family"],
                    current["loaded"],
                    host["available_mib"],
                    host["ram_mib"],
                    current["more_cache"],
                    spec.get("nodes", 1),
                )
                cards.check(not problem, problem)
            stage = card_stage(base, spec, card)
            provisioning.disk_check(
                base,
                provisioning.remaining_bytes(
                    metadata, provisioning.layout(stage, metadata)
                ),
            )
            provisioning.pin_revisions(card, metadata)
            if "tuning" in spec:
                spec["tuning"] = settings
                spec["capacity"] = settings.get("concurrency", spec["capacity"])
        if spec["runtime"] == "native":
            if "image" in spec:
                raise ValueError("An image requires the Docker runtime")
            spec["environment"] = native.prepare(base, spec)
            spec["sglang_version"] = spec["environment"]["version"]
            native.prepare_kernels(
                base, spec, bool(card) and provisioning.needs_moe_kernel(card, config)
            )
        else:
            image = spec.get("image", "lmsysorg/sglang:latest-cu130")
            if not re.fullmatch(
                r"lmsysorg/sglang(:[a-zA-Z0-9._-]+|@sha256:[0-9a-f]{64})", image
            ):
                raise ValueError("Use a tagged or digest-pinned SGLang image")
            command("docker", "pull", image)
            spec["image"] = command(
                "docker", "image", "inspect", "-f", "{{index .RepoDigests 0}}", image
            )
        if spec.get("import", False):
            cards.check(not card, "Model cards require Hub provisioning")
            stage = imported
            manifest = verify(stage)
            if manifest["repo"] != profile["repo"]:
                raise ValueError("Profile mismatch")
        else:
            revision = spec.get("revision", "main")
            if not card:
                identity = profile["repo"] + revision
                stage = (
                    base
                    / "staging"
                    / (alias + "-" + hashlib.sha256(identity.encode()).hexdigest()[:16])
                )
            here = None if card else deployed_model(base, profile["repo"], revision)
            if card:
                manifest = stage_card(base, card, stage, metadata)
                # Other machines go by these keys to tell what this one has to fetch.
                kept = map(cards.part_key, cards.checkpoints(card).values())
                native.write_record(stage / "checkpoints.json", sorted(set(kept)))
            elif here:
                manifest = link_snapshot(here, stage)
            else:
                manifest = snapshot(profile["repo"], revision, stage)
        spec["revision"] = manifest["revision"]
        save_deployment(stage / "deployment.json", spec)
    elif action == "rollback":
        stage = previous
        verify(stage)
        spec = read_deployment(stage / "deployment.json", key)
    else:
        if action != "load":
            # The files of a split model were checked moments ago, as they arrived.
            verify(folder)
        spec = read_deployment(folder / "deployment.json", key)
        launch(spec, folder, name, shared, first)
        return spec
    backup = base / "staging" / (alias + "-retired")
    backup.parent.mkdir(exist_ok=True)
    if backup.exists():
        raise RuntimeError(
            "Previous deployment interrupted. Inspect staging before continuing."
        )
    native.stopped()
    # Swapping folders must finish once begun, or staging blocks the next deployment.
    with native.shielded():
        had_old = folder.exists()
        if had_old:
            old_spec = read_deployment(folder / "deployment.json", key)
            stop_worker(old_spec, folder, name)
            folder.rename(backup)
    try:
        with native.shielded():
            stage.rename(folder)
        if split:
            # The daemon asks to load it once every machine has its files.
            spec["state"] = "waiting"
        else:
            launch(spec, folder, name, shared, first)
    except Exception as exc:
        with native.shielded():
            if spec.get("card"):
                try:
                    log = diagnostics.log(
                        folder, name if backend(spec) == "docker" else None
                    )
                    if log:
                        path = base / "logs" / (alias + ".log")
                        path.parent.mkdir(exist_ok=True)
                        path.write_text(log)
                except (OSError, subprocess.SubprocessError):
                    pass
            if folder.exists() and backend(spec) == "docker":
                subprocess.run(
                    ["docker", "rm", "-f", name], check=False, capture_output=True
                )
            if folder.exists():
                folder.rename(stage)
            if had_old:
                backup.rename(folder)
        if had_old and restore:
            # The daemon drained this worker before the swap. Report the state
            # of the restarted deployment, including the failed upgrade reason.
            reason = failure_message(exc, action).rstrip(".")
            try:
                launch(old_spec, folder, name, shared)
            except native.Stopped:
                raise
            except Exception as again:  # noqa: BLE001 - report both failures
                old_spec["state"] = "failed"
                old_spec["error"] = (
                    f"{reason}. The previous deployment didn’t start again either: "
                    f"{failure_message(again, 'start')}"
                )
                return old_spec
            old_spec["error"] = f"{reason}. Previous deployment restored."
            return old_spec
        raise
    with native.shielded():
        if had_old:
            if previous.exists():
                shutil.rmtree(previous)
            backup.rename(previous)
    return spec


def failure_message(exc, action):
    if isinstance(exc, (ValueError, RuntimeError)):
        return str(exc)
    return type(exc).__name__ + " during " + action


def answer(job, reply):
    """Give the daemon the job's result. If the daemon has exited, nothing will read it,
    so the job file is removed instead. It can hold a worker's key."""
    if native.orphaned():
        job.unlink(missing_ok=True)
    else:
        job.write_text(json.dumps(reply))


def main(argv):
    native.tether()
    if argv[1] == "monitor":
        # The daemon closes the pipe, or exits and signals this process.
        with contextlib.suppress(native.Stopped, BrokenPipeError):
            monitor(Path(argv[2]).parent)
        sys.exit(0)
    job = Path(argv[2])
    try:
        cards.use_token(job.parent)
        spec = json.loads(job.read_text())
        peers.use(job.parent, spec.pop("lenders", None))
        answer(job, worker(argv[1], spec, job.parent))
    except Exception as exc:  # noqa: BLE001 - return a sanitized error through the private job file
        msg = failure_message(exc, argv[1])
        invalid = argv[1] in (
            "cards",
            "validate-card",
            "huggingface",
        ) and isinstance(exc, (KeyError, ValueError, TypeError, AttributeError))
        answer(job, {"error": msg, "invalid": invalid})
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv)
