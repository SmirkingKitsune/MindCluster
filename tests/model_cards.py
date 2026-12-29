"""Operator catalog, worker launch contracts and routing with no GPU or Hub access."""

import asyncio
import contextlib
import hashlib
import io
import json
import math
import os
import shutil
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from common import Node, tmp, wait

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cards
import diagnostics
import downloads
import lora_server
import provisioning
import worker

recorded = []


class Serving:
    tokenizer_manager = SimpleNamespace(
        lora_registry=SimpleNamespace(get_all_adapters=lambda: {"a": {}, "b": {}})
    )

    def _resolve_lora_path(self, model, _):
        return model.partition(":")[2] or None

    async def create_responses(self, request, raw_request):
        # Like 1.0.0, every request goes through the method the fix wraps.
        generator = self._generate_with_builtin_tools(
            request.request_id, "prompt", request, raw_request=raw_request
        )
        return [item async for item in generator]

    async def _generate_with_builtin_tools(
        self, request_id, request_prompt, adapted_request, *, raw_request=None
    ):
        await asyncio.sleep(0)
        yield adapted_request.lora_path


async def test_response_adapters():
    lora_server.bind_response_adapter(Serving)
    server = Serving()

    async def generate(model, chosen=None):
        async def body():
            return {"model": model}

        return [
            adapter
            async for adapter in server._generate_with_builtin_tools(
                "request",
                "test",
                SimpleNamespace(lora_path=chosen),
                raw_request=SimpleNamespace(json=body),
            )
        ]

    assert await asyncio.gather(
        generate("target:a"), generate("target:b"), generate("target")
    ) == [["a"], ["b"], [None]]
    # An adapter SGLang chose itself stays, as it would on a release with a fix.
    assert await generate("target:a", "b") == ["b"]
    try:
        await generate("target:missing")
    except ValueError as exc:
        assert "Unknown LoRA adapter" in str(exc)
    else:
        raise AssertionError("Unregistered adapter accepted")


asyncio.run(test_response_adapters())


# A release whose Responses code differs stops the worker, unpatched, instead of
# serving the base model under an adapter's name.
class Direct(Serving):
    async def create_responses(self, request, raw_request):
        return self.tokenizer_manager.generate_request(request, raw_request)


class Renamed(Serving):
    async def _generate_with_builtin_tools(self, rid, prompt, request, *, raw_request):
        yield request.lora_path


class Missing:
    _resolve_lora_path = Serving._resolve_lora_path
    create_responses = Serving.create_responses


namespace = {}
exec("async def create_responses(self, request, raw_request): pass", namespace)
for serving, problem in (
    (Direct, "create_responses can start a generation another way"),
    (Renamed, "_generate_with_builtin_tools takes different arguments"),
    (Missing, "it has no _generate_with_builtin_tools generator"),
    (
        type("Hidden", (Serving,), {"create_responses": namespace["create_responses"]}),
        "the source of create_responses can't be read",
    ),
):
    original = serving.__dict__.get("_generate_with_builtin_tools")
    try:
        lora_server.bind_response_adapter(serving)
    except RuntimeError as exc:
        assert problem in str(exc) and "Deploy LoRA cards with SGLang 1.0.0" in str(exc)
    else:
        raise AssertionError(f"{serving.__name__} was patched")
    assert serving.__dict__.get("_generate_with_builtin_tools") is original

# SGLang 1.0.0 fuses every model's q_proj, k_proj and v_proj adapter weights, so
# the layout rule applies whatever the base model is.
layout = worker.native.check_lora_layout
for modules in (
    ["q_proj", "v_proj"],
    ["q_proj", "k_proj", "v_proj", "o_proj"],
    ["self_attn.q_proj", "self_attn.v_proj"],
    ["o_proj", "gate_proj", "up_proj", "down_proj"],
    ["qkv_proj", "o_proj"],
    "all-linear",
):
    layout("a", {"target_modules": modules}, "1.0.0")
both = {"target_modules": ["q_proj", "v_proj"]}
for found, message in (
    ({"target_modules": ["v_proj"]}, "Adapter a targets v_proj. SGLang 1.0.0"),
    ({"target_modules": ["k_proj", "v_proj"]}, "targets k_proj, v_proj."),
    ({"target_modules": ["q_proj"]}, "needs both q_proj and v_proj"),
    ({"target_modules": ["q_proj", "k_proj"]}, "targets k_proj, q_proj."),
    ({"target_modules": ["model.layers.0.self_attn.v_proj"]}, "targets v_proj."),
    ({"target_modules": ".*v_proj"}, "in a list, or use all-linear"),
    ({}, "in a list, or use all-linear"),
    (both | {"use_dora": True}, "uses DoRA"),
    (both | {"modules_to_save": ["lm_head", "score"]}, "copies of lm_head, score."),
):
    try:
        layout("a", found, "1.0.0")
    except ValueError as exc:
        assert message in str(exc), str(exc)
    else:
        raise AssertionError(f"SGLang 1.0.0 can’t serve {found}")
# Post releases of 1.0.0 keep its limits. Other releases aren't assumed to.
try:
    layout("a", {"target_modules": ["v_proj"]}, "1.0.0.post1")
except ValueError as exc:
    assert "targets v_proj" in str(exc), str(exc)
else:
    raise AssertionError("1.0.0.post1 accepted an adapter without q_proj")
layout("a", {"target_modules": ["v_proj"], "use_dora": True}, "1.1.0")


def launched(version, adapter):
    """The command spawn starts for a LoRA card on this SGLang release."""
    base = Path(tmp.name) / ("spawn-" + version)
    folder, root = base / "models/lora", base / "runtimes/env"
    weights = folder / "parts/adapter-a/weights"
    weights.mkdir(parents=True)
    root.mkdir(parents=True)
    environment = {
        "version": version,
        "path": "runtimes/env",
        "cuda": "13.0",
        "arch": worker.platform.machine(),
    }
    (root / "ready.json").write_text(json.dumps(environment))
    (weights / "adapter_config.json").write_text(json.dumps(adapter))
    spec = {"id": "lora", "gpus": [0], "port": 0, "rank": 1}
    spec.update(environment=environment, card={"adapters": ["a"]})
    with (
        patch.object(worker.native, "detect", return_value="13.0"),
        patch.object(worker.native, "identity", return_value="token"),
        patch.object(worker.native.subprocess, "Popen") as popen,
    ):
        popen.return_value.pid = 4242
        worker.native.spawn(spec, folder, ["--enable-lora"], shared=True)
    # Compiling with the weights loaded must leave room for them.
    if "MAX_JOBS" not in os.environ:
        assert popen.call_args.kwargs["env"]["MAX_JOBS"] in ("1", "2")
    return popen.call_args.args[0]


# Every release starts LoRA cards through the entry point, which applies the fix
# or stops the worker.
entry = Path(worker.native.__file__).resolve().with_name("lora_server.py")
for version in ("1.0.0", "1.0.0.post1", "1.1.0", "0.5.23"):
    command = launched(version, {"target_modules": ["q_proj", "v_proj"]})
    assert command[2] == entry and command[-1] == "--enable-lora", command
try:
    launched("1.0.0.post2", {"target_modules": ["v_proj"]})
except ValueError as exc:
    assert "targets v_proj" in str(exc), str(exc)
else:
    raise AssertionError("1.0.0.post2 launched an adapter without q_proj")


