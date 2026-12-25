from common import *

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import io
import shutil
import signal
import threading
import time
import worker
from functools import partial
from unittest.mock import Mock, patch

root = Path(tmp.name)
weights = root / "weights"
weights.mkdir()
f = weights / "model.safetensors"
f.write_bytes(b"model")
(root / "manifest.json").write_text(
    json.dumps({"files": {f.name: {"size": 5, "sha256": worker.digest(f)}}})
)
worker.verify(root)
f.write_bytes(b"wrong")
try:
    worker.verify(root)
except ValueError:
    pass
else:
    raise AssertionError("corruption accepted")
# Files are checked several at a time, and the ones in a checkpoint's parts with them.
many = root / "many"
for folder in (many, many / "parts/draft"):
    (folder / "weights").mkdir(parents=True)
    found = {}
    for number in range(3):
        file = folder / f"weights/{number}.safetensors"
        file.write_bytes(bytes([number]) * 5)
        found[file.name] = {"size": 5, "sha256": worker.digest(file)}
    (folder / "manifest.json").write_text(json.dumps({"files": found}))
whole = {"files": found, "parts": {"draft": {"files": found}}}
(many / "manifest.json").write_text(json.dumps(whole))
together, digest = threading.Barrier(3, timeout=10), worker.digest
with (
    patch.object(worker, "readers", return_value=3),
    patch.object(worker, "digest", lambda *a: together.wait() + 1 and digest(*a)),
):
    assert worker.verify(many) == whole
(many / "parts/draft/weights/1.safetensors").write_bytes(b"wrong")
try:
    worker.verify(many)
except ValueError as e:
    assert str(e) == "Model checksum mismatch: 1.safetensors", e
else:
    raise AssertionError("corruption in a part accepted")
for kind, cores, expected in (
    ("0\n", 20, 8),
    ("0\n", 6, 3),
    ("0\n", 1, 1),
    ("1\n", 20, 1),
):
    with (
        patch.object(worker.Path, "read_text", return_value=kind),
        patch.object(worker.os, "cpu_count", return_value=cores),
    ):
        assert worker.readers(root) == expected
with patch.object(worker.Path, "read_text", side_effect=FileNotFoundError):
    assert worker.readers(root) >= 1
# Stopping doesn't wait for the files under way. These hold nothing, but take minutes.
for number in range(3):
    with (many / f"weights/{number}.safetensors").open("wb") as file:
        file.truncate(1 << 38)
    found[f"{number}.safetensors"]["size"] = 1 << 38
(many / "manifest.json").write_text(json.dumps({"files": found}))


def interrupt(*_):
    raise worker.native.Stopped()


before = signal.signal(signal.SIGALRM, interrupt)
signal.setitimer(signal.ITIMER_REAL, 0.2)
began = time.monotonic()
try:
    worker.verify(many)
except worker.native.Stopped:
    assert time.monotonic() - began < 3
else:
    raise AssertionError("an interrupted check went on")
signal.signal(signal.SIGALRM, before)
shutil.rmtree(many)
spec = dict(
    id="qwen",
    gpus=[0, 1],
    image="lmsysorg/sglang@sha256:" + "a" * 64,
    port=30100,
    profile="qwen3",
)
args = worker.docker_args(spec, root, "test")
assert (
    args[args.index("--tp-size") + 1] == "2"
    and "--tp" not in args
    and "--pp" not in args
)
assert "127.0.0.1:30100:30000" in args and "--enable-response-store" not in args
multi = worker.docker_args(
    dict(spec, nodes=2, rank=1, rendezvous="host:5000", pp=2), root, "test"
)
assert (
    multi[multi.index("--node-rank") + 1] == "1"
    and multi[multi.index("--tp-size") + 1] == "2"
)
assert not worker.PROFILES["gpt-oss"]["schema"]


# A second, incompatible checkpoint is published under original/. Only
# provision the files consumed by the top-level Transformers index.
def shard(name):
    return {
        "rfilename": name,
        "size": 5,
        "lfs": {"sha256": worker.hashlib.sha256(b"model").hexdigest()},
    }


