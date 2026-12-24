from common import *

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import worker
from unittest.mock import patch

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

fake = types.ModuleType("uvicorn")
fake.config = types.ModuleType("uvicorn.config")


class Config:
    def load(self):
        self.loaded_app = app


fake.config.Config = Config
with patch.dict(sys.modules, {"uvicorn": fake, "uvicorn.config": fake.config}):
    serve.install("secret")
    loaded = Config()
    loaded.load()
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