class Backend(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        if self.path == "/metrics":
            self.wfile.write(
                b'sglang:spec_accept_rate{model_name="target"} 0.75\n'
                b'sglang:spec_accept_length{model_name="target"} 2.5\n'
            )
        else:
            self.wfile.write(b"{}")

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        recorded.append(data["model"])
        content = data["input"][-1]["content"]
        if content == "record-failure" or (
            isinstance(content, list) and content[0]["text"] == "record-failure"
        ):
            self.send_response(502)
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"private upstream body"}}')
            return
        self.send_response(200)
        self.end_headers()
        result = {
            "id": "resp_1",
            "status": "completed",
            "output": [],
            "usage": {"output_tokens": 3},
        }
        if data.get("stream"):
            for event in [
                {"type": "response.output_text.delta", "delta": "Text"},
                {"type": "response.completed", "response": result},
            ]:
                self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        else:
            self.wfile.write(json.dumps(result).encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"
node = Node(
    fake=False,
    extract=False,
    workers=[
        {
            "id": "target",
            "url": url,
            "card": {"adapters": ["a", "b"], "default_adapter": "a"},
        },
        {"id": "speech", "url": url, "chat_capable": False},
    ],
)
wait(lambda: len(node.serving()) == 3)
node.respond(model="target")
node.respond(model="target:b")
node.call("/v1/responses", {"model": "target:no", "input": "x"}, status=404)
node.call("/v1/responses", {"model": "speech", "input": "x"}, status=404)
assert recorded == ["target:a", "target:b"]
assert diagnostics.read_metrics(
    "sglang:spec_accept_rate 0\nsglang:spec_accept_length 0\n"
) == {"length": 0}
assert "rate" not in diagnostics.read_metrics(
    'sglang:spec_accept_rate{rank="0"} 0.1\nsglang:spec_accept_rate{rank="1"} 0.2\n'
)
host = Node(fake=False, extract=False)
host.stop()
revision_1 = "1" * 40
revision_2 = "2" * 40
managed_card = {"id": "lifecycle", "draft": "demo", "default_adapter": ""}
host.root.joinpath("workers.json").write_text(
    json.dumps(
        {
            "demo": {
                "id": "demo",
                "state": "ready",
                "managed": True,
                "revision": revision_2,
                "url": url,
                "port": server.server_port,
                "capacity": 4,
                "gpus": [],
                "card": managed_card,
            }
        }
    )
)
for directory, commit in (("models", revision_2), ("previous", revision_1)):
    instance = host.root / directory / "demo"
    instance.mkdir(parents=True)
    (instance / "manifest.json").write_text(
        json.dumps(
            {
                "revision": commit,
                "files": {"model.safetensors": {"size": 7}},
            }
        )
    )
    (instance / "server.log").write_text("test startup log")
host.start()
node.admin("pair", host.admin("invite"))
wait(lambda: "demo" in host.serving())
wait(lambda: host.id in node.admin("status")["peers"])
detail = {"id": "demo", "node": host.id, "card_id": "lifecycle"}
assert (
    node.admin("worker-details", {**detail, "detail": "weights"})["previous"][
        "revision"
    ]
    == revision_1
)
assert node.admin("worker-details", {**detail, "detail": "speculation"}) == {
    "rate": 0.75,
    "length": 2.5,
}
host.call("/v1/responses", {"model": "demo", "input": "record-failure"}, status=502)
raw = node.admin("worker-details", {**detail, "detail": "logs"})
assert raw["startup"] == "test startup log" and raw["errors"][0]["http_status"] == 502
assert "private upstream body" not in json.dumps(raw)
node.admin(
    "worker-details", {**detail, "card_id": "other", "detail": "logs"}, status=404
)
host.call("/admin/worker-details", {**detail, "detail": "logs"}, status=401)
benchmark = node.admin("worker-benchmark", detail)
assert benchmark["output_tokens"] == 3 and benchmark["first_text_ms"] >= 0
assert benchmark["revision"] == revision_2 and benchmark["status"] == "completed"
host.stop()
host.start()
assert (
    host.admin("worker-details", {**detail, "detail": "performance"})["benchmark"]
    == benchmark
)
host.stop()
server.shutdown()


def make(key, family, **extras):
    return {"id": key, "family": family, "name": key, "repo": "org/" + key, **extras}


def save(card, **options):
    return node.admin("cards", {"action": "save", "card": card, **options})


library = node.admin("cards")
for item in library["examples"]:
    assert len(item["revision"]) == 40
    cards.validate({**item, "id": item["repo"].split("/")[1]})
save(make("a", "lora"))
save(make("b", "lora"))
save(make("draft", "draft", algorithm="EAGLE3", specforge=True))
target = make(
    "llm",
    "llm",
    adapters=["a", "b"],
    default_adapter="b",
    max_rank=16,
    draft="draft",
    implementation="transformers",
    quantization="int4",
)
library = save(target)
adapter = library["cards"][0]
draft = library["cards"][2]
node.admin(
    "cards",
    {"action": "save", "card": dict(draft, algorithm="STANDALONE"), "previous": draft},
    status=400,
)
node.admin("cards", {"action": "resolve", "id": "llm", "card": {}}, status=400)
node.admin("cards", {"action": "delete", "id": "a", "previous": adapter}, status=400)
node.admin("cards", {"action": "save", "card": target}, status=400)
node.admin(
    "cards", {"action": "save", "card": make("bad", "llm", draft="a")}, status=400
)
node.admin(
    "cards",
    {
        "action": "save",
        "card": make("bad", "llm", quantization="gguf", gguf="../bad.gguf"),
    },
    status=400,
)
# The maximum LoRA rank is a whole number from 0 to 4096, and the error says so.
for rank in (8.5, -1, 4097, "16", True, None):
    refused = node.admin(
        "cards",
        {"action": "save", "card": make("ranked", "llm", max_rank=rank)},
        status=400,
    )
    assert "whole number from 0 to 4096" in refused["error"]["message"], refused
for rank in (0, 64, 4096):
    assert cards.validate(make("ranked", "llm", max_rank=rank))["max_rank"] == rank
node.stop()
node.start()
assert node.admin("cards") == library
card = node.admin("cards", {"action": "resolve", "id": "llm"})
assert card["parts"]["draft"]["specforge"]
assert cards.deployment(card) == card
spec = {"id": "qa", "profile": "card", "gpus": [0], "port": 30200, "card": card}
node.admin("worker", {**spec, "action": "deploy", "card": adapter}, status=400)
node.admin(
    "worker",
    {**spec, "action": "deploy", "runtime": "docker", "card": make("asr", "asr")},
    status=400,
)
node.stop()

args = worker.server_args(spec, "/weights")
assert args[args.index("--model-impl") + 1] == "transformers"
assert "--quantization" not in args
assert "a=/parts/adapter-a/weights" in args and "b=/parts/adapter-b/weights" in args
assert args[args.index("--max-lora-rank") + 1] == "16"
assert args[args.index("--speculative-algorithm") + 1] == "EAGLE3"
assert args[args.index("--speculative-draft-model-path") + 1] == "/parts/draft/weights"
docker = worker.docker_args(dict(spec, image="test"), Path("/model"), "qa")
assert "/model/parts:/parts:ro" in docker


def kernel(quant, settings=None, sm=90, separate=None):
    checkpoint = {"settings": settings, "separate": separate, "sm": sm}
    flags = worker.server_args(
        dict(spec, card=dict(card, quantization=quant)), "/weights", False, checkpoint
    )
    named = dict(zip(flags, flags[1:]))
    return named.get("--quantization", ""), named.get("--dtype", "")


# GPTQ always loads with Marlin, SGLang's only CUDA GPTQ kernel. A card without
# readable AWQ settings gets the older AWQ kernel, which loads every AWQ layout.
fp8_flags = worker.server_args(dict(spec, card=dict(card, quantization="fp8")), "/w")
assert fp8_flags[fp8_flags.index("--quantization") + 1] == "fp8"
assert "--dtype" not in fp8_flags
assert kernel("awq", sm=0) == ("awq", "float16")
awq = {"quant_method": "awq", "bits": 4, "group_size": 128, "zero_point": True}
gptq = {"quant_method": "gptq", "bits": 4, "group_size": 128, "sym": True}
gptq["desc_act"] = False
for checkpoint_settings in (None, gptq, gptq | {"bits": 3}):
    assert kernel("gptq", checkpoint_settings) == ("gptq_marlin", "")
    assert kernel("gptq", checkpoint_settings, sm=0) == ("gptq_marlin", "")
for quant in ("auto", "int4"):
    assert kernel(quant, gptq) == kernel(quant, {"quant_method": "fp8"}) == ("", "")
# With AWQ settings in config.json, SGLang picks the kernel: Marlin when the GPUs and
# the settings allow it, else the older kernel, which needs FP16.
for quant in ("awq", "auto", "int4"):
    assert kernel(quant, awq) == ("", "")
    assert kernel(quant, awq, sm=75) == kernel(quant, awq, sm=0) == ("", "float16")
    for change in ({"group_size": 256}, {"zero_point": False}, {"bits": 8}):
        assert kernel(quant, awq | change) == ("", "float16")
# A separate AutoAWQ file needs --quantization to be found.
autoawq = {"w_bit": 4, "q_group_size": 128, "zero_point": True}
assert kernel("awq", separate=autoawq) == ("awq", "float16")
named = {k: v for k, v in awq.items() if k != "quant_method"}
assert kernel("awq", separate=named) == ("awq_marlin", "")
assert kernel("awq", separate=named, sm=75) == ("awq", "float16")
# The launch reads the staged checkpoint and the assigned GPUs.
staged = Path(tmp.name) / "staged-kernel"
staged.mkdir()
config_text = {"text_config": {"quantization_config": awq}}
(staged / "config.json").write_text(json.dumps(config_text))
gpus = "0, 8.9\n1, 7.5\n2, 12.1\n"
auto_card = dict(spec, card=dict(card, quantization="auto"))
with patch.object(worker, "command", return_value=gpus):
    assert worker.compute_capability([0, 2]) == 89
    assert worker.compute_capability([0, 1]) == 75
    assert worker.compute_capability([3]) == 0
    found = worker.checkpoint_kernel(dict(auto_card, gpus=[2]), staged)
    assert found == {"settings": awq, "separate": None, "sm": 121}
    assert worker.checkpoint_kernel(auto_card, Path(tmp.name)) is None
    gptq_card = dict(spec, card=dict(card, quantization="gptq"))
    assert worker.checkpoint_kernel(gptq_card, Path(tmp.name)) is None
with patch.object(worker, "command", side_effect=FileNotFoundError("nvidia-smi")):
    assert worker.compute_capability([0]) == 0
for family in cards.FAMILIES.keys() - cards.AUXILIARY:
    model = cards.deployment(make("qa", family))
    flags = worker.server_args(dict(spec, card=model), "/weights")
    if family in cards.OMNI:
        assert "--model-name" in flags and "--tp-size" not in flags
    if family == "diffusion-media":
        assert "--num-gpus" in flags
        # SGLang Diffusion finds a model's own settings by its repository's name.
        assert flags[flags.index("--model-id") + 1] == model["repo"].split("/")[-1]
    if family == "diffusion-language":
        assert "--dllm-algorithm" in flags
    if family == "embedding":
        assert "--is-embedding" in flags
# A BERT-style reranker crashes on a request's second document unless SGLang runs without
# its prefix cache. Other rerankers keep it.
reranker = cards.deployment(make("qa", "rerank"))
config_file = Path(tmp.name) / "reranker/config.json"
config_file.parent.mkdir()
for name, needed in (
    ("XLMRobertaForSequenceClassification", True),
    ("BertForSequenceClassification", True),
    ("Qwen3ForSequenceClassification", False),
    ("Qwen3VLForConditionalGeneration", False),
):
    config_file.write_text(json.dumps({"architectures": [name]}))
    assert worker.cross_encoder(config_file.parent) == needed, name
    flags = worker.server_args(
        dict(spec, card=reranker, cross_encoder=needed), "/weights"
    )
    assert ("--disable-radix-cache" in flags) == needed, name
    assert ("--is-embedding" in flags) == needed, name
    if needed:
        assert flags[flags.index("--chunked-prefill-size") + 1] == "-1"
        assert flags[flags.index("--attention-backend") + 1] == "triton"
assert not worker.cross_encoder(Path(tmp.name) / "missing")
# Vision-language models are text generation models. A card or deployment saved
# with the old "vlm" family is read as one.
assert "vlm" not in cards.FAMILIES
assert cards.deployment(make("qa", "vlm"))["family"] == "llm"
vlm_card = {**card, "family": "vlm"}
tuned = {"context_length": 4096, "concurrency": 2}
flags = worker.server_args(dict(spec, card=vlm_card, tuning=tuned), "/weights")
assert flags[flags.index("--context-length") + 1] == "4096"
# Whether a model takes images comes from its checkpoint: a vision encoder in
# config.json, as SGLang reads it.
assert cards.vision({"vision_config": {"depth": 27}, "text_config": {}})
for config in (
    {"vision_config": None},
    {"text_config": {}},
    {"vision_config": {}, "language_model_only": True},
    [],
):
    assert not cards.vision(config), config
weights = Path(tmp.name) / "vision-weights"
weights.mkdir()
assert not worker.reads_images(card, weights)
(weights / "config.json").write_text('{"vision_config": {"depth": 27}}')
assert worker.reads_images(card, weights)
# A GGUF's vision tower is in an mmproj file SGLang doesn't load.
assert not worker.reads_images({**card, "quantization": "gguf"}, weights)
# SGLang leaves images off for some vision-language models unless asked.
assert "--enable-multimodal" not in worker.server_args(spec, "/weights")
assert "--enable-multimodal" in worker.server_args(dict(spec, vision=True), "/weights")
omni = cards.deployment(make("qa", "omni"))
assert "--text-only" not in worker.server_args(dict(spec, card=omni), "/weights")
assert "--text-only" in worker.server_args(
    dict(spec, card=omni, omni_text_only=True), "/weights"
)
# Drama 3 loads the codec its checkpoint ships, which SGLang-Omni would otherwise
# fetch from another repository.
tts = cards.deployment(make("qa", "tts"))
assert "--vocoder.factory.codec_path" not in worker.server_args(
    dict(spec, card=tts), "/weights"
)
flags = worker.server_args(dict(spec, card=tts, omni_codec=True), "/weights")
assert flags[flags.index("--vocoder.factory.codec_path") + 1] == "/weights"
# A speech model's request fields and voices come from its pipeline, read offline in
# its runtime, once per runtime.
voice_folder = Path(tmp.name) / "data/models/voice"
voice_folder.mkdir(parents=True)
runtime = {"environment": {"path": "runtimes/a"}}
told = 'Loading\n{"fields": ["input", "voice"], "voices": [], "extra": 1}'
with patch.object(worker.native, "run", return_value=told) as probe:
    expected = {"kind": "speech", "fields": ["input", "voice"], "voices": []}
    assert worker.speech_options(runtime, voice_folder) == expected
    assert worker.speech_options(runtime, voice_folder) == expected
    assert probe.call_count == 1
    env = probe.call_args.args[1]
    assert env["HF_HUB_OFFLINE"] == "1" and env["CUDA_VISIBLE_DEVICES"] == ""
    assert probe.call_args.args[0][-1] == voice_folder / "weights"
    worker.speech_options({"environment": {"path": "runtimes/b"}}, voice_folder)
    assert probe.call_count == 2
    # An answer saved by an earlier edition of the probe is read again.
    native_record = json.loads((voice_folder / "speech.json").read_text())
    del native_record["probe"]
    (voice_folder / "speech.json").write_text(json.dumps(native_record))
    worker.speech_options({"environment": {"path": "runtimes/b"}}, voice_folder)
    assert probe.call_count == 3
# On shared memory every engine of these models gets a cache of a set size. The stages
# that run an engine come from the pipeline too.
for family in ("asr", "tts", "omni"):
    model = dict(spec, card=cards.deployment(make("qa", family)))
    stages = dict(model, engine_stages=["a", "b"])
    for quiet in (model, stages):
        assert not any(".engine." in f for f in worker.server_args(quiet, "/w"))
    flags = worker.server_args(dict(stages, cache_tokens=9), "/w")
    assert [f for f in flags if ".engine." in f] == [
        "--a.engine.max_total_tokens",
        "--b.engine.max_total_tokens",
    ]
    assert flags[flags.index("--b.engine.max_total_tokens") + 1] == "9"
    # Choosing how many requests run at once works on any GPU.
    flags = worker.server_args(dict(stages, tuning={"concurrency": 4}), "/w")
    assert flags[flags.index("--b.engine.max_running_requests") + 1] == "4"
    assert not any("max_total_tokens" in f for f in flags)
# The cache holds that many requests of full length. Without a choice it stays as it was.
fish, song = (
    {"architectures": ["FishOmniModel"]},
    {"architectures": ["MiniMaxMusic3ForConditionalGeneration"]},
)
for family, config, chosen, tokens in (
    ("tts", fish, None, 65536),
    ("tts", fish, 4, 41216),
    ("tts", song, None, 65536),
    ("tts", song, 1, 24320),
    ("tts", song, 2, 41088),
    ("tts", song, 8, 164352),
    ("asr", {"architectures": ["WhisperForConditionalGeneration"]}, 2, 40960),
    ("asr", {"architectures": ["WhisperForConditionalGeneration"]}, 64, 69632),
    ("omni", {}, None, 65536),
):
    settings = {"concurrency": chosen} if chosen else {}
    assert provisioning.cache_tokens(family, config, settings) == tokens, (
        config,
        chosen,
    )
# The longest song, 5000 tokens of lyrics and 9000 frames, has to be able to start: its
# first run is kept to the context of 10240 and its second isn't. Each needs one more.
assert provisioning.cache_tokens("tts", song, {"concurrency": 1}) > (
    10240 + 1 + 5000 + 9001 + 1
)
# A model whose engine sets its own request limit doesn't offer one.
voice_card = cards.deployment(make("qa", "tts"))
assert provisioning.tuning(voice_card, fish, {"concurrency": 12}) == {
    "preset": "latency",
    "concurrency": 12,
}
assert provisioning.tuning(voice_card, song, {}) == {"preset": "latency"}
assert provisioning.tuning(voice_card, song, {"preset": "memory"}) == {
    "preset": "memory",
    "concurrency": 1,
}
assert provisioning.usual_requests("tts", song) == 3
assert provisioning.usual_requests("tts", fish) == 6
own = {"architectures": ["YuE2ForCausalLM"]}
assert provisioning.tuning(voice_card, own, {"preset": "memory"}) == {
    "preset": "memory"
}
try:
    provisioning.tuning(voice_card, own, {"concurrency": 2})
except ValueError as exc:
    assert str(exc) == "This model sets how many requests it runs at once"
else:
    raise AssertionError("A request limit was accepted that the engine ignores")
# That cache's memory is read from the language model inside, wherever it's described.
language = {
    "num_hidden_layers": 36,
    "num_attention_heads": 32,
    "num_key_value_heads": 8,
    "head_dim": 128,
    "vocab_size": 1000,
}
nested = {**fish, "text_config": language, "audio_config": {"num_hidden_layers": 9}}
inner = provisioning.engines(nested)
assert inner == [language]
assert provisioning.engines(song, {"language_model/config.json": language}.get) == inner
assert provisioning.cache_bytes("tts", song, {}, inner) == 9 * 1024**3
assert provisioning.more_cache("tts", song, {}, inner) == 0
more = provisioning.more_cache("tts", song, {"concurrency": 8}, inner)
assert more == (164352 - 65536) * 9 * 1024**3 // 65536
# MiniMax Music's checkpoint holds the model twice. Its engine opens one copy, and of the
# folder with the older one only the files that hold two parts of it.
index = "qwen_7B/qwen_7B/model.safetensors.index.json"
places = {
    "model.layers.0.weight": "a.safetensors",
    "model.audio_extra_embedding.weight": "b.safetensors",
    "model.audio_decoder.0.weight": "c.safetensors",
}
stored = {
    name: {"size": size}
    for name, size in {
        "config.json": 1,
        "language_model/model.safetensors": 2,
        "qwen_7B/qwen_7B/a.safetensors": 4,
        "qwen_7B/qwen_7B/b.safetensors": 8,
        "qwen_7B/qwen_7B/c.safetensors": 16,
        index: 32,
        "flowmatching_vae.pth": 64,
        "dav.pth": 128,
        "transformer/model.safetensors": 256,
    }.items()
}
absent = lambda name: {}
loads = lambda files, read: provisioning.weight_bytes(song, files, read)
assert loads(stored, {index: {"weight_map": places}}.get) == 2 + 8 + 16 + 64 + 128
# An index that is missing or names other files leaves that folder whole.
assert loads(stored, absent) == 2 + 4 + 8 + 16 + 64 + 128
assert (
    loads(
        stored, lambda name: {"weight_map": {"model.audio_decoder.0": "z.safetensors"}}
    )
    == 2 + 4 + 8 + 16 + 64 + 128
)
# Another arrangement, or another model, counts in full.
moved = {name: info for name, info in stored.items() if name != "dav.pth"}
assert loads(moved, {index: {"weight_map": places}}.get) == 2 + 4 + 8 + 16 + 64 + 256
assert provisioning.weight_bytes(fish, stored, absent) == 478
songs = Path(tmp.name) / "songs"
for name, content in (
    ("manifest.json", {"revision": "a" * 40, "files": stored}),
    ("weights/config.json", song),
    ("weights/" + index, {"weight_map": places}),
):
    (songs / name).parent.mkdir(parents=True, exist_ok=True)
    (songs / name).write_text(json.dumps(content))
read_back, _, _ = provisioning.inspect(voice_card, {"target": songs})
assert read_back["target"]["loaded"] == 218
# A plan goes by what is loaded, and still downloads the rest.
planned = provisioning.estimate(
    voice_card, {"target": {"files": stored, "loaded": 218}}, song, {}, {}, 1, True
)
assert planned["loaded"] == planned["weights"] == planned["minimum"] == 218
assert planned["download"] == sum(info["size"] for info in stored.values())
assert provisioning.cache_bytes("tts", fish, {"concurrency": 2}, []) is None
assert provisioning.more_cache("tts", fish, {"concurrency": 2}, []) == 0
ear_folder = Path(tmp.name) / "data/models/ear"
ear_folder.mkdir(parents=True)
with patch.object(worker.native, "run", return_value='Loading\n["asr"]') as probe:
    assert worker.engine_stages(runtime, ear_folder) == ["asr"]
    assert worker.engine_stages(runtime, ear_folder) == ["asr"]
    assert probe.call_count == 1
    assert probe.call_args.args[1]["CUDA_VISIBLE_DEVICES"] == ""
    assert probe.call_args.args[0][-1] == ""
    worker.engine_stages({"environment": {"path": "runtimes/b"}}, ear_folder)
    assert probe.call_count == 2
    # A text-only omni model runs another variant, which has other stages.
    worker.engine_stages(dict(runtime, omni_text_only=True), ear_folder)
    assert probe.call_count == 3 and probe.call_args.args[0][-1] == "text"
# Without an answer the model still launches, as SGLang-Omni sizes it.
for answer in ('{"asr": 1}', '["a b"]', "[1]", "not json"):
    (ear_folder / "cache.json").unlink(missing_ok=True)
    with patch.object(worker.native, "run", return_value=answer):
        assert worker.engine_stages(runtime, ear_folder) == [], answer
with patch.object(worker.native, "run", side_effect=RuntimeError("Cache stages")):
    assert worker.engine_stages(runtime, ear_folder) == []
# Music models make songs from lyrics and a style.
(voice_folder / "speech.json").unlink()
song = '{"fields": null, "voices": null, "architecture": "YuE2ForCausalLM"}'
with patch.object(worker.native, "run", return_value=song):
    assert worker.speech_options(runtime, voice_folder) == {
        "kind": "music",
        "fields": None,
        "voices": None,
    }
for answer in ('{"fields": "all", "voices": null}', "[]", "not json"):
    (voice_folder / "speech.json").unlink(missing_ok=True)
    with patch.object(worker.native, "run", return_value=answer):
        assert worker.speech_options(runtime, voice_folder) is None, answer
with patch.object(worker.native, "run", side_effect=RuntimeError("Speech options")):
    assert worker.speech_options(runtime, voice_folder) is None
with patch.object(worker.native, "run", side_effect=worker.native.Stopped()):
    try:
        worker.speech_options(runtime, voice_folder)
    except worker.native.Stopped:
        pass
    else:
        raise AssertionError("A stopping daemon must stop the probe")
# An image model's tasks and default settings come from its SGLang Diffusion
# pipeline, read with its GPUs visible because some pipelines import only then.
picture_folder = Path(tmp.name) / "data/models/picture"
picture_folder.mkdir(parents=True)
painter = {
    "environment": {"path": "runtimes/a"},
    "gpus": [1, 2],
    "card": {"repo": "Qwen/Qwen-Image-Edit-2511"},
}
told = (
    'Loading\n{"tasks": ["I2I", "T2V"], "steps": 40, "guidance": 4.0,'
    ' "true_cfg": null, "width": true, "height": "1024"}'
)
with patch.object(worker.native, "run", return_value=told) as probe:
    expected = {
        "tasks": ["I2I"],
        "steps": 40,
        "guidance": 4.0,
        "true_cfg": None,
        "width": None,
        "height": None,
    }
    assert worker.image_options(painter, picture_folder) == expected
    assert worker.image_options(painter, picture_folder) == expected
    assert probe.call_count == 1
    args, env = probe.call_args.args[:2]
    assert env["HF_HUB_OFFLINE"] == "1" and env["CUDA_VISIBLE_DEVICES"] == "1,2"
    assert args[-2:] == [picture_folder / "weights", "Qwen-Image-Edit-2511"]
    # Another checkpoint in the same folder is read again.
    worker.image_options(
        dict(painter, card={"repo": "Qwen/Qwen-Image"}), picture_folder
    )
    assert probe.call_count == 2
for answer in ('{"tasks": ["T2V"]}', '{"tasks": "T2I"}', "[]", "not json"):
    (picture_folder / "image.json").unlink(missing_ok=True)
    with patch.object(worker.native, "run", return_value=answer):
        assert worker.image_options(painter, picture_folder) is None, answer
with patch.object(worker.native, "run", side_effect=RuntimeError("Image options")):
    assert worker.image_options(painter, picture_folder) is None

# Text models get SGLang's parsers for thinking and tool calls, read from the chat
# template. Docker images and other versions may not know `auto`.
text = dict(spec, card=cards.deployment(make("qa", "llm")))
flags = worker.server_args(text, "/weights")
for flag in ("--reasoning-parser", "--tool-call-parser"):
    assert flags[flags.index(flag) + 1] == "auto"
    assert flag not in worker.server_args(text, "/weights", True)
    assert flag not in worker.server_args(dict(text, sglang_version="0.9.1"), "/w")
    assert flag in worker.server_args(dict(text, sglang_version="1.0.0.post1"), "/w")
    for family in ("embedding", "diffusion-language"):
        other = cards.deployment(make("qa", family))
        assert flag not in worker.server_args(dict(spec, card=other), "/weights")


def probe_chat(template, parser="qwen3", tools="qwen", effort_kwarg=None):
    """What the chat probe prints for a template, given as a render function."""

    def apply_chat_template(messages, tokenize, add_generation_prompt, **options):
        assert messages[-1]["role"] == "user" and not tokenize and add_generation_prompt
        return template(**options)

    detection = SimpleNamespace(
        detect_reasoning_pattern=lambda _: (
            False,
            SimpleNamespace(effort_kwarg=effort_kwarg),
        ),
        build_detection_context=lambda *_: True,
        match_rules=lambda _, rules, label: rules,
        REASONING_PARSER_RULES=parser,
        TOOL_CALL_PARSER_RULES=tools,
    )
    tokenizer = SimpleNamespace(
        chat_template="", apply_chat_template=apply_chat_template
    )
    modules = {
        "sglang": SimpleNamespace(),
        "sglang.srt": SimpleNamespace(),
        "sglang.srt.hf_transformers": SimpleNamespace(
            get_tokenizer=lambda _: tokenizer
        ),
        "sglang.srt.parser": SimpleNamespace(template_detection=detection),
    }
    out = io.StringIO()
    with (
        patch.dict(sys.modules, modules),
        patch.object(sys, "argv", ["-c", "/weights"]),
        contextlib.redirect_stdout(out),
    ):
        exec(worker.CHAT_OPTIONS, {})
    found = json.loads(out.getvalue())
    return found and tuple(
        found[k] for k in ("thinking", "switch", "efforts", "default")
    )


def strict(enable_thinking=True, reasoning_effort="xhigh", **_):
    """Fails on an effort it doesn't list, but only while it thinks."""
    if not enable_thinking:
        return "<think></think>"
    if reasoning_effort not in ("low", "medium", "xhigh"):
        raise ValueError(reasoning_effort)
    return f"effort {['low', 'medium', 'xhigh'].index(reasoning_effort)}<think>"


def toggle(enable_thinking=True, **_):
    return "<think>" if enable_thinking else "<think></think>"


def quiet(thinking=False, **_):
    return "deep thinking" if thinking else "plain"


def pasted(reasoning_effort="medium", **_):
    return f"Reasoning: {reasoning_effort}"


def by_effort(reasoning_effort="none", **_):
    if reasoning_effort not in ("none", "high", "low"):
        raise ValueError(reasoning_effort)
    return f"[THINK {reasoning_effort}]" if reasoning_effort != "none" else "[/INST]"


def lenient(reasoning_effort=None, **_):
    return "max<think>" if reasoning_effort == "max" else "<think>"


def broken(**_):
    raise ValueError("no template")


levels = ["low", "medium", "xhigh"]
assert probe_chat(strict) == ("switchable", "toggle", levels, "xhigh")
assert probe_chat(toggle) == ("switchable", "toggle", [], "on")
assert probe_chat(quiet) == ("switchable", "toggle", [], "off")
# A template that pastes in any word would take a wrong one too.
usual = ["low", "medium", "high"]
assert probe_chat(pasted, "gpt-oss") == ("always", None, usual, "medium")
assert probe_chat(by_effort) == ("switchable", "effort", ["low", "high"], "off")
# Levels that change nothing count once.
assert probe_chat(lenient) == ("always", None, ["high", "max"], "high")
assert probe_chat(toggle, "nemotron_3", effort_kwarg="low_effort") == (
    "switchable",
    "toggle",
    ["low", "high"],
    "high",
)
assert probe_chat(lambda **_: "a") == ("always", None, [], None)
assert probe_chat(lambda **_: "a", None, None) == ("never", None, [], None)
assert probe_chat(broken) is None

# The answer is kept for its runtime and revision, like a speech model's.
chat_folder = Path(tmp.name) / "data/models/chat"
chat_folder.mkdir(parents=True)
talker = {"environment": {"path": "runtimes/a"}, "revision": "a" * 40}
answer = {"thinking": "switchable", "switch": "toggle", "efforts": levels}
answer |= {"default": "xhigh", "tools": True}
told = "Loading\n" + json.dumps(answer | {"extra": 1})
with patch.object(worker.native, "run", return_value=told) as probe:
    assert worker.chat_options(talker, chat_folder) == answer
    assert worker.chat_options(talker, chat_folder) == answer
    assert probe.call_count == 1
    args, env = probe.call_args.args[:2]
    assert env["HF_HUB_OFFLINE"] == "1" and env["CUDA_VISIBLE_DEVICES"] == ""
    assert args[-1] == chat_folder / "weights"
    worker.chat_options(dict(talker, revision="b" * 40), chat_folder)
    assert probe.call_count == 2
    # A GGUF has no tokenizer files of its own.
    joined = dict(talker, card={"quantization": "gguf"}, revision="c" * 40)
    worker.chat_options(joined, chat_folder)
    assert probe.call_args.args[0][-1] == chat_folder / "parts/tokenizer/weights"
for wrong in ({"thinking": "maybe"}, {"switch": "x"}, {"efforts": "low"}, {"tools": 1}):
    (chat_folder / "chat.json").unlink(missing_ok=True)
    told = json.dumps(answer | wrong)
    with patch.object(worker.native, "run", return_value=told):
        assert worker.chat_options(talker, chat_folder) is None, wrong
for told in ("null", "[]", "not json"):
    with patch.object(worker.native, "run", return_value=told):
        assert worker.chat_options(talker, chat_folder) is None, told
with patch.object(worker.native, "run", side_effect=RuntimeError("Chat options")):
    assert worker.chat_options(talker, chat_folder) is None

# Qwen4 checkpoints name Python code of their own for the tokenizer and the image
# processor. The launch uses the standard tokenizer they also carry, without that code.
qwen4 = Path(tmp.name) / "data/models/qwen4"
compat = qwen4 / "weights/tokenizer-compat"
compat.mkdir(parents=True)
code = {"AutoProcessor": "processing_qwen4.Qwen4VLProcessor"}
published = {
    "config.json": {"model_type": "qwen4_moe", "vision_config": {"depth": 27}},
    "tokenizer_config.json": {
        "tokenizer_class": "Qwen4Tokenizer",
        "auto_map": {"AutoTokenizer": ["tokenization_qwen4.Qwen4Tokenizer", None]},
    },
    "processor_config.json": {"processor_class": "Qwen4VLProcessor", "auto_map": code},
    "preprocessor_config.json": {"patch_size": 16, "auto_map": code},
    "video_preprocessor_config.json": {"merge_size": 2, "auto_map": code},
    "tokenizer-compat/tokenizer.json": {"version": "1.0"},
    "tokenizer-compat/tokenizer_config.json": {"eos_token": "<|im_end|>"},
}


def publish(**changes):
    for name, data in (published | changes).items():
        (qwen4 / "weights" / name).write_text(json.dumps(data))
    (compat / "chat_template.jinja").write_text("{{ messages }}")


def published_files():
    files = (qwen4 / "weights").rglob("*")
    return {path: path.read_bytes() for path in files if path.is_file()}


publish()
before = published_files()
assert worker.standard_tokenizer(qwen4)
made = {path.name: path.read_text() for path in (qwen4 / "tokenizer").iterdir()}
assert made.pop("chat_template.jinja") == "{{ messages }}"
qwen3_vl = {"processor_class": "Qwen3VLProcessor"}
assert {name: json.loads(text) for name, text in made.items()} == {
    "config.json": published["config.json"],
    "tokenizer.json": {"version": "1.0"},
    "tokenizer_config.json": {"eos_token": "<|im_end|>"},
    "processor_config.json": qwen3_vl,
    "preprocessor_config.json": {"patch_size": 16} | qwen3_vl,
    "video_preprocessor_config.json": {"merge_size": 2} | qwen3_vl,
}
# The weights folder stays as it was published, since its files are checked again.
assert published_files() == before
# Each launch makes the folder again, and leaves none behind for a checkpoint that
# has no use for it.
(qwen4 / "tokenizer/old").write_text("")
assert worker.standard_tokenizer(qwen4)
assert not (qwen4 / "tokenizer/old").exists()
for changes in (
    {"config.json": {"model_type": "qwen3_vl_moe"}},
    {"tokenizer_config.json": {"tokenizer_class": "Qwen2Tokenizer"}},
):
    publish(**changes)
    assert not worker.standard_tokenizer(qwen4), changes
    assert not (qwen4 / "tokenizer").exists(), changes
publish()
(compat / "chat_template.jinja").unlink()
assert not worker.standard_tokenizer(qwen4)
assert not worker.standard_tokenizer(Path(tmp.name) / "data/models/chat")
# Code named in the standard tokenizer's own settings goes too, and a text-only
# checkpoint gets no image processor.
publish(**{"tokenizer-compat/tokenizer_config.json": {"auto_map": code, "a": 1}})
for name in ("processor_config", "preprocessor_config", "video_preprocessor_config"):
    (qwen4 / f"weights/{name}.json").unlink()
assert worker.standard_tokenizer(qwen4)
assert sorted(path.name for path in (qwen4 / "tokenizer").iterdir()) == [
    "chat_template.jinja",
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
]
assert worker.read_json(qwen4 / "tokenizer/tokenizer_config.json") == {"a": 1}
publish()


def launched(**changes):
    """The server's arguments and the tokenizer the chat probe read."""
    ended = SimpleNamespace(poll=lambda: 1, wait=lambda timeout: 1)
    started = dict(text, environment={"path": "runtimes/a"}, revision="d" * 40)
    started |= {"url": "http://127.0.0.1:1", **changes}
    (qwen4 / "chat.json").unlink(missing_ok=True)
    with (
        patch.object(worker.native, "spawn", return_value=ended) as spawn,
        patch.object(worker.native, "stop"),
        patch.object(worker.native, "run", return_value="null") as probe,
    ):
        try:
            worker.launch(started, qwen4, "qwen4")
        except RuntimeError as e:
            assert "exited during startup" in str(e), e
    return spawn.call_args.args[2], probe.call_args.args[0][-1]


flags, probed = launched()
assert flags[flags.index("--tokenizer-path") + 1] == str(qwen4 / "tokenizer")
assert flags[flags.index("--model-path") + 1] == str(qwen4 / "weights")
assert "--enable-multimodal" in flags and "--trust-remote-code" not in flags
assert probed == qwen4 / "tokenizer"
publish(**{"config.json": {"model_type": "qwen3_vl_moe"}})
flags, probed = launched(standard_tokenizer=True)
assert "--tokenizer-path" not in flags and probed == qwen4 / "weights"
# A container sees only the weights and the card's other parts.
assert "--tokenizer-path" not in worker.server_args(
    dict(text, standard_tokenizer=True), "/weights", True
)

# The context length comes from the running server, whatever set it.
served = {"data": [{"id": "qa", "max_model_len": 8192}]}
reply = io.BytesIO(json.dumps(served).encode())
with patch.object(worker.urllib.request, "urlopen", return_value=reply) as opened:
    assert worker.context_length({"url": "http://127.0.0.1:1", "key": "k"}) == 8192
    assert opened.call_args.args[0].get_header("Authorization") == "Bearer k"
for told in (
    b"[]",
    b"{}",
    b'{"data": []}',
    b'{"data": [{"max_model_len": null}]}',
    b"-",
):
    with patch.object(worker.urllib.request, "urlopen", return_value=io.BytesIO(told)):
        assert worker.context_length({"url": "http://127.0.0.1:1"}) is None, told
with patch.object(worker.urllib.request, "urlopen", side_effect=OSError("refused")):
    assert worker.context_length({"url": "http://127.0.0.1:1"}) is None

# Simulate a real multipart snapshot, including per-repository digests.
revision = "c" * 40
files = {
    "org/llm": {
        "config.json": b'{"quantization_config":{"bits":4}}',
        "model.safetensors": b"int4",
    },
    "org/draft": {"model.safetensors": b"draft"},
    "org/base": {
        "config.json": b"{}",
        "tokenizer.json": b"{}",
        "model.safetensors": b"unused",
    },
    "org/gg": {
        "q4.gguf": b"selected",
        "q8.gguf": b"unused",
        "model.safetensors": b"unused",
    },
}
for adapter_id in ("a", "b"):
    files["org/" + adapter_id] = {
        "adapter_config.json": b'{"peft_type":"LORA","r":8}',
        "adapter_model.safetensors": adapter_id.encode(),
    }


def metadata(repo, _):
    return {
        "sha": revision,
        "siblings": [
            {
                "rfilename": name,
                "size": len(data),
                "lfs": {"sha256": hashlib.sha256(data).hexdigest()},
            }
            for name, data in files[repo].items()
        ],
    }


def fetch(url, path, *_):
    repo, name = url.removeprefix("https://huggingface.co/").split(
        "/resolve/" + revision + "/"
    )
    assert files[repo][name] != b"unused"
    path.write_bytes(files[repo][name])


def config(part, _, filename="config.json"):
    return json.loads(files[part["repo"]].get(filename, b"{}"))


with (
    patch.object(cards, "metadata", side_effect=metadata) as hub,
    patch.object(provisioning, "model_config", side_effect=config),
    patch.object(worker, "fetch", fetch),
):
    inspected = provisioning.inspect(card, download_only=True)
    provisioning.pin_revisions(card, inspected)
    stage = Path(tmp.name) / "inspected"
    assert worker.prepare_card(card, stage, metadata=inspected) == worker.verify(stage)
    assert hub.call_count == 4  # One metadata request per pinned repository.
    for filename, data, message in (
        ("org/llm", b'{"quantization_config":{"bits":8}}', "four-bit"),
        (
            "org/a",
            b'{"peft_type":"LORA","r":8,"rank_pattern":{"q_proj":32}}',
            "maximum LoRA rank",
        ),
        ("org/b", b'{"peft_type":"LORA","r":0}', "Invalid LoRA rank"),
    ):
        key = "config.json" if filename == "org/llm" else "adapter_config.json"
        with patch.dict(files[filename], {key: data}):
            try:
                provisioning.inspect(card, download_only=True)
            except ValueError as exc:
                assert message in str(exc)
            else:
                raise AssertionError("Invalid checkpoint accepted during inspection")


with patch.object(cards, "metadata", metadata), patch.object(worker, "fetch", fetch):
    stage = Path(tmp.name) / "stage"
    manifest = worker.prepare_card(card, stage)
    assert all(part["revision"] == revision for part in card["parts"].values())
    assert worker.verify(stage) == manifest
    # Each checkpoint downloaded into the stage records its size, which the
    # desktop app compares with the weights that have arrived.
    folders = [stage, *(stage / "parts").iterdir()]
    assert len(folders) == 4
    for folder in folders:
        record = json.loads((folder / "download.json").read_text())
        listed = worker.verify(folder)["files"].values()
        arrived = (folder / "weights").rglob("*")
        assert record == {"bytes": sum(info["size"] for info in listed)}
        assert record["bytes"] == sum(f.stat().st_size for f in arrived if f.is_file())
    (stage / "parts/draft/weights/model.safetensors").write_bytes(b"error")
    try:
        worker.verify(stage)
    except ValueError as exc:
        assert "checksum" in str(exc)
    else:
        raise AssertionError("Corrupt draft accepted")
    gg = cards.deployment(
        make(
            "gg",
            "llm",
            quantization="gguf",
            gguf="q4.gguf",
            tokenizer={"repo": "org/base"},
        )
    )
    manifest = worker.prepare_card(gg, Path(tmp.name) / "gg")
    assert list(manifest["files"]) == ["q4.gguf"]
    args = worker.server_args(dict(spec, card=gg), "/weights")
    assert "/weights/q4.gguf" in args and "/parts/tokenizer/weights" in args

# Cached snapshots are reusable offline. Evicting a cache entry keeps deployed weights.
base = Path(tmp.name) / "prefetch"
base.mkdir()
for part in [*card["parts"].values(), card]:
    cards.catalog(base, {"action": "save", "card": part})
with (
    patch.object(cards, "metadata", side_effect=metadata) as hub,
    patch.object(provisioning, "model_config", side_effect=config),
    patch.object(worker, "fetch", fetch),
):
    listing = worker.worker("cards", {"action": "download", "id": "llm"}, base)
    # A model downloads its own checkpoint. Its draft and adapters are cards of
    # their own, so one that can't be downloaded never stops the model.
    assert hub.call_count == 1 and len(listing["downloads"]) == 1
    assert listing["cache"]["llm"]
    assert not any(listing["cache"][key] for key in card["parts"])
    # A request can't load it yet: its draft and adapters would have to be downloaded.
    release = [{"engine": "sglang", "version": "1.0.0"}]
    stock = worker.library(base, release)
    assert stock["cards"].keys() == {"llm"} and not stock["cards"]["llm"]["downloaded"]
    before = worker.library_state(base, release)
    assert before == worker.library_state(base, release)
    for key in card["parts"]:
        listing = worker.worker("cards", {"action": "download", "id": key}, base)
    assert hub.call_count == 4
# Weights are cached per checkpoint: the model, its draft and each adapter.
assert all(listing["cache"][key] for key in ["llm", *card["parts"]])
assert len(listing["downloads"]) == 4
# Now it can, and the library tells what it takes in memory with all of its parts.
assert worker.library_state(base, release) != before
entry = worker.library(base, release)["cards"]["llm"]
assert entry["downloaded"] and entry["sglang_version"] == "1.0.0"
assert entry["card"]["family"] == "llm" and set(entry["card"]["adapters"]) == {"a", "b"}
stored = sum(
    path.stat().st_size
    for path in (base / "hub").glob("*/weights/**/*")
    if path.name.endswith(provisioning.WEIGHTS)
)
assert entry["weights_mib"] == stored // 2**20
assert entry["required_mib"] == math.ceil(provisioning.expected("llm", stored) / 2**20)
# Without SGLang installed, a deployment would have to download that first.
assert worker.library(base, [])["cards"]["llm"]["sglang_version"] is None
for family, engines, found in (
    ("llm", [("diffusion", "1.0.0")], None),
    ("llm", [("sglang", "1.0.0"), ("sglang", "1.0.1"), ("sglang", "9.0.0")], "1.0.1"),
    ("diffusion-media", [("diffusion", "1.0.0"), ("sglang", "1.0.1")], "1.0.0"),
    ("tts", [("sglang", "1.0.1")], None),
):
    engines = [{"engine": e, "version": v} for e, v in engines]
    assert worker.engine.usable(base, family, engines) == found, (family, engines)
repos = {d["repo"] for d in listing["downloads"]}
assert repos == {"org/llm", "org/draft", "org/a", "org/b"}
cached = base / "staging" / "worker"
with patch.object(worker, "fetch", side_effect=AssertionError("unexpected download")):
    installed = worker.stage_card(base, card, cached)
assert installed == worker.verify(cached)
# Checkpoints linked from the cache weren't downloaded, so they have no record.
assert not list(cached.rglob("download.json"))
offline = (
    patch.object(cards, "metadata", side_effect=AssertionError("unexpected Hub call")),
    patch.object(worker, "fetch", side_effect=AssertionError("unexpected download")),
)

# The library knows when each downloaded checkpoint last went into a deployment.
taken = cards.catalog(base, {})["downloads"]
assert all(time.time() - d["used"] / 1000 < 300 for d in taken) and len(taken) == 4

# Renaming a card or changing settings that select no files keeps its cached weights.
saved = next(c for c in listing["cards"] if c["id"] == "llm")
renamed = dict(
    saved, name="Renamed", default_adapter="a", max_rank=32, implementation="sglang"
)
listing = cards.catalog(base, {"action": "save", "card": renamed, "previous": saved})
assert listing["cache"]["llm"] and len(listing["downloads"]) == 4
with offline[0], offline[1]:
    worker.worker("cards", {"action": "download", "id": "llm"}, base)
    plan_card = cards.catalog(base, {"action": "resolve", "id": "llm"})
    parts = set(worker.cached_parts(base, plan_card))
    assert parts == {"target", "draft", "adapter-a", "adapter-b"}
    staged = worker.stage_card(base, plan_card, base / "staging" / "renamed")
    assert staged == worker.verify(base / "staging" / "renamed")
    # Deploying again links the files of a deployment here, even one of another name,
    # when the library has no copy.
    apart = Path(tmp.name) / "apart"
    shutil.copytree(base / "staging" / "renamed", apart / "models" / "first")
    assert not worker.cached_parts(apart, plan_card)
    (apart / "models" / "first" / "deployment.json").write_text(
        json.dumps({"id": "first", "profile": "card", "card": plan_card})
    )
    assert set(worker.cached_parts(apart, plan_card)) == parts
    again = worker.stage_card(apart, plan_card, apart / "staging" / "again")
    assert again == worker.verify(apart / "staging" / "again") == staged
    linked = [
        apart / place / "parts/draft/weights/model.safetensors"
        for place in ("models/first", "staging/again")
    ]
    assert linked[0].samefile(linked[1])
    other = {**plan_card, "revision": "f" * 40}
    assert "target" not in worker.cached_parts(apart, other)
# Two cards that share a model share its cached files.
twin = dict(renamed, id="twin", name="Twin", adapters=["a"], default_adapter="a")
twin.pop("draft")
listing = cards.catalog(base, {"action": "save", "card": twin})
assert listing["cache"]["twin"] and len(listing["downloads"]) == 4

# A card saved as vision-language is listed, resolved and edited as text generation.
# cards.json keeps "vlm" until that card is saved, so an earlier version can read it.
older = Path(tmp.name) / "vlm-library"
older.mkdir()
saved_vlm = {**cards.validate(make("seer", "llm", revision=revision)), "family": "vlm"}
(older / "cards.json").write_text(json.dumps({"seer": saved_vlm}))
listed = cards.catalog(older, {})["cards"]
assert listed == [{**saved_vlm, "family": "llm"}] and "vlm" not in listed[0].values()
resolved = cards.catalog(older, {"action": "resolve", "id": "seer", "card": listed[0]})
assert resolved["family"] == "llm"
cards.catalog(older, {"action": "save", "card": make("other", "llm")})
assert json.loads((older / "cards.json").read_text())["seer"]["family"] == "vlm"
edited = dict(listed[0], name="Seer")
cards.catalog(older, {"action": "save", "card": edited, "previous": listed[0]})
assert json.loads((older / "cards.json").read_text())["seer"] == edited
cards.catalog(older, {"action": "delete", "id": "seer", "previous": edited})

# Removing one checkpoint keeps deployed weights, and the next download fetches only
# it. The models it's attached to still have their own weights.
key = next(d["key"] for d in listing["downloads"] if d["repo"] == "org/a")
listing = worker.worker("cards", {"action": "remove-download", "id": key}, base)
assert listing["cache"]["llm"] and listing["cache"]["twin"]
assert not listing["cache"]["a"]
assert len(listing["downloads"]) == 3
assert installed == worker.verify(cached)
fetched = []


def counted(url, path, *_):
    fetched.append(url)
    fetch(url, path)


with (
    patch.object(cards, "metadata", side_effect=metadata) as hub,
    patch.object(provisioning, "model_config", side_effect=config),
    patch.object(worker, "fetch", counted),
):
    listing = worker.worker("cards", {"action": "download", "id": "a"}, base)
assert hub.call_count == 1 and fetched and all("/org/a/" in url for url in fetched)
assert listing["cache"]["a"]

# Snapshots from older versions, one folder per card, are split into checkpoints
# by renaming, so nothing is downloaded again. A paused download keeps its bytes.
legacy = Path(tmp.name) / "legacy"
(legacy / "hub").mkdir(parents=True)
for part in [*card["parts"].values(), card]:
    cards.catalog(legacy, {"action": "save", "card": part})
old = cards.legacy_path(legacy, card)
hub_only = (
    patch.object(cards, "metadata", side_effect=metadata),
    patch.object(worker, "fetch", fetch),
)
with hub_only[0], hub_only[1]:
    worker.prepare_card(card, old)
# The source record of a whole-card snapshot, as older versions wrote it.
record = {"repo": card["repo"], "revision": card["revision"], "bytes": 1}
(old / "source.json").write_text(json.dumps(record))
inode = (old / "weights/model.safetensors").stat().st_ino
gg_card = cards.deployment(
    make(
        "gg",
        "llm",
        quantization="gguf",
        gguf="q4.gguf",
        tokenizer={"repo": "org/base", "revision": revision},
        revision=revision,
    )
)
cards.catalog(legacy, {"action": "save", "card": gg_card})
paused = cards.legacy_path(legacy, gg_card).with_suffix(".partial")
with hub_only[0], hub_only[1]:
    worker.prepare_card(dict(gg_card), paused)
(paused / "parts/tokenizer/weights/tokenizer.json").unlink()
paused_job = {
    "key": cards.legacy_path(legacy, gg_card).name,
    "card": gg_card,
    "total": 9,
    "state": "paused",
    "error": "",
}
cards.legacy_path(legacy, gg_card).with_suffix(".job.json").write_text(
    json.dumps(paused_job)
)
with offline[0], offline[1]:
    listing = cards.catalog(legacy, {})
assert listing["cache"]["llm"] and not old.exists()
assert len(listing["downloads"]) == 4
moved = cards.cache_paths(legacy, card)["target"] / "weights/model.safetensors"
assert moved.stat().st_ino == inode
jobs = downloads.listing(legacy, "")["jobs"]
gg_paths = cards.cache_paths(legacy, gg_card)
assert [j["key"] for j in jobs] == [cards.download_key(gg_paths)]
assert (gg_paths["target"].with_suffix(".partial") / "weights/q4.gguf").is_file()
assert (gg_paths["tokenizer"].with_suffix(".partial") / "weights/config.json").is_file()
fetched.clear()
with (
    patch.object(cards, "metadata", side_effect=metadata),
    patch.object(provisioning, "model_config", side_effect=config),
    patch.object(worker, "fetch", counted),
):
    worker.cache_download(legacy, gg_card)
assert [url.rsplit("/", 1)[1] for url in fetched] == ["tokenizer.json"]

# A card's quantization must be able to load the checkpoint. This is checked from
# config.json before any weights download, and again when planning or deploying.
files.update(
    {
        "org/gptq": {"config.json": json.dumps({"quantization_config": gptq}).encode()},
        "org/awq": {"config.json": b'{"quantization_config":{"quant_method":"AWQ"}}'},
        "org/fp8": {"config.json": b'{"quantization_config":{"quant_method":"fp8"}}'},
        "org/plain": {"config.json": b'{"torch_dtype":"bfloat16"}'},
        # Vision-language models can keep it in the text config.
        "org/vlm": {
            "config.json": json.dumps(
                {"text_config": {"quantization_config": {"quant_method": "awq"}}}
            ).encode()
        },
        "org/modelopt": {
            "config.json": b'{"torch_dtype":"bfloat16"}',
            "hf_quant_config.json": b'{"quantization":{"quant_algo":"FP8"}}',
        },
        # Marlin, SGLang's only CUDA GPTQ kernel, can't load three-bit weights.
        "org/gptq3": {
            "config.json": json.dumps(
                {"quantization_config": gptq | {"bits": 3}}
            ).encode(),
            "model.safetensors": b"gptq3",
        },
        # Older AutoGPTQ checkpoints keep their settings in a separate file.
        "org/legacy": {
            "config.json": b'{"torch_dtype":"float16"}',
            "quantize_config.json": b'{"bits":4}',
        },
    }
)
for repo in ("gptq", "awq", "fp8", "plain", "vlm", "modelopt", "legacy"):
    files["org/" + repo]["model.safetensors"] = repo.encode()
loads = {
    "gptq": {"gptq", "legacy"},
    "awq": {"awq", "vlm", "legacy"},
    "fp8": {"fp8", "plain", "legacy"},
}
reasons = {"plain": "isn’t quantized", "modelopt": "quantized with modelopt"}
checked = Path(tmp.name) / "quantization"
checked.mkdir()
with (
    patch.object(cards, "metadata", side_effect=metadata),
    patch.object(provisioning, "model_config", side_effect=config),
    patch.object(worker, "fetch", side_effect=AssertionError("downloaded weights")),
):
    for quant, accepted in loads.items():
        for repo in ("gptq", "awq", "fp8", "plain", "vlm", "modelopt", "legacy"):
            model = cards.deployment(
                make(repo, "llm", quantization=quant, revision=revision)
            )
            if repo in accepted:
                provisioning.inspect(model, download_only=True)
                continue
            try:
                worker.cache_download(checked, model)
            except ValueError as exc:
                method = "awq" if repo == "vlm" else repo
                expected = reasons.get(repo, "quantized with " + method)
                assert expected in str(exc), (quant, repo, str(exc))
            else:
                raise AssertionError(f"{quant} accepted the {repo} checkpoint")
    # Planning and deploying read the same metadata.
    mismatch = cards.deployment(
        make("gptq", "llm", quantization="awq", revision=revision)
    )
    try:
        provisioning.inspect(mismatch, spec={"runtime": "native"})
    except ValueError as exc:
        assert "Set the card’s quantization to Auto" in str(exc)
    else:
        raise AssertionError("A mismatched quantization passed planning")
    # A GPTQ checkpoint that Marlin can't load is refused before any download.
    marlin_only = "SGLang loads GPTQ checkpoints only with its Marlin kernel"
    three_bit = cards.deployment(
        make("gptq3", "llm", quantization="gptq", revision=revision)
    )
    try:
        worker.cache_download(checked, three_bit)
    except ValueError as exc:
        assert str(exc).startswith(marlin_only), str(exc)
    else:
        raise AssertionError("A GPTQ card downloaded a checkpoint Marlin can't load")
    automatic = cards.deployment(make("gptq3", "llm", revision=revision))
    try:
        provisioning.inspect(automatic, spec={"runtime": "native"})
    except ValueError as exc:
        assert str(exc).startswith(marlin_only)
    else:
        raise AssertionError("Native runtime accepted an unloadable GPTQ checkpoint")
    # Other runtimes decide for themselves.
    provisioning.inspect(automatic, spec={"runtime": "docker"})
    provisioning.inspect(automatic, download_only=True)
# A config.json that can't be read leaves the decision to the runtime, as before.
with (
    patch.object(cards, "metadata", side_effect=metadata),
    patch.object(provisioning, "model_config", return_value={}),
):
    provisioning.inspect(mismatch, download_only=True)

# Compare heterogeneous hosts, enforce memory and GPU constraints, and apply
# the selected preset to runtime arguments.
small = cards.deployment(make("planner", "llm", quantization="fp8"))
config = {
    "num_hidden_layers": 32,
    "num_attention_heads": 32,
    "num_key_value_heads": 8,
    "hidden_size": 4096,
    "max_position_embeddings": 16384,
}
mib = 1024**2
checkpoint = {
    "target": {
        "revision": revision,
        "files": {"model.safetensors": {"size": 12000 * mib}},
    },
    "draft": {
        "revision": revision,
        "files": {"model.safetensors": {"size": 500 * mib}},
    },
    "adapter-a": {
        "revision": revision,
        "files": {"adapter.safetensors": {"size": 70 * mib}},
    },
}
small["draft"] = "draft"
small["parts"] = {"draft": card["parts"]["draft"], "a": card["parts"]["a"]}


def device(index, free, sm=89):
    return {
        "index": index,
        "free_mib": free,
        "total_mib": 32768,
        "name": "test",
        "sm": sm,
    }


def peer(gpus, **extra):
    return {"online": True, "hardware": {"gpus": gpus, **extra}}


peers = {
    "old": peer([device(0, 32768, sm=75)]),
    "fragmented": peer([device(0, 4096), device(1, 25000)]),
    "unified": peer([device(0, 0)], unified=True, available_mib=26000, ram_mib=122000),
    "used": {
        **peer([device(0, 32768)]),
        "workers": {"other": {"state": "ready", "gpus": [0]}},
    },
}
plan = provisioning.plan(
    small,
    (checkpoint, config, config),
    {"preset": "latency", "node": "old", "gpus": [0]},
    peers,
)
assert plan["recommendation"]["node"] == "fragmented"
assert plan["selected"]["errors"]
# Every GPU is listed, with why it won't do.
spots = {(c["node"], *c["gpus"]): c for c in plan["candidates"]}
assert list(spots)[0] == ("fragmented", 1)
assert set(spots) == {
    ("old", 0),
    ("fragmented", 0),
    ("fragmented", 1),
    ("fragmented", 0, 1),
    ("unified", 0),
    ("used", 0),
}
assert spots["used", 0]["errors"] == ["In use by other."]
assert spots["used", 0]["held_by"] == ["other"] and spots["used", 0]["fits"] == "no"
assert (
    spots["fragmented", 0]["fits"] == "no" and spots["fragmented", 1]["fits"] == "yes"
)
# Shared memory also has to hold the rest of the system, as the launch checks it.
shared = spots["unified", 0]
assert not shared["errors"] and shared["fits"] == "no"
assert shared["short"].startswith("This model may need about 31 GiB of memory, and 25")
assert shared["required"] == provisioning.expected("llm", shared["loaded"])
# Another peer downloads every file. The local one says which it has.
assert shared["remaining"] == shared["download"] > 0
roomy = peer([device(0, 0)], unified=True, available_mib=36000, ram_mib=122000)
for state, fits, reason in (
    ({}, "yes", []),
    ({"online": False}, None, None),
    (
        {"busy": True},
        "no",
        ["This machine is busy with another change. Wait for it to finish."],
    ),
):
    answer = provisioning.plan(
        small, (checkpoint, config, config), {}, {"a": {**roomy, **state}}
    )
    found = [(c["fits"], c["errors"]) for c in answer["candidates"]]
    assert found == ([(fits, reason)] if fits else []), found
    assert bool(answer["recommendation"]) == (fits == "yes")
answer = provisioning.plan(
    small, (checkpoint, config, config), {}, {"a": {**roomy, "cached": ["target"]}}
)
assert answer["candidates"][0]["remaining"] == 570 * mib
assert plan["budget"]["draft"] == 500 * mib and plan["budget"]["adapters"] == 70 * mib
assert plan["budget"]["kv"] == 2 * 8192 * 4 * 32 * 8 * 128 * 4
assert plan["settings"]["concurrency"] == 4
# A model too big for one machine is split over machines with the same GPU, each holding
# an equal share. The figures are for one of them. This is DeepSeek V4 Flash, which took
# 87.6 GiB of each of two DGX Sparks at its peak.
gib = 1024**3
flash = cards.deployment(make("flash", "llm", revision=revision))
flash_files = {
    "target": {
        "revision": revision,
        "files": {"model.safetensors": {"size": int(155.4 * gib)}},
    }
}


def spark(free=112, **extra):
    gb10 = {"index": 0, "name": "NVIDIA GB10", "sm": 121}
    host = {"unified": True, "available_mib": free * 1024, "ram_mib": 124000}
    host |= {"arch": "aarch64", "disk_free": 900 * gib}
    return {
        "online": True,
        "joint_start": True,
        "hardware": {"gpus": [gb10], **host},
        **extra,
    }


def split_plan(peers, card=flash, files=flash_files, config=config, **request):
    query = {"local": "here", **request}
    return provisioning.plan(card, (files, config, {}), query, peers)


pair = {
    "here": spark(cached=["target"]),
    "there": spark(108),
    "tower": peer([device(0, 15000)], arch="x86_64"),
}
answer = split_plan(pair)
assert [c["fits"] for c in answer["candidates"]] == ["yes", "no", "no", "no"]
best = answer["recommendation"]
assert best == answer["candidates"][0]
assert best["members"] == ["here", "there"] and best["node"] == "here"
assert best["loaded"] == -(-int(155.4 * gib) // 2)
assert best["required"] == provisioning.expected("llm", best["loaded"])
assert 87.6 * gib < best["required"] < 106 * gib
# The figures are those of the machine with the least room to spare.
assert best["available"] == 108 * gib
assert best["fetches"] == {"here": 0, "there": int(155.4 * gib)}
assert best["remaining"] == int(155.4 * gib)
# Why a machine can't take its share, naming it unless they all say the same.
for changes, reason in (
    ({"there": spark(joint_start=False)}, "there: Update MindCluster on this machine"),
    ({"there": spark(busy=True)}, "there: This machine is busy"),
    ({"here": spark(busy=True), "there": spark(busy=True)}, "This machine is busy"),
):
    found = split_plan({**pair, **changes}, members=["here", "there"], gpus=[0])
    assert found["selected"]["errors"][0].startswith(reason), found["selected"]
    assert found["selected"]["fits"] == "no" and not found["recommendation"]
low = split_plan({**pair, "there": spark(80)})["candidates"]
low = next(c for c in low if "members" in c)
assert low["short"].startswith("there: Its share of this model may need about 106 GiB")
assert low["fits"] == "no" and not low["errors"]
# Chosen machines are taken as they are asked for. The first one takes the requests.
chosen = split_plan(pair, members=["there", "here"], gpus=[0])["selected"]
assert chosen["members"] == ["there", "here"] and chosen["node"] == "there"
# A third machine that needs an update isn't put before one that doesn't.
stale = split_plan({**pair, "stale": spark(120, joint_start=False)})
assert stale["recommendation"]["members"] == ["here", "there"]
mixed = split_plan(pair, members=["here", "tower"], gpus=[0])["selected"]
assert "Choose machines with the same kind of GPU." in mixed["errors"]
for members in (["here", "gone"], ["here", "here"], ["here", 1]):
    try:
        split_plan(pair, members=members, gpus=[0])
    except ValueError:
        pass
    else:
        raise AssertionError(f"{members} was accepted")
# One machine is suggested while it may do, even when two would fit more easily. A
# model that can't be divided, or whose family runs on one machine, isn't offered.
light = {
    "target": {"revision": revision, "files": {"m.safetensors": {"size": 90 * gib}}}
}
answer = split_plan(pair, files=light)
assert "members" not in answer["recommendation"]
assert answer["recommendation"]["fits"] == "maybe"
assert any(c["fits"] == "yes" and "members" in c for c in answer["candidates"])
odd = split_plan(pair, config=dict(config, num_attention_heads=33))
assert not odd["recommendation"]
song = cards.deployment(make("song", "tts", revision=revision))
assert all("members" not in c for c in split_plan(pair, card=song)["candidates"])
# Pipeline stages divide the layers instead, so the heads no longer matter.
staged_plan = split_plan(pair, config=dict(config, num_attention_heads=33), pp=2)
assert staged_plan["recommendation"]["members"] == ["here", "there"]
assert split_plan(pair, pp=3)["recommendation"] is None
# Two GPUs on each of two machines hold a quarter each.
quad = {
    name: {
        **peer([device(0, 30000), device(1, 30000)], arch="x86_64"),
        "joint_start": True,
    }
    for name in ("here", "there")
}
medium = {
    "target": {"revision": revision, "files": {"m.safetensors": {"size": 80 * gib}}}
}
answer = split_plan(quad, files=medium)["recommendation"]
assert answer["members"] == ["here", "there"] and answer["gpus"] == [0, 1]
assert answer["minimum"] == 20 * gib and answer["weights"] == 40 * gib
compact = provisioning.tuning(small, config, {"preset": "memory"})
assert compact["context_length"] == 4096 and compact["concurrency"] == 2
flags = worker.server_args(
    dict(spec, card=small | {"adapters": []}, tuning=compact), "/weights"
)
assert flags[flags.index("--max-total-tokens") + 1] == "8192"

# FP8 memory. A checkpoint stored as FP8 keeps its size. Online FP8 loads every 16-bit
# weight before quantizing, so only the running estimate shrinks, and embeddings stay
# 16-bit.
dense = dict(
    config, vocab_size=32000, tie_word_embeddings=False, torch_dtype="bfloat16"
)
stored = dict(dense, quantization_config={"quant_method": "fp8"})
shard = {"model.safetensors": {"size": 16000 * mib}}
shards = {"target": {"revision": revision, "files": shard}}
fp8 = cards.deployment(make("fp8plan", "llm", quantization="fp8"))
fp8_settings = provisioning.tuning(fp8, dense, {"preset": "latency"})


def fp8_fit(checkpoint_config, free, metadata=shards):
    hardware = {"gpus": [device(0, free)]}
    return provisioning.evaluate(
        fp8, metadata, checkpoint_config, {}, fp8_settings, hardware, [0], "native", ""
    )


cannot = "Available memory cannot fit the target checkpoint."
for checkpoint_config in (dense, stored):
    assert cannot in fp8_fit(checkpoint_config, 12000)["errors"]
online, serialized = fp8_fit(dense, 20000), fp8_fit(stored, 20000)
assert online["weights"] == (500 + 7750) * mib  # 500 MiB of 16-bit embeddings
assert serialized["weights"] == 16000 * mib
assert online["required"] < 20000 * mib < serialized["required"]
assert not online["errors"] and not online["warnings"]
assert online["fits"] == "yes" and serialized["fits"] == "maybe"
# Without a known 16-bit dtype the estimate keeps the full size.
assert fp8_fit(config, 20000)["weights"] == 16000 * mib
# Planning reads the whole config, so an FP8 vision-language model keeps its size
# even though the planner sees only its text config.
files["org/fp8vlm"] = {
    "config.json": json.dumps(
        {
            "torch_dtype": "bfloat16",
            "quantization_config": {"quant_method": "fp8"},
            "text_config": dense,
        }
    ).encode(),
    "model.safetensors": b"vlm",
}
vlm = cards.deployment(make("fp8vlm", "vlm", quantization="fp8", revision=revision))


def config_of(part, _, filename="config.json"):
    return json.loads(files[part["repo"]].get(filename, b"{}"))


with (
    patch.object(cards, "metadata", side_effect=metadata),
    patch.object(provisioning, "model_config", side_effect=config_of),
):
    vlm_metadata, text, _ = provisioning.inspect(vlm, spec={"runtime": "native"})
assert vlm_metadata["target"]["quantization"] == "fp8"
assert "quantization_config" not in text
vlm_metadata["target"]["files"]["model.safetensors"]["size"] = 16000 * mib
assert fp8_fit(text, 20000, vlm_metadata)["weights"] == 16000 * mib

# Planning warns when AWQ will run on SGLang's older kernel: below compute capability
# 8.0, or when the checkpoint's settings rule out Marlin.


def kernel_fit(quant, settings, sm):
    model = cards.deployment(make("kernelplan", "llm", quantization=quant))
    target = {"revision": revision, "files": shard, "quantization_settings": settings}
    hardware = {"gpus": [device(0, 32768, sm=sm)]}
    return provisioning.evaluate(
        model, {"target": target}, dense, {}, fp8_settings, hardware, [0], "native", ""
    )


older = "Below compute capability 8.0, AWQ runs on SGLang’s slower kernel"
result = kernel_fit("awq", awq, 75)
assert not result["errors"] and result["warnings"][0].startswith(older)
result = kernel_fit("awq", awq, 70)
assert result["errors"] == ["AWQ requires CUDA compute capability 7.5 or newer."]
assert not result["warnings"]
for quant in ("awq", "auto"):
    assert not kernel_fit(quant, awq, 90)["warnings"]
    assert kernel_fit(quant, awq | {"bits": 8}, 121)["warnings"] == [
        "With this checkpoint, AWQ runs on SGLang’s slower kernel with FP16 "
        "activations. Marlin needs 4-bit weights with zero points, with a group size "
        "of -1, 32, 64 or 128."
    ]
assert not kernel_fit("gptq", gptq, 90)["warnings"]
assert kernel_fit("gptq", gptq, 75)["errors"] == [
    "GPTQ requires CUDA compute capability 8.0 or newer."
]


# The compute capability check uses the method SGLang loads the checkpoint with, read
# from the whole config.json. Vision-language models keep it at the top level, and
# ModelOpt names its algorithm in config.json or in hf_quant_config.json.
def modelopt(algorithm, **extra):
    return {"quantization": {"quant_algo": algorithm, **extra}}


nvfp4_layers = {"layers.0.mlp": {"quant_algo": "NVFP4"}}
fp8_layers = {"layers.0.mlp": {"quant_algo": "FP8"}}
flat_fp4 = {"quant_method": "modelopt", "quant_algo": "W4A16_NVFP4"}
mixed = "MIXED_PRECISION"
resolved = [
    ("gptq", gptq, "gptq"),
    ("AWQ", awq, "awq"),
    ("compressed_tensors", {}, "compressed-tensors"),
    ("modelopt", None, None),
    ("modelopt", modelopt("NVFP4"), "modelopt_fp4"),
    ("modelopt", flat_fp4, "modelopt_fp4"),
    ("modelopt", modelopt("FP8"), "modelopt_fp8"),
    ("modelopt", modelopt("MXFP8"), "mxfp8"),
    ("modelopt", modelopt(mixed, quantized_layers=nvfp4_layers), "modelopt_mixed"),
    ("modelopt", modelopt(mixed, quantized_layers=fp8_layers), "w4afp8"),
    ("modelopt", {"quantization": {}}, "modelopt"),
    ("", {}, None),
]
for method, found, expected in resolved:
    assert provisioning.loaded_quantization(method, found) == expected, method

# 4-bit experts need a large kernel, compiled before the weights take the memory.
nvfp4 = {"quant_method": "modelopt", "quant_algo": "NVFP4"}
moe = {"num_experts": 256, "quantization_config": nvfp4}
fp8, mxfp4 = {"quant_method": "fp8"}, {"quant_method": "mxfp4"}
marked = dict(fp8, routed_experts_quant_method="mxfp4")
bailing = "BailingMoeV3ForCausalLM"
flash = {"model_type": "deepseek_v4", "expert_dtype": "fp4", "quantization_config": fp8}
for family, found, expected in [
    ("llm", moe, True),
    ("llm", {"text_config": moe}, True),
    ("llm", {"llm_config": moe, "quantization_config": nvfp4}, True),
    (
        "llm",
        {"text_config": {"n_routed_experts": 128}, "quantization_config": nvfp4},
        True,
    ),
    ("llm", {"quantization_config": nvfp4}, False),
    ("llm", {"num_experts": 256}, False),
    ("llm", dict(moe, model_type="deepseek_v4"), False),
    ("llm", dict(moe, quantization_config=dict(nvfp4, quant_algo="FP8")), False),
    ("tts", moe, False),
    # DeepSeek V4 as DeepSeek publishes it, converted to FP8, and NVIDIA's version.
    ("llm", flash, True),
    ("llm", dict(flash, expert_dtype=None), False),
    ("llm", dict(flash, expert_dtype=None, quantization_config=marked), True),
    ("llm", dict(flash, quantization_config=dict(fp8, moe_quant_algo="NVFP4")), False),
    ("llm", {"model_type": "gpt_oss", "quantization_config": mxfp4}, True),
    ("llm", {"model_type": "gpt_oss"}, False),
    ("llm", {"architectures": [bailing], "quantization_config": marked}, True),
    ("llm", {"architectures": [bailing], "quantization_config": fp8}, False),
    # Another model with such experts runs them with a different kernel.
    ("llm", {"architectures": ["Other"], "quantization_config": marked}, False),
]:
    assert provisioning.needs_moe_kernel({"family": family}, found) == expected, found
files.update(
    {
        "org/autovlm": files["org/fp8vlm"],
        "org/nvfp4": {
            "config.json": b'{"torch_dtype":"bfloat16"}',
            "hf_quant_config.json": json.dumps(modelopt("NVFP4")).encode(),
            "model.safetensors": b"nvfp4",
        },
        "org/flatfp4": {
            "config.json": json.dumps(
                {"quantization_config": flat_fp4 | {"quant_algo": "NVFP4"}}
            ).encode(),
            "hf_quant_config.json": b"unused",
            "model.safetensors": b"flat",
        },
        "org/modelopt8": files["org/modelopt"] | {"model.safetensors": b"modelopt"},
    }
)
for repo, method in (
    ("ct", "compressed-tensors"),
    ("mxfp4", "mxfp4"),
    ("bnb", "bitsandbytes"),
):
    quantized = {"quantization_config": {"quant_method": method}}
    files["org/" + repo] = {
        "config.json": json.dumps(quantized).encode(),
        "model.safetensors": repo.encode(),
    }
read = []


def config_reads(part, snapshot, filename="config.json"):
    read.append((part["repo"], filename))
    return config_of(part, snapshot, filename)


def capability(repo, family="llm"):
    model = cards.deployment(make(repo, family, revision=revision))
    with (
        patch.object(cards, "metadata", side_effect=metadata),
        patch.object(provisioning, "model_config", side_effect=config_reads),
    ):
        found, text, _ = provisioning.inspect(model, spec={"runtime": "native"})

    def fit(sm):
        hardware = {"gpus": [device(0, 32768, sm=sm)]}
        return provisioning.evaluate(
            model, found, text, {}, fp8_settings, hardware, [0], "native", ""
        )

    return found["target"], fit


target, fit = capability("autovlm", "vlm")
assert target["loaded_quantization"] == "fp8"
assert fit(75)["errors"] == ["FP8 requires CUDA compute capability 8.0 or newer."]
assert not fit(89)["errors"]
target, fit = capability("nvfp4")
assert target["loaded_quantization"] == "modelopt_fp4"
assert ("org/nvfp4", "hf_quant_config.json") in read
assert fit(75)["errors"] == ["NVFP4 requires CUDA compute capability 8.0 or newer."]
weight_only = "Below compute capability 10.0, NVFP4 runs weight-only"
assert not fit(90)["errors"] and fit(90)["warnings"][0].startswith(weight_only)
for sm in (100, 121):
    assert not any(w.startswith(weight_only) for w in fit(sm)["warnings"])
target, fit = capability("flatfp4")
assert target["loaded_quantization"] == "modelopt_fp4"
assert ("org/flatfp4", "hf_quant_config.json") not in read
target, fit = capability("modelopt8")
assert target["loaded_quantization"] == "modelopt_fp8"
assert fit(86)["errors"] == [
    "ModelOpt FP8 requires CUDA compute capability 8.9 or newer."
]
assert not fit(89)["errors"]
for repo, below, name, minimum in (
    ("ct", 75, "Compressed-tensors", 80),
    ("mxfp4", 75, "MXFP4", 80),
    ("bnb", 61, "bitsandbytes", 70),
):
    target, fit = capability(repo)
    error = f"{name} requires CUDA compute capability {minimum / 10} or newer."
    assert fit(below)["errors"] == [error], repo
    assert not fit(minimum)["errors"], repo

# Adapters are checked from adapter_config.json, before any weights download.
files["org/lorabase"] = {"config.json": b"{}", "model.safetensors": b"lorabase"}
files["org/la"] = {"adapter_config.json": b"{}", "adapter_model.safetensors": b"la"}
lora_card = cards.deployment(
    make(
        "lorabase",
        "llm",
        revision=revision,
        adapters=["la"],
        default_adapter="la",
        max_rank=16,
        parts={"la": make("la", "lora", revision=revision)},
    )
)


def adapter_fit(found, runtime="native"):
    adapter = {"peft_type": "LORA", "r": 8, **found}
    files["org/la"]["adapter_config.json"] = json.dumps(adapter).encode()
    read.clear()
    with (
        patch.object(cards, "metadata", side_effect=metadata),
        patch.object(provisioning, "model_config", side_effect=config_reads),
    ):
        try:
            meta, text, _ = provisioning.inspect(lora_card, spec={"runtime": runtime})
        finally:
            assert all(name.endswith(".json") for _, name in read)
    hardware = {"gpus": [device(0, 32768, sm=121)]}
    return provisioning.evaluate(
        lora_card, meta, text, {}, fp8_settings, hardware, [0], runtime, ""
    )


for found, message in (
    ({"target_modules": ["v_proj"]}, "needs both q_proj and v_proj"),
    (both | {"use_dora": True}, "uses DoRA"),
):
    try:
        adapter_fit(found)
    except ValueError as exc:
        assert message in str(exc), str(exc)
    else:
        raise AssertionError("Native runtime accepted an adapter it can’t serve")
    # The Docker image's SGLang version isn't known when planning.
    assert not adapter_fit(found, "docker")["errors"]
elsewhere = "Adapter la was trained on other/base. It works only if that model "
result = adapter_fit(both | {"base_model_name_or_path": "other/base"})
assert not result["errors"]
assert [w for w in result["warnings"] if w.startswith(elsewhere)] == [
    elsewhere + "has the same architecture and sizes as org/lorabase."
]
for base in ("ORG/lorabase", "/data/base", None):
    result = adapter_fit(both | {"base_model_name_or_path": base})
    assert not any(w.startswith("Adapter la") for w in result["warnings"]), base

# A controllable transfer preserves a partial shard on pause, resumes from
# that byte offset, and deletes partial files on cancellation.
manager = Path(tmp.name) / "manager"
manager.mkdir()
example = cards.catalog(
    manager, {"action": "save", "card": make("managed", "llm", revision=revision)}
)["cards"][0]
job = downloads.enqueue(
    manager, {"action": "start-download", "id": example["id"], "card": example}
)
key = job["key"]
cache = cards.cache_paths(manager, cards.deployment(example))["target"]
file = cache.with_suffix(".partial") / "weights/model.safetensors.part"
offsets = []


def transfer(_base, _card, check, prepare):
    prepare({})
    file.parent.mkdir(parents=True, exist_ok=True)
    offsets.append(file.stat().st_size if file.exists() else 0)
    with file.open("ab", buffering=0) as out:
        for _ in range(500):
            check()
            out.write(b"x")
            time.sleep(0.01)


with patch.object(
    cards,
    "metadata",
    return_value={
        "sha": revision,
        "siblings": [{"rfilename": "model.safetensors", "size": 500}],
    },
):
    thread = threading.Thread(target=downloads.run, args=(manager, key, transfer))
    thread.start()

    def progress():
        return downloads.listing(manager, key)["jobs"][0]

    wait(lambda: progress()["bytes"] > 4)
    downloads.control(manager, {"action": "pause-download", "id": key, "active": key})
    thread.join(timeout=4)
    assert not thread.is_alive() and progress()["state"] == "paused"
    paused_at = file.stat().st_size
    downloads.enqueue(manager, {"action": "resume-download", "id": key})
    thread = threading.Thread(target=downloads.run, args=(manager, key, transfer))
    thread.start()
    wait(lambda: progress()["bytes"] > paused_at)
    downloads.control(manager, {"action": "cancel-download", "id": key, "active": key})
    thread.join(timeout=4)
    assert not thread.is_alive() and progress()["state"] == "cancelled"
    assert offsets == [0, paused_at] and not file.exists()


# Repositories that hold the same weights twice download them once, the way SGLang
# loads them. Mistral ships consolidated.safetensors beside indexed shards.
shard_map = {
    "a": "model-00001-of-00002.safetensors",
    "b": "model-00002-of-00002.safetensors",
}
files["org/twice"] = {
    "config.json": b"{}",
    "consolidated.safetensors": b"unused",
    "model-00001-of-00002.safetensors": b"one",
    "model-00002-of-00002.safetensors": b"two",
    "model.safetensors.index.json": json.dumps({"weight_map": shard_map}).encode(),
    "text_encoder/model.safetensors": b"kept",
}
files["org/pair"] = {
    "config.json": b"{}",
    "consolidated.safetensors": b"unused",
    "model.safetensors": b"one",
}


def hub_file(repo, at, name):
    assert at == revision
    return files[repo][name]


hub_patches = (
    patch.object(cards, "metadata", lambda repo, revision: metadata(repo, revision)),
    patch.object(cards, "hub_file", hub_file),
    patch.object(worker, "fetch", lambda url, path, *_, **__: fetch(url, path)),
)
with hub_patches[0], hub_patches[1], hub_patches[2]:
    twice = cards.deployment(make("twice", "llm"))
    kept = {
        "config.json",
        "model-00001-of-00002.safetensors",
        "model-00002-of-00002.safetensors",
        "model.safetensors.index.json",
        "text_encoder/model.safetensors",
    }
    inspected = provisioning.inspect(twice, download_only=True)
    assert set(inspected["target"]["files"]) == kept
    folder = Path(tmp.name) / "twice"
    assert set(worker.prepare_card(twice, folder)["files"]) == kept
    pair = cards.deployment(make("pair", "llm"))
    pair_files = worker.prepare_card(pair, Path(tmp.name) / "pair")["files"]
    assert list(pair_files) == ["config.json", "model.safetensors"]
    # The library's Hub details count the weights SGLang loads.
    assert cards.huggingface({"repo": "org/twice"})["bytes"] == len(b"onetwokept")
    # Families with their own loaders keep every file.
    siblings = metadata("org/twice", revision)["siblings"]
    chosen = provisioning.selected("org/twice", revision, siblings, extra=True)
    assert "consolidated.safetensors" in chosen
# Weights cached with both copies are counted once.
(folder / "weights/consolidated.safetensors").write_bytes(b"unused")
manifest = json.loads((folder / "manifest.json").read_text())
manifest["files"]["consolidated.safetensors"] = {"size": 6, "sha256": "0" * 64}
(folder / "manifest.json").write_text(json.dumps(manifest))
with offline[0], offline[1]:
    cached = provisioning.inspect(twice, {"target": folder}, download_only=True)
assert set(cached["target"]["files"]) == kept


# A GGUF that llama.cpp's gguf-split divided is downloaded whole and joined into
# one file, because SGLang loads a GGUF from a single file.
def gguf_bytes(keys, tensors, alignment=32):
    def text(s):
        return struct.pack("<Q", len(s.encode())) + s.encode()

    out = bytearray(b"GGUF" + struct.pack("<IQQ", 3, len(tensors), len(keys)))
    for key, (kind, value) in keys.items():
        out += text(key) + struct.pack("<I", kind) + value
    data = bytearray()
    for name, blob in tensors.items():
        shape = struct.pack("<IQ", 1, len(blob) // 4)
        out += text(name) + shape + struct.pack("<IQ", 0, len(data))
        data += blob + b"\0" * (-len(blob) % alignment)
    out += b"\0" * (-len(out) % alignment)
    return bytes(out + data)


arch = {"general.architecture": (8, struct.pack("<Q", 5) + b"llama")}
weights = {name: bytes(range(i, i + 40)) for i, name in enumerate("abc")}


def split_keys(number):
    return {
        "split.no": (2, struct.pack("<H", number)),
        "split.count": (2, struct.pack("<H", 2)),
        "split.tensors.count": (5, struct.pack("<i", 3)),
    }


first = "Q4/m-00001-of-00002.gguf"
files["org/split"] = {
    first: gguf_bytes(arch | split_keys(0), {k: weights[k] for k in "ab"}),
    "Q4/m-00002-of-00002.gguf": gguf_bytes(split_keys(1), {"c": weights["c"]}),
    "Q8/m-00001-of-00002.gguf": b"unused",
    "Q8/m-00002-of-00002.gguf": b"unused",
    "q8.gguf": b"unused",
    "model.safetensors": b"unused",
}
whole = gguf_bytes(arch, weights)
try:
    later = "Q4/m-00002-of-00002.gguf"
    cards.validate(make("split", "llm", quantization="gguf", gguf=later))
except ValueError as exc:
    assert "first file" in str(exc)
else:
    raise AssertionError("A later file of a split GGUF was accepted")
split = cards.deployment(
    make(
        "split",
        "llm",
        quantization="gguf",
        gguf=first,
        tokenizer={"repo": "org/base"},
    )
)
with hub_patches[0], hub_patches[1], hub_patches[2]:
    # The library offers each GGUF once, by its first file.
    info = cards.huggingface({"repo": "org/split"})
    assert info["gguf"] == [first, "Q8/m-00001-of-00002.gguf", "q8.gguf"]
    assert info["gguf_parts"] == {first: 2, "Q8/m-00001-of-00002.gguf": 2}
    inspected = provisioning.inspect(split, download_only=True)
    assert set(inspected["target"]["files"]) == {first, "Q4/m-00002-of-00002.gguf"}
    # Joining needs the GGUF's size again in free space.
    size = sum(len(files["org/split"][n]) for n in inspected["target"]["files"])
    assert (
        provisioning.remaining_bytes(
            {"target": inspected["target"]}, {"target": Path(tmp.name) / "none"}
        )
        == 2 * size
    )

    # Pausing while the files are joined keeps them for the next attempt.
    folder = Path(tmp.name) / "split"

    class Paused(Exception):
        pass

    def pause():
        if list(folder.rglob("*.joining")):
            raise Paused()

    try:
        worker.snapshot("org/split", "main", folder, gguf=first, check=pause)
    except Paused:
        pass
    else:
        raise AssertionError("The join wasn't interrupted")
    assert (folder / "weights" / first).is_file()
    assert not (folder / "joined.json").exists()
    manifest = worker.snapshot("org/split", "main", folder, gguf=first)
assert list(manifest["files"]) == ["Q4/m.gguf"]
assert (folder / "weights/Q4/m.gguf").read_bytes() == whole
assert not list(folder.rglob("*-of-*.gguf")) and not list(folder.rglob("*.joining"))
assert worker.verify(folder) == manifest
# A download stopped after the join resumes without fetching the files again.
(folder / "manifest.json").unlink()
refetch = patch.object(worker, "fetch", side_effect=AssertionError("refetched"))
with hub_patches[0], refetch:
    assert worker.snapshot("org/split", "main", folder, gguf=first) == manifest
args = worker.server_args(dict(spec, card=split), "/weights")
assert "/weights/Q4/m.gguf" in args


# Diffusers repositories keep each component in its own folder, and SGLang loads
# those. A top-level copy of the whole model, as FLUX.1 ships, isn't downloaded.
files["org/flux"] = {
    "model_index.json": b"{}",
    "flux1-schnell.safetensors": b"unused",
    "ae.safetensors": b"unused",
    "transformer/config.json": b"{}",
    "transformer/diffusion_pytorch_model.safetensors": b"dit",
    "vae/diffusion_pytorch_model.safetensors": b"vae",
}
flux = cards.deployment(make("flux", "diffusion-media"))
with hub_patches[0], hub_patches[1], hub_patches[2]:
    flux_files = worker.prepare_card(flux, Path(tmp.name) / "flux")["files"]
    assert cards.huggingface({"repo": "org/flux"})["bytes"] == len(b"ditvae")
assert set(flux_files) == {
    "model_index.json",
    "transformer/config.json",
    "transformer/diffusion_pytorch_model.safetensors",
    "vae/diffusion_pytorch_model.safetensors",
}

# Search prefers what SGLang loads, and can filter and sort.
searched = []
with patch.object(cards, "hub", lambda path: searched.append(path) or []):
    cards.huggingface({"query": "qwen3"})
    cards.huggingface(
        {"query": "qwen3", "format": "any", "task": "text-to-image", "sort": "likes"}
    )
assert searched[0] == "?search=qwen3&limit=30&sort=downloads&filter=safetensors"
assert searched[1] == "?search=qwen3&limit=30&sort=likes&pipeline_tag=text-to-image"
for bad in ({"format": "onnx"}, {"sort": "random"}, {"task": "../x"}):
    try:
        cards.huggingface({"query": "qwen3", **bad})
    except ValueError:
        pass
    else:
        raise AssertionError(f"Search accepted {bad}")

# A token saved in Settings is checked, kept for the daemon's account only, and
# used in place of the daemon's HF_TOKEN. Its status never includes it.
home = Path(tmp.name) / "token"
home.mkdir()
secret = "hf_" + "a" * 34
with patch.dict(os.environ, {"HF_TOKEN": "hf_environment"}):
    with patch.object(cards, "ENVIRONMENT_TOKEN", "hf_environment"):
        assert worker.worker("huggingface", {"action": "token"}, home) == {
            "source": "environment"
        }
        try:
            worker.worker("huggingface", {"action": "save-token", "token": "a b"}, home)
        except ValueError as exc:
            assert "access token" in str(exc)
        else:
            raise AssertionError("A malformed token was saved")
        with patch.object(cards, "whoami", side_effect=ValueError("not accepted")):
            try:
                cards.save_token(home, secret)
            except ValueError:
                pass
            else:
                raise AssertionError("A token Hugging Face refused was saved")
        assert not (home / cards.TOKEN_FILE).exists()
        with patch.object(cards, "whoami", return_value="kit"):
            status = worker.worker(
                "huggingface", {"action": "save-token", "token": secret}, home
            )
        assert status == {"source": "settings", "ending": "aaaa", "account": "kit"}
        assert secret not in json.dumps(status)
        assert (home / cards.TOKEN_FILE).stat().st_mode & 0o777 == 0o600
        cards.use_token(home)
        assert cards.headers() == {"Authorization": "Bearer " + secret}
        assert cards.token_status(home)["source"] == "settings"
        cards.remove_token(home)
        assert cards.headers() == {"Authorization": "Bearer hf_environment"}
        assert cards.token_status(home) == {"source": "environment"}


# An adapter or draft can be one of several in its repository, in a folder.
for bad in ("../x", "/abs", "a/../b", "a//b", ".hidden", "a/", 5):
    try:
        cards.validate(make("bad", "lora", folder=bad))
    except ValueError:
        pass
    else:
        raise AssertionError(f"Folder {bad!r} accepted")
assert "folder" not in cards.validate(make("m", "llm", folder="x"))
same = {"repo": "o/r", "revision": revision, "gguf": None, "tokenizer": False}
same["extra"] = False
# Checkpoints cached before folders keep their key.
assert cards.part_key({**same, "folder": ""}) == cards.part_key(same)
assert cards.part_key({**same, "folder": "v2"}) != cards.part_key(same)

files["org/plain"] = {"config.json": b"{}", "model.safetensors": b"plain"}
files["org/multi"] = {
    "v1/adapter_config.json": (
        b'{"peft_type":"LORA","r":8,"target_modules":["q_proj","v_proj"]}'
    ),
    "v1/adapter_model.safetensors": b"one",
    "v2/adapter_config.json": (
        b'{"peft_type":"LORA","r":16,"target_modules":["q_proj","v_proj"]}'
    ),
    "v2/adapter_model.safetensors": b"two",
}
# Deltas meant to be merged into a model with a repository's own scripts.
files["org/merge"] = {"adapters/01.safetensors": b"delta"}
files["org/drafts"] = {
    "a/config.json": b"{}",
    "a/model.safetensors": b"draft a",
    "b/config.json": b"{}",
    "b/model.safetensors": b"draft b",
}
files["org/spark"] = {
    "config.json": b'{"num_hidden_layers":2}',
    "model.safetensors": b"spark",
    "dspark/config.json": b"{}",
    "dspark/model.safetensors": b"dspark draft",
}
home = Path(tmp.name) / "folders"
home.mkdir()
pinned = {"revision": revision}
for item in (
    make("multi", "lora", folder="v2", **pinned),
    make("merge", "lora", **pinned),
    make("drafts", "draft", algorithm="EAGLE3", folder="b", **pinned),
    make("plain", "llm", adapters=["multi"], draft="drafts", **pinned),
    make("merged", "llm", repo="org/plain", adapters=["merge"], **pinned),
):
    cards.catalog(home, {"action": "save", "card": item})
model_config = patch.object(provisioning, "model_config", side_effect=config_of)
with hub_patches[0], hub_patches[1], hub_patches[2], model_config:
    listing = worker.worker("cards", {"action": "download", "id": "multi"}, home)
    assert listing["cache"]["multi"] and not listing["cache"]["plain"]
    (stored,) = listing["downloads"]
    assert stored["selection"]["folder"] == "v2"
    weights = home / "hub" / stored["key"] / "weights"
    assert sorted(p.name for p in weights.rglob("*") if p.is_file()) == [
        "adapter_config.json",
        "adapter_model.safetensors",
    ]
    assert (weights / "v2/adapter_model.safetensors").read_bytes() == b"two"
    # SGLang can't load an adapter without adapter_config.json. The model it's
    # attached to downloads anyway.
    listing = worker.worker("cards", {"action": "download", "id": "merged"}, home)
    assert listing["cache"]["merged"]
    try:
        worker.worker("cards", {"action": "download", "id": "merge"}, home)
    except ValueError as exc:
        assert "no adapter_config.json" in str(exc)
    else:
        raise AssertionError("An adapter without adapter_config.json downloaded")
    try:
        provisioning.inspect(
            cards.catalog(home, {"action": "resolve", "id": "merged"}),
            download_only=True,
        )
    except ValueError as exc:
        assert "org/merge has no adapter_config.json" in str(exc)
    else:
        raise AssertionError("Deploying with an unloadable adapter was allowed")
plain = cards.catalog(home, {"action": "resolve", "id": "plain"})
args = worker.server_args(dict(spec, card=plain), "/weights")
assert "multi=/parts/adapter-multi/weights/v2" in args
assert args[args.index("--speculative-draft-model-path") + 1] == (
    "/parts/draft/weights/b"
)
reads = []
with hub_patches[0], hub_patches[1]:
    with patch.object(
        provisioning,
        "model_config",
        side_effect=lambda part, snap, name="config.json": (
            reads.append((part["repo"], name)) or config_of(part, snap, name)
        ),
    ):
        drafted = provisioning.inspect(plain, spec={"runtime": "native"})
assert ("org/drafts", "b/config.json") in reads
assert ("org/multi", "v2/adapter_config.json") in reads
assert set(drafted[0]["draft"]["files"]) == {"b/config.json", "b/model.safetensors"}

# Drafts in a model's own repository: MTP layers, a DSpark head in its weights,
# or a folder beside them.
mtp = {"text_config": {"num_hidden_layers": 4, "mtp_num_hidden_layers": 1}}
layers = {"kind": "mtp", "algorithm": "NEXTN", "folder": ""}
assert cards.builtin_drafts(mtp, []) == [layers]
assert cards.builtin_drafts(mtp, [], ["mtp.fc.weight"]) == [layers]
# A quantized copy whose index dropped the MTP layers offers none.
assert cards.builtin_drafts(mtp, [], ["model.layers.0.mlp.weight"]) == []
deep = {"num_hidden_layers": 61, "num_nextn_predict_layers": 1}
assert cards.builtin_drafts(deep, [], ["model.layers.61.eh_proj.weight"]) == [layers]
assert cards.builtin_drafts({"dspark_block_size": 16}, []) == [
    {"kind": "dspark", "algorithm": "DSPARK", "folder": ""}
]
assert cards.builtin_drafts({}, ["dspark", "vae", "extra/EAGLE3"]) == [
    {"kind": "folder", "algorithm": "DSPARK", "folder": "dspark"},
    {"kind": "folder", "algorithm": "EAGLE3", "folder": "extra/EAGLE3"},
]
with hub_patches[0], hub_patches[1], model_config:
    found = worker.worker(
        "huggingface", {"repo": "org/spark", "architecture": True}, home
    )
    assert found["model_folders"] == ["dspark"] and found["adapter_folders"] == []
    assert found["drafts"] == [
        {"kind": "folder", "algorithm": "DSPARK", "folder": "dspark"}
    ]
    assert worker.worker("huggingface", {"repo": "org/multi"}, home)[
        "adapter_folders"
    ] == ["v1", "v2"]

for family in ("llm", "vlm"):
    built = cards.validate(make("b", family, builtin_draft={"algorithm": "NEXTN"}))
    assert built["builtin_draft"] == {"algorithm": "NEXTN", "folder": ""}
assert "builtin_draft" not in cards.validate(
    make("e", "embedding", builtin_draft={"algorithm": "NEXTN"})
)
assert cards.validate(make("v", "vlm", draft="d"))["draft"] == "d"
for extras, message in (
    ({"builtin_draft": {"algorithm": "UNO"}}, "Choose how SGLang"),
    ({"builtin_draft": {"algorithm": "NEXTN", "x": 1}}, "Choose how SGLang"),
    ({"builtin_draft": {"algorithm": "NEXTN"}, "draft": "d"}, "Choose one draft"),
    (
        {
            "builtin_draft": {"algorithm": "NEXTN"},
            "quantization": "gguf",
            "gguf": "q4.gguf",
            "tokenizer": {"repo": "org/base"},
        },
        "GGUF",
    ),
):
    try:
        cards.validate(make("x", "llm", **extras))
    except ValueError as exc:
        assert message in str(exc), exc
    else:
        raise AssertionError(f"Accepted {extras}")
spark = cards.deployment(
    make(
        "spark",
        "llm",
        builtin_draft={"algorithm": "DSPARK", "folder": "dspark"},
        **pinned,
    )
)
args = worker.server_args(dict(spec, card=spark), "/weights")
assert args[args.index("--speculative-algorithm") + 1] == "DSPARK"
assert args[args.index("--speculative-draft-model-path") + 1] == "/weights/dspark"
assert "--speculative-draft-model-quantization" not in args
with hub_patches[0], hub_patches[1], hub_patches[2]:
    staged = worker.prepare_card(spark, Path(tmp.name) / "spark")
# The model's download brings the folder its draft is in.
assert "dspark/model.safetensors" in staged["files"]
own = cards.deployment(make("own", "llm", builtin_draft={"algorithm": "NEXTN"}))
args = worker.server_args(dict(spec, card=own), "/weights")
assert args[args.index("--speculative-algorithm") + 1] == "NEXTN"
assert args[args.index("--speculative-draft-model-path") + 1] == "/weights"

# GGUF repositories keep drafts and vision projectors beside the model's files.
# They aren't the model, and SGLang 1.0 can't load them as drafts.
files["org/quants"] = {
    "M-Q8_0.gguf": b"unused",
    "Q4_K_M/M-Q4_K_M-00001-of-00002.gguf": b"unused",
    "Q4_K_M/M-Q4_K_M-00002-of-00002.gguf": b"unused",
    "dflash-M-Q4_K_M.gguf": b"unused",
    "dflash/dflash-M-BF16.gguf": b"unused",
    "MTP/mtp-M-Q8_0.gguf": b"unused",
    "MTP/dflash-M-Q8_0.gguf": b"unused",
    "MTP/README.md": b"unused",
    "mmproj-M-F16.gguf": b"unused",
    "engram/M-engram-Q8_0.gguf_file": b"unused",
}
# A model named Eagle keeps its files: nothing beside them looks like a model.
files["org/eagle"] = {
    "Eagle-7B-Q4_K_M.gguf": b"unused",
    "Eagle-7B-Q8_0.gguf": b"unused",
}
with hub_patches[0], hub_patches[1], hub_patches[2]:
    info = cards.huggingface({"repo": "org/quants"})
    assert sorted(info["gguf"]) == [
        "M-Q8_0.gguf",
        "Q4_K_M/M-Q4_K_M-00001-of-00002.gguf",
    ]
    assert sorted(info["gguf_drafts"], key=lambda d: d["file"]) == [
        {"file": "MTP/dflash-M-Q8_0.gguf", "algorithm": "DFLASH", "parts": 1},
        {"file": "MTP/mtp-M-Q8_0.gguf", "algorithm": "NEXTN", "parts": 1},
        {"file": "dflash-M-Q4_K_M.gguf", "algorithm": "DFLASH", "parts": 1},
        {"file": "dflash/dflash-M-BF16.gguf", "algorithm": "DFLASH", "parts": 1},
    ]
    eagle = cards.huggingface({"repo": "org/eagle"})
    assert sorted(eagle["gguf"]) == ["Eagle-7B-Q4_K_M.gguf", "Eagle-7B-Q8_0.gguf"]
    assert eagle["gguf_drafts"] == []
assert cards.gguf_drafts(["Eagle-7B.gguf"]) == {}
for name, message in (
    ("MTP/mtp-M-Q8_0.gguf", "mtp-M-Q8_0.gguf is a speculative draft"),
    ("dflash/dflash-M-BF16.gguf", "is a speculative draft"),
    ("mmproj-M-F16.gguf", "mmproj-M-F16.gguf is a vision projector"),
):
    try:
        cards.validate(make("q", "llm", quantization="gguf", gguf=name))
    except ValueError as exc:
        assert message in str(exc), exc
    else:
        raise AssertionError(f"Accepted {name} as the model")
model_file = make(
    "q", "llm", quantization="gguf", gguf="M-Q8_0.gguf", tokenizer={"repo": "org/base"}
)
assert cards.validate(model_file)["gguf"] == "M-Q8_0.gguf"