meta = {
    "sha": "b" * 40,
    "siblings": [shard("model.safetensors"), shard("original/model.safetensors")],
}
with (
    patch.object(worker.urllib.request, "urlopen") as hub,
    patch.object(worker, "fetch") as fetch,
):
    hub.return_value.__enter__.return_value.read.return_value = json.dumps(meta)
    fetch.side_effect = lambda source, path, *args: path.write_bytes(b"model")
    manifest = worker.snapshot("openai/gpt-oss-120b", meta["sha"], root / "oss")
    assert list(manifest["files"]) == ["model.safetensors"] and fetch.call_count == 1
    (root / "oss/weights/tokenizer.json").write_text('{"model":{"vocab":{"a":0}}}')
    try:
        worker.native.harmony_vocab(root / "oss")
    except ValueError as exc:
        assert "o200k_base" in str(exc)
    else:
        raise AssertionError("invalid vocabulary accepted")

with (
    patch.object(worker, "hardware", return_value={"gpus": [1]}),
    patch.object(worker, "command", return_value="pinned"),
    patch.object(worker, "snapshot", return_value={"revision": "commit"}),
    patch.object(worker, "launch") as launch,
    patch.object(worker.subprocess, "run"),
):
    old = root / "models/qwen"
    old.mkdir(parents=True)
    (old / "deployment.json").write_text(json.dumps(dict(spec, revision="previous")))
    staging = (
        root
        / "staging"
        / ("qwen-" + worker.hashlib.sha256(b"Qwen/Qwen3-8Bmain").hexdigest()[:16])
    )
    staging.mkdir(parents=True)

    def start_candidate(candidate, folder, name, *_):
        if candidate["revision"] != "previous":
            raise RuntimeError("simulated failure")
        candidate["state"] = "ready"

    launch.side_effect = start_candidate
    restored = worker.worker("deploy", dict(spec, key="k" * 64), root)
    assert launch.call_count == 2 and restored["revision"] == "previous"
    # Both launches use the daemon's key, and the saved deployment doesn't keep it.
    assert [call.args[0]["key"] for call in launch.call_args_list] == ["k" * 64] * 2
    assert "k" * 64 not in (staging / "deployment.json").read_text()
    assert restored["state"] == "ready" and "simulated failure" in restored["error"]
    assert json.loads((old / "deployment.json").read_text())["revision"] == "previous"

# A part of a split model gets its files ready and waits. It loads when the daemon asks,
# without reading every file again, and both parts wait as long as the slower one may take.
native_spec = {k: v for k, v in spec.items() if k != "image"} | {
    "runtime": "native",
    "nodes": 2,
    "rank": 1,
    "rendezvous": "lead:28000",
}
running = Mock(poll=Mock(return_value=None))
with (
    patch.object(worker, "hardware", return_value={"gpus": [1], "unified": True}),
    patch.object(worker, "snapshot", return_value={"revision": "commit"}),
    patch.object(worker, "hold_back"),
    patch.object(worker, "verify") as verified,
    patch.object(worker.native, "prepare", return_value={"version": "1.0.0"}),
    patch.object(worker.native, "prepare_kernels"),
    patch.object(worker.native, "stop"),
    patch.object(worker.native, "spawn", return_value=running) as spawn,
):
    part = root / "split"
    staging = "part-" + worker.hashlib.sha256(b"Qwen/Qwen3-8Bmain").hexdigest()[:16]
    (part / "staging" / staging / "weights").mkdir(parents=True)
    (part / "staging" / staging / "weights/model.safetensors").write_bytes(b"model")
    ready = worker.worker("deploy", dict(native_spec, id="part"), part)
    assert ready["state"] == "waiting" and not spawn.called
    assert (part / "models/part/weights/model.safetensors").is_file()
    for first, patience in ((True, "2700"), (False, "900")):
        loaded = worker.worker("load", dict(ready, first_launch=first), part)
        assert loaded["state"] == "member" and not verified.called
        assert "startup_seconds" not in loaded
        flags = spawn.call_args.args[2]
        assert flags[flags.index("--dist-timeout") + 1] == patience
        assert flags[flags.index("--dist-init-addr") + 1] == "lead:28000"
        assert flags[flags.index("--node-rank") + 1] == "1"
    # Deploying it again uses the files it has, when it asks for the commit they are from.
    here = part / "models/part"
    (here / "weights/model.safetensors").write_bytes(b"model")
    (here / "manifest.json").write_text(
        json.dumps({"repo": "Qwen/Qwen3-8B", "revision": "b" * 40, "files": {}})
    )
    (here / "revision").write_text("b" * 40)
    snapshots = worker.snapshot.call_count
    verified.side_effect = lambda f: json.loads((f / "manifest.json").read_text())
    pinned = dict(native_spec, id="part", revision="b" * 40)
    again = worker.worker("deploy", dict(pinned), part)
    assert again["state"] == "waiting" and again["revision"] == "b" * 40
    assert worker.snapshot.call_count == snapshots
    assert (here / "weights/model.safetensors").read_bytes() == b"model"
    assert not worker.deployed_model(part, "Qwen/Qwen3-8B", "c" * 40)
# Only the machine a part runs on can say why it exited.
worker.native.server_log(part / "models/part").write_text(
    "torch.OutOfMemoryError: CUDA out of memory.\n"
)
answers = io.StringIO()
worker.monitor(part, [json.dumps({"members": [dict(ready, state="member")]})], answers)
assert json.loads(answers.getvalue()) == {
    "members": {"part": False},
    "reasons": {"part": "torch.OutOfMemoryError: CUDA out of memory."},
}
# A model on one machine gives its reason too.
alone = {"id": "part", "runtime": "native", "state": "ready", "port": 1}
answers = io.StringIO()
worker.native.server_log(part / "models/part").write_text("ValueError: bad shape\n")
worker.monitor(part, [json.dumps({"members": [alone]})], answers)
assert json.loads(answers.getvalue()) == {
    "members": {"part": False},
    "reasons": {"part": "ValueError: bad shape"},
}
# An ordinary log line says nothing about it, and a broken connection means that another
# part went first.
gloo = "RuntimeError: [/pytorch/third_party/gloo/gloo/transport/tcp/pair.cc:545] "
pair = {"members": ["a" * 24, "b" * 24], "rank": 1}
for line, reason in (
    ("[2026-12-25 11:19:10 TP1] Parameter lm_head.weight not found", ""),
    (
        gloo + "Read error [10.0.0.2]:31: Connection reset by peer.",
        "The part on aaaaaaaa",
    ),
    (gloo + "connect [10.0.0.2]:31: No route to host", gloo + "connect"),
):
    worker.native.server_log(part / "models/part").write_text(line + "\n")
    told = worker.native.exit_reason(pair, part / "models/part")
    assert told.startswith(reason) and bool(told) == bool(reason), told
three = dict(pair, members=[*pair["members"], "c" * 24])
worker.native.server_log(part / "models/part").write_text(
    gloo + "Connection closed by peer [10.0.0.2]:31.\n"
)
assert worker.native.exit_reason(three, part / "models/part") == "Another part stopped."
crash = subprocess.Popen(["false"])
crash.wait()
with (
    patch.object(worker.native, "spawn", return_value=crash),
    patch.object(worker.native, "stop"),
):
    try:
        worker.launch(dict(ready, **pair), part / "models/part", "part")
    except RuntimeError as e:
        assert str(e) == "The part on aaaaaaaa didn’t start.", e
    else:
        raise AssertionError("a part that lost another one started")

# The parts of a split model talk over the network they meet on, whatever address this
# machine's own name has. The daemon's own settings come first.
listed = [
    {"ifname": "lo", "addr_info": [{"local": "127.0.0.1"}]},
    {"ifname": "tailscale0", "addr_info": [{"local": "100.64.0.1"}]},
    {"ifname": "lan0", "addr_info": [{"local": "10.0.0.8"}, {"local": "10.0.0.1"}]},
]
with (
    patch.object(worker.native.socket, "socket") as probe,
    patch.object(worker.native.subprocess, "run") as run,
    patch.dict(os.environ),
):
    for name in ("GLOO_SOCKET_IFNAME", "NCCL_SOCKET_IFNAME", "NCCL_SOCKET_FAMILY"):
        os.environ.pop(name, None)
    run.return_value.stdout = json.dumps(listed)
    source = probe.return_value.__enter__.return_value.getsockname
    network = partial(worker.native.meeting_network, {"rendezvous": "10.0.0.2:28000"})
    source.return_value = ("10.0.0.1", 5)
    assert network() == {
        "GLOO_SOCKET_IFNAME": "lan0",
        "NCCL_SOCKET_IFNAME": "=lan0",
        "NCCL_SOCKET_FAMILY": "AF_INET",
    }
    split = dict(spec, nodes=2, rank=1, rendezvous="10.0.0.2:28000")
    assert "GLOO_SOCKET_IFNAME=lan0" in worker.docker_args(split, root, "split")
    assert not any("IFNAME" in a for a in worker.docker_args(spec, root, "one"))
    os.environ["NCCL_SOCKET_IFNAME"] = "=fast0"
    assert network()["NCCL_SOCKET_IFNAME"] == "=fast0"
    for address in ("127.0.0.1", "10.9.9.9"):
        source.return_value = (address, 5)
        assert network() == {}
    run.side_effect = FileNotFoundError("ip")
    source.return_value = ("10.0.0.1", 5)
    assert network() == {}

# Downloads resume after a connection drops mid-transfer, and report curl's
# error once attempts stop making progress.
curl_bin = root / "curl-bin"
curl_bin.mkdir()
(curl_bin / "curl").write_text("""#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
cat > /dev/null
[ -e "$out.never" ] || printf 12345 >> "$out"
[ "$(wc -c < "$out" 2>/dev/null || echo 0)" -ge 15 ] && exit 0
echo "curl: (56) Recv failure: Connection reset by peer https://cdn.example/signed?token=x" >&2
exit 56
""")
(curl_bin / "curl").chmod(0o755)
with (
    patch.dict(os.environ, PATH=f"{curl_bin}:{os.environ['PATH']}"),
    patch.object(worker.time, "sleep") as pause,
):
    part = root / "model.safetensors.part"
    worker.fetch("https://example/x", part, 15, {}, "model.safetensors")
    assert part.read_bytes() == b"12345" * 3 and pause.call_count == 2
    worker.fetch("https://example/x", part, 15, {}, "model.safetensors")
    assert part.stat().st_size == 15
    stuck = root / "stuck.safetensors.part"
    stuck.write_bytes(b"12")
    (root / "stuck.safetensors.part.never").touch()
    try:
        worker.fetch("https://example/x", stuck, 15, {}, "stuck.safetensors")
    except RuntimeError as e:
        message = str(e)
        assert (
            "Recv failure" in message and "[url]" in message and "token" not in message
        ), message
        assert (
            message.startswith("Downloading stuck.safetensors failed")
            and "Deploy again" in message
        )
    else:
        raise AssertionError("stalled download accepted")

# A native worker that exits during startup reports the server's last line.
crashed = root / "models" / "crash"
crashed.mkdir(parents=True)
worker.native.server_log(crashed).write_text(
    "starting\nsglang serve: error: ambiguous option: --pp\n\n"
)
assert (
    worker.native.last_error(crashed) == "sglang serve: error: ambiguous option: --pp"
)
# What ended a server, from what SGLang and serve.py write. A harmless warning is often
# the last line before it.
harmless = "[2026-12-25 13:55:30] Failed to get GPU memory capacity from nvidia-smi.\n"
over = "[2026-12-25 13:55:34] MindCluster: server ended "
quits = "[2026-12-25 13:55:33] Received sigquit from a child process.\n"
died = (
    "RuntimeError: Rank 0 scheduler died during initialization (exit code: -{}). If\n"
)
lost = (
    "[2026-12-25 13:55:33] Subprocess scheduler_0 (pid=9) crashed with exit code -{}.\n"
)
memory = "The system ran out of memory, so Linux ended SGLang."
killed = "Another program ended SGLang (SIGKILL)."
for log, reason in (
    (harmless + over + "(SIGKILL)", killed),
    (harmless + over + "(SIGKILL), out of memory", memory),
    (harmless + over + "(SIGTERM), out of memory", memory),
    (harmless + over + "(code 0), out of memory", memory),
    (harmless + over + "(SIGSEGV)", "SGLang crashed (SIGSEGV)."),
    # Linux or another program can also end only the scheduler.
    (harmless + died.format(9), killed),
    (harmless + died.format(9) + over + "(code 1), out of memory", memory),
    (lost.format(9) + quits + over + "(SIGKILL), out of memory", memory),
    (lost.format(9) + quits + over + "(SIGKILL)", killed),
    (lost.format(11) + quits + over + "(SIGKILL)", "SGLang crashed (SIGSEGV)."),
    # When its scheduler fails, SGLang ends itself. The scheduler's error is the reason.
    (harmless + "ValueError: bad\n" + quits + over + "(SIGKILL)", "ValueError: bad"),
    ("AssertionError\n" + quits + over + "(SIGKILL)", "AssertionError"),
    ("  what():  NCCL timeout\n" + lost.format(6) + quits, "NCCL timeout"),
    (
        "KeyError: 'x'\nRuntimeError: Initialization failed. Please see the error "
        "messages above.\n",
        "KeyError: 'x'",
    ),
    # Memory that ran out for another program didn't end this server.
    ("ValueError: bad\n" + over + "(code 1), out of memory", "ValueError: bad"),
    # Neither did an error it got over long before.
    (
        "[2026-12-25 09:00:00] A request failed\nValueError: bad\n"
        + over
        + "(SIGKILL)",
        killed,
    ),
):
    worker.native.server_log(crashed).write_text(log + "\n")
    assert worker.native.last_error(crashed) == reason, (log, reason)
# Without a reason, a running server's last line says nothing.
worker.native.server_log(crashed).write_text(harmless + quits + over + "(SIGKILL)\n")
assert worker.native.last_error(crashed, final=False) == ""
worker.native.server_log(crashed).write_text(
    "sglang serve: error: ambiguous option: --pp\n"
)
dead = subprocess.Popen(["true"])
dead.wait()
with (
    patch.object(worker.native, "spawn", return_value=dead),
    patch.object(worker.native, "stop"),
):
    try:
        worker.launch(dict(spec, runtime="native"), crashed, "crash")
    except RuntimeError as e:
        assert (
            str(e)
            == "Worker exited during startup: sglang serve: error: ambiguous option: --pp"
        ), e
    else:
        raise AssertionError("startup exit ignored")

# On a machine whose GPU shares the system's memory, a model nobody has measured is held
# back when it may not fit beside the programs that are using memory.
gib = 1024
total = 120 * gib
for family, weights, free, held in (
    ("llm", 50, 74, False),
    ("llm", 50, 73, True),
    ("asr", 4, 22, False),
    ("asr", 4, 21, True),
    # These run more stages beside their engine.
    ("tts", 39, 77, False),
    ("tts", 39, 76, True),
    # With little else in memory only the weights count, since the rest is a guess.
    ("llm", 95, 100, False),
    ("llm", 101, 100, True),
):
    problem = worker.provisioning.shortfall(
        family, weights * 1024**3, free * gib, total
    )
    assert bool(problem) == held, (family, weights, free, problem)
assert "about 74 GiB of memory, and 40 GiB is free" in worker.provisioning.shortfall(
    "llm", 50 * 1024**3, 40 * gib, total
)
# More requests at once need more cache than these figures allow for.
assert not worker.provisioning.shortfall("tts", 39 * 1024**3, 77 * gib, total)
# Closing programs can't make room for a model bigger than the machine.
assert "120 GiB in all" in worker.provisioning.shortfall(
    "llm", 163 * 1024**3, 110 * gib, 120 * gib
)
assert worker.provisioning.shortfall("tts", 39 * 1024**3, 77 * gib, total, 1024**3)
heavy = root / "models" / "heavy"
for part, name in (
    ("weights", "a.safetensors"),
    ("weights/codec", "b.pth"),
    ("weights", "readme.md"),
    ("parts/draft/weights", "c.safetensors"),
):
    (heavy / part).mkdir(parents=True, exist_ok=True)
    with (heavy / part / name).open("wb") as file:
        file.truncate(10 * 1024**3)
assert worker.stored_weights(heavy) == 30 * 1024**3
# The launch counts what a pipeline loads, as the plan does.
music = root / "models" / "music"
index = "qwen_7B/qwen_7B/model.safetensors.index.json"
for name, content in (
    ("config.json", {"architectures": ["MiniMaxMusic3ForConditionalGeneration"]}),
    (index, {"weight_map": {"model.audio_decoder.0": "b.safetensors"}}),
    ("language_model/a.safetensors", 1),
    ("qwen_7B/qwen_7B/a.safetensors", 2),
    ("qwen_7B/qwen_7B/b.safetensors", 4),
    ("flowmatching_vae.pth", 8),
    ("dav.pth", 16),
    ("transformer/a.safetensors", 32),
):
    path = music / "weights" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, dict):
        path.write_text(json.dumps(content))
    else:
        with path.open("wb") as file:
            file.truncate(content * 1024**3)
song = {"card": {"family": "tts"}, "tuning": {}}
# 29 GiB, 15% more and 32 GiB of room come to 65.35.
for free, held in ((65, True), (66, False)):
    memory = {"MemTotal": total, "MemAvailable": free * gib}
    with (
        patch.object(worker, "system_memory", return_value=memory),
        patch.object(worker.time, "sleep"),
    ):
        try:
            worker.hold_back(song, music, patience=0)
        except RuntimeError as e:
            assert held and "about 66 GiB" in str(e), e
        else:
            assert not held


def launched(readings, **how):
    """How a launch ends while the free memory, in GiB, goes through `readings`."""
    seen = iter(readings)
    memory = lambda: {"MemTotal": total, "MemAvailable": next(seen) * gib}
    with (
        patch.object(worker, "system_memory", side_effect=memory),
        patch.object(worker.native, "spawn", return_value=dead) as spawn,
        patch.object(worker.native, "stop"),
        patch.object(worker.time, "sleep"),
    ):
        try:
            worker.launch(dict(spec, runtime="native"), heavy, "heavy", **how)
        except RuntimeError as e:
            return spawn.called, str(e)


started, why = launched([40] * 16, shared=True, first=True)
assert not started and why.startswith("This model may need about 51 GiB"), why
# The worker it replaces can take a few seconds to give its memory back.
assert launched([10, 20, 60], shared=True, first=True)[0]
# A measured model, or a GPU with its own memory, isn't held back.
assert launched([], shared=True)[0] and launched([], first=True)[0]

# A worker's key reaches Docker in its environment, never in the command line.
assert "MC_WORKER_KEY" not in args
assert args[args.index(spec["image"]) + 1 :][:2] == ["-m", "sglang.launch_server"]
keyed = worker.docker_args(dict(spec, key="k" * 64), root, "test")
assert "k" * 64 not in " ".join(keyed)
assert keyed[keyed.index("MC_WORKER_KEY") - 1] == "-e"
launcher = Path(worker.__file__).resolve().with_name("serve.py")
assert f"{launcher}:/mindcluster/serve.py:ro" in keyed
entry = keyed[keyed.index(spec["image"]) + 1 :][:4]
assert entry == ["/mindcluster/serve.py", "api-key", "-m", "sglang.launch_server"]

# Native workers start through serve.py too. A server without a key option is
# guarded in uvicorn instead.
native = worker.native
python = [root / "bin/python", "-I", launcher]
module = [root / "bin/python", "-I", "-m", "sglang.launch_server"]
assert native.keyed(root, module) == [*python, "api-key", "-m", "sglang.launch_server"]
lora = Path(native.__file__).resolve().with_name("lora_server.py")
assert native.keyed(root, [root / "bin/python", "-I", lora]) == [
    *python,
    "api-key",
    lora,
]
diffusion = [root / "bin/sglang", "serve", "--model-type", "diffusion"]
assert native.keyed(root, diffusion) == [*python, "guard", *diffusion]

# serve.py refuses requests without the key, except health, readiness, liveness and
# metrics. SGLang Diffusion checks its own /liveness without a key before warming up.
import asyncio
import serve


async def app(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": []})
    await send({"type": "http.response.body", "body": b"ok"})


def answer(path, key=None, kind="http", target=None):
    sent = []

    async def send(message):
        sent.append(message)

    async def receive():
        return {"type": "http.request"}

    headers = [(b"authorization", b"Bearer " + key.encode())] if key else []
    scope = {"type": kind, "path": path, "method": "GET", "headers": headers}
    if kind == "websocket":
        del scope["method"]
    asyncio.run((target or serve.guard(app, "secret"))(scope, receive, send))
    return sent[0].get("status", sent[0]["type"])


assert answer("/v1/models") == 401 and answer("/v1/models", "wrong") == 401
assert answer("/v1/models", "secret") == 200
assert answer("/health") == answer("/health_generate") == answer("/metrics") == 200
assert answer("/liveness") == answer("/ready") == 200
assert answer("/v1/realtime", kind="websocket") == "websocket.close"
assert answer("/v1/realtime", "secret", kind="websocket") == 200

# Guarding uvicorn wraps each app it loads.
import types
import urllib.parse

fake = types.ModuleType("uvicorn")
fake.config = types.ModuleType("uvicorn.config")


class Config:
    host, port = "0.0.0.0", 31000

    def load(self):
        self.loaded_app = app


class AsyncClient:
    """As httpx's: its address, taken apart, and the headers it always sends."""

    def __init__(self, base_url="", headers=None):
        self.base_url = urllib.parse.urlsplit(base_url)
        self.base_url = types.SimpleNamespace(
            host=self.base_url.hostname or "", port=self.base_url.port
        )
        self.headers = dict(headers or {})


fake.config.Config = Config
modules = {"uvicorn": fake, "uvicorn.config": fake.config}
modules["httpx"] = types.SimpleNamespace(AsyncClient=AsyncClient)
with patch.dict(sys.modules, modules):
    serve.install("secret")
    loaded = Config()
    loaded.load()
# SGLang-Omni warms some models up with requests to its own address, which then carry the
# key. No other client gets it, such as one that fetches the URL in a request.
for address, own in (
    ("http://127.0.0.1:31000", True),
    ("http://[::1]:31000", True),
    ("http://localhost:31000/v1", True),
    ("http://127.0.0.1:31001", False),
    ("http://example.com:31000", False),
    ("http://127.0.0.1", False),
    ("", False),
):
    sent = AsyncClient(address, headers={"x": "y"}).headers
    assert sent.pop("x") == "y"
    assert sent == ({"Authorization": "Bearer secret"} if own else {}), address
# A server without httpx is guarded all the same.
with patch.dict(sys.modules, modules | {"httpx": None}):
    Config().load()
assert answer("/v1/images/generations", target=loaded.loaded_app) == 401
assert answer("/v1/images/generations", "secret", target=loaded.loaded_app) == 200

# The server gets --api-key in its own process, without the variable, and the key
# isn't in any command line.
target = root / "target.py"
target.write_text(
    "import json, os, sys\n"
    "cmdline = open('/proc/self/cmdline', 'rb').read().decode()\n"
    "print(json.dumps([sys.argv[1:], 'MC_WORKER_KEY' in os.environ, cmdline]))\n"
)
launch = [sys.executable, "-I", str(launcher), "api-key", str(target), "--port", "1"]
env = {**os.environ, "MC_WORKER_KEY": "secret"}
out = subprocess.run(launch, env=env, capture_output=True, text=True, check=True)
argv, inherited, cmdline = json.loads(out.stdout)
assert argv == ["--port", "1", "--api-key", "secret"] and not inherited, out.stdout
assert "secret" not in cmdline
env.pop("MC_WORKER_KEY")
missing = subprocess.run(launch, env=env, capture_output=True, text=True)
assert missing.returncode and "MC_WORKER_KEY" in missing.stderr
print("Worker keys stay out of command lines")
