"""Checkpoint and hardware estimates shared by placement review and worker admission."""

import json
import math
import re
import shutil
import urllib.error
import urllib.parse
import urllib.request

import cards
import layouts
import native

MIB = 1024**2
PRESETS = {"throughput": (8192, 16), "latency": (8192, 4), "memory": (4096, 2)}
TUNABLE = {"llm"}
# How many tokens a speech, music or omni engine's attention cache holds on a machine
# whose GPU shares the system's memory, when nobody chose how many requests to run at
# once. SGLang-Omni otherwise takes most of what is free: 95 GB for a 4 GB model on a
# DGX Spark. No model's longest request needs more than 40960 tokens, and SGLang takes
# less when less fits.
CACHE_TOKENS = {"asr": 40960}
OMNI_CACHE_TOKENS = 65536
# The most of that cache one request takes, by the architecture in config.json, for the
# engines whose request limit can be set. MiniMax Music runs each song twice to steer it.
# Models that aren't here set their own limit.
REQUEST_TOKENS = {
    "BailingMM2NativeForConditionalGeneration": 8192,
    "BailingMoeV3AudioForConditionalGeneration": 8192,
    "DotsTTSForConditionalGeneration": 2048,
    "FireRedTTS3ForConditionalGeneration": 8192,
    "FishOmniModel": 10240,
    "FishQwen3OmniForCausalLM": 4096,
    "HiggsMultimodalQwen3ForConditionalGeneration": 4096,
    "LingV3TTSForConditionalGeneration": 4096,
    "MiniCPMO": 8192,
    "MiniMaxMusic3ForConditionalGeneration": 20480,
    "MossTTSDelayModel": 8192,
    "MossTTSLocalModel": 8192,
    "Qwen3OmniMoeForConditionalGeneration": 32768,
    "Qwen3TTSForConditionalGeneration": 8192,
    "VoxtralTTSForConditionalGeneration": 8192,
}
# What the engine sets aside for a request beyond that.
REQUEST_MARGIN = 64
# The least a cache holds, so that the longest request can start at all. SGLang-Omni keeps
# the first run of a song to the model's context, but sets aside 5000 tokens of lyrics and
# 9000 of sound for the second. That's 24243 in all, and a song that doesn't fit waits
# forever.
LEAST_TOKENS = {"MiniMaxMusic3ForConditionalGeneration": 24320}
# Speech recognition cuts a recording into pieces of about 30 seconds.
ASR_REQUEST_TOKENS = 1024
ASR_ENGINES = {
    "ArkasrForConditionalGeneration",
    "CohereAsrV2ForConditionalGeneration",
    "FunAsrNanoForConditionalGeneration",
    "HYV3SpeechForCausalLM",
    "MingV3ASRForConditionalGeneration",
    "MossTranscribeDiarizeForConditionalGeneration",
    "Qwen3ASRForConditionalGeneration",
    "WhisperForConditionalGeneration",
}
# How many requests those engines run at once when left alone.
ENGINE_REQUESTS = {"asr": 64}
OMNI_REQUESTS = 16
WEIGHTS = (".safetensors", ".gguf", ".bin", ".pt", ".pth", ".onnx")


def sources_for(card):
    return cards.sources(card)


def layout(stage, keys):
    """Where each checkpoint goes in a deployment folder."""
    return {key: stage if key == "target" else stage / "parts" / key for key in keys}


def files_for(repo, items, *, gguf=None, tokenizer=False, extra=False):
    # A split GGUF needs all of its files.
    chosen = set(cards.gguf_files(gguf)) if gguf else set()
    for item in items:
        name = item["rfilename"]
        if repo == "openai/gpt-oss-120b" and "/" in name:
            continue
        if name.endswith(".gguf"):
            if name not in chosen:
                continue
        elif name.endswith(".safetensors"):
            if gguf or tokenizer:
                continue
        elif not (
            name.endswith(
                (
                    ".model",
                    ".json",
                    ".txt",
                    ".tiktoken",
                    ".jinja",
                    ".jinja2",
                    ".yaml",
                    ".yml",
                    ".vocab",
                    ".bpe",
                )
            )
            or (
                extra
                and name.endswith((".bin", ".pt", ".pth", ".npy", ".npz", ".onnx"))
            )
        ):
            continue
        cards.check(
            re.fullmatch(r"[A-Za-z0-9_./+-]+", name)
            and ".." not in name
            and not name.startswith("/"),
            "Invalid model filename",
        )
        yield item


def selected(
    repo, revision, items, *, gguf=None, tokenizer=False, extra=False, folder=""
):
    """The files of a checkpoint to download, by name. With `folder`, only the files
    in that folder of the repository, for an adapter or draft that is one of
    several there."""
    files = {
        f["rfilename"]: f
        for f in files_for(repo, items, gguf=gguf, tokenizer=tokenizer, extra=extra)
    }
    if folder:
        return {n: f for n, f in files.items() if n.startswith(folder + "/")}
    if gguf or tokenizer:
        return files
    files = cards.components(files)
    # The index rule is SGLang's for text models. Image, speech and omni
    # pipelines load their own layouts.
    if extra:
        return files
    return cards.shards(files, lambda name: cards.hub_file(repo, revision, name))


def model_config(part, snapshot, filename="config.json"):
    if filename not in snapshot["files"]:
        return {}
    if snapshot.get("folder"):
        return json.loads((snapshot["folder"] / "weights" / filename).read_text())
    url = "https://huggingface.co/{}/resolve/{}/{}".format(
        part["repo"], snapshot["revision"], filename
    )
    request = urllib.request.Request(url)
    for key, value in cards.headers().items():
        request.add_unredirected_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read(MIB))
    except (OSError, ValueError):
        return {}


def check_int4(config):
    quant = (
        config.get("quantization_config")
        or (config.get("text_config") or {}).get("quantization_config")
        or {}
    )
    groups = (quant.get("config_groups") or {}).values()
    cards.check(
        quant.get("bits", quant.get("weight_bits")) == 4
        or any((g.get("weights") or {}).get("num_bits") == 4 for g in groups),
        "INT4 requires checkpoint metadata declaring four-bit weights",
    )


# The checkpoint quantization methods each card setting can load. SGLang refuses a
# checkpoint whose own method differs from --quantization, after the download.
LOADS = {
    "fp8": ("", "fp8"),  # FP8 quantizes an unquantized checkpoint, or loads FP8.
    "awq": ("awq",),
    "gptq": ("gptq",),  # Loaded with the GPTQ Marlin kernel.
}


def quantization_settings(config):
    """The quantization settings config.json embeds, or None."""
    text = config.get("text_config") or {}
    return (
        config.get("quantization_config")
        or text.get("quantization_config")
        or config.get("compression_config")
        or text.get("compression_config")
        or None
    )


def checkpoint_quantization(config, files):
    """The checkpoint's quantization method, "" when unquantized, None when unknown."""
    if not config:
        return None  # config.json could not be read.
    quant = quantization_settings(config)
    if isinstance(quant, dict):
        method = quant.get("quant_method")
        return method.lower() if isinstance(method, str) and method else None
    if "hf_quant_config.json" in files:
        return "modelopt"
    if {"quantize_config.json", "quant_config.json"} & set(files):
        return None  # Older AutoGPTQ and AutoAWQ checkpoints keep a separate file.
    return ""


# SGLang 1.0.0 loads AWQ and GPTQ checkpoints with its Marlin kernels when the GPUs
# (compute capability 8.0 or newer) and the checkpoint's settings allow it, unless
# --quantization names another kernel (awq/awq.py, gptq/gptq.py, marlin_utils.py).
# AWQ otherwise falls back to an older kernel that needs FP16 activations. CUDA builds
# have no other GPTQ kernel (quantization/__init__.py).
MARLIN_GROUP_SIZES = (-1, 32, 64, 128)
MARLIN_NEEDS = {
    "awq": "4-bit weights with zero points",
    "gptq": "4- or 8-bit symmetric weights and a desc_act setting",
}


def marlin_layout(method, settings):
    """Whether Marlin kernels support these AWQ or GPTQ checkpoint settings."""
    if not isinstance(settings, dict):
        return False
    if settings.get("group_size") not in MARLIN_GROUP_SIZES:
        return False
    if method == "awq":
        return settings.get("bits") == 4 and settings.get("zero_point") is True
    return (
        method == "gptq"
        and settings.get("bits") in (4, 8)
        and settings.get("sym") is True
        and settings.get("desc_act") is not None
        and settings.get("checkpoint_format") != "marlin"
        and not settings.get("is_marlin_format")
    )


def marlin(method, settings, sm):
    """Whether SGLang loads these AWQ or GPTQ settings with Marlin on these GPUs."""
    return sm >= 80 and marlin_layout(method, settings)


def marlin_requirement(method):
    return (
        f"Marlin needs {MARLIN_NEEDS[method]}, with a group size of -1, 32, 64 or 128"
    )


def check_gptq(card, config, files, spec):
    """Refuse a GPTQ checkpoint that SGLang's only CUDA GPTQ kernel can't load."""
    if checkpoint_quantization(config, files) != "gptq":
        return
    native_runtime = spec is not None and spec.get("runtime", "native") == "native"
    # A GPTQ card always asks for Marlin. Auto lets the runtime choose, and only the
    # pinned native runtime is known to lack the older kernel.
    if card.get("quantization") != "gptq" and not native_runtime:
        return
    cards.check(
        marlin_layout("gptq", quantization_settings(config)),
        "SGLang loads GPTQ checkpoints only with its Marlin kernel. "
        + marlin_requirement("gptq")
        + ". Choose a checkpoint quantized that way.",
    )


def kernel_args(quant, checkpoint):
    """SGLang flags that load an AWQ checkpoint with the fastest kernel available.

    checkpoint has config.json's quantization settings ("settings", None when it has
    none), those of a separate AutoAWQ file ("separate") and the lowest compute
    capability of the worker's GPUs ("sm", 0 when unknown).
    """
    if quant == "gptq":
        return ["--quantization", "gptq_marlin"]
    checkpoint = checkpoint or {}
    settings, sm = checkpoint.get("settings"), checkpoint.get("sm", 0)
    if isinstance(settings, dict):
        if str(settings.get("quant_method", "")).lower() != "awq":
            return []
        # SGLang reads these settings itself and moves AWQ to Marlin when it can.
        return [] if marlin("awq", settings, sm) else ["--dtype", "float16"]
    if quant != "awq":
        return []
    # SGLang finds a separate file only when --quantization names a loader for it.
    if marlin("awq", checkpoint.get("separate"), sm):
        return ["--quantization", "awq_marlin"]
    return ["--quantization", "awq", "--dtype", "float16"]


# The compute capability SGLang 1.0.0 needs for the quantization method it loads a
# checkpoint with (QuantizationConfig.get_min_capability). Where a weight-only Marlin
# kernel stands in, as for NVFP4 below 10.0 and AWQ's older kernel below 8.0, this is
# that kernel's minimum. No compressed-tensors weight scheme runs on CUDA below 8.0.
MINIMUM_CAPABILITY = {
    "fp8": 80,
    "mxfp8": 100,
    "awq": 75,
    "gptq": 80,
    "gguf": 60,
    "bitsandbytes": 70,
    "compressed-tensors": 80,
    "modelopt": 89,
    "modelopt_fp8": 89,
    "modelopt_fp4": 80,
    "modelopt_mixed": 80,
    "mxfp4": 80,
    "w4afp8": 90,
    "w8a8_fp8": 89,
    "w8a8_int8": 75,
}
QUANTIZATION_NAMES = {
    "modelopt": "ModelOpt FP8",
    "modelopt_fp8": "ModelOpt FP8",
    "modelopt_fp4": "NVFP4",
    "modelopt_mixed": "ModelOpt mixed precision",
    "compressed-tensors": "Compressed-tensors",
    "bitsandbytes": "bitsandbytes",
    "w8a8_fp8": "W8A8 FP8",
    "w8a8_int8": "W8A8 INT8",
}


def modelopt_settings(settings):
    """ModelOpt settings, from config.json or the nested hf_quant_config.json."""
    if not isinstance(settings, dict):
        return {}
    quantization = settings.get("quantization", settings)
    if not isinstance(quantization, dict):
        return {}
    nested = quantization.get("quantization")
    return nested if isinstance(nested, dict) else quantization


def loaded_quantization(method, settings):
    """The SGLang method that loads a checkpoint quantized with `method`, or None."""
    if not isinstance(method, str) or not method:
        return None
    method = method.lower()
    if method == "compressed_tensors":
        return "compressed-tensors"
    if method != "modelopt":
        return method
    if not isinstance(settings, dict):
        return None  # Settings unknown.
    # As SGLang resolves the algorithm (model_config.py, _parse_modelopt_quant_config).
    found = modelopt_settings(settings)
    algorithm = str(found.get("quant_algo") or "").upper()
    if algorithm == "MIXED_PRECISION":
        layers = found.get("quantized_layers") or {}
        nvfp4 = any(
            str(layer.get("quant_algo", "")).upper() in ("NVFP4", "W4A16_NVFP4")
            for layer in layers.values()
            if isinstance(layer, dict)
        )
        return "modelopt_mixed" if nvfp4 else "w4afp8"
    if "FP4" in algorithm:
        return "modelopt_fp4"
    if algorithm == "FP8":
        return "modelopt_fp8"
    if algorithm == "MXFP8":
        return "mxfp8"
    return "modelopt"


# Architectures whose MXFP4 experts are marked beside an FP8 quantization.
MIXED_EXPERTS = {"BailingMoeV3ForCausalLM", "BailingMoeV3VLForConditionalGeneration"}


def needs_moe_kernel(card, config):
    """Whether SGLang 1.0.0 runs this model's experts with FlashInfer's MoE kernel on a
    GB10. It does for NVFP4 experts, and for the MXFP4 ones of GPT-OSS, DeepSeek V4 and
    Bailing V3."""
    # Nemotron's omni models keep their text settings under another name.
    text = config.get("text_config") or config.get("llm_config") or config
    if card["family"] != "llm":
        return False
    settings = quantization_settings(config)
    settings = settings if isinstance(settings, dict) else {}
    method = settings.get("quant_method")
    marked = settings.get("routed_experts_quant_method") == "mxfp4"
    if text.get("model_type") == "gpt_oss":
        return method == "mxfp4"
    if text.get("model_type") == "deepseek_v4":
        # NVIDIA's NVFP4 version takes another kernel, which a GB10 doesn't have.
        packed = marked or text.get("expert_dtype") == "fp4"
        return method == "fp8" and packed and not settings.get("moe_quant_algo")
    if architecture(config) in MIXED_EXPERTS:
        return method == "fp8" and marked
    return loaded_quantization(method, settings) in (
        "modelopt_fp4",
        "modelopt_mixed",
    ) and any(
        isinstance(text.get(key), int) and text[key] > 1
        for key in ("num_experts", "n_routed_experts", "num_local_experts")
    )


def checkpoint_dtype(config):
    text = config.get("text_config") or {}
    for source in (config, text):
        for key in ("torch_dtype", "dtype"):
            if isinstance(source.get(key), str):
                return source[key].removeprefix("torch.").lower()
    return None


# A folder a pipeline takes only some tensors from, by its index and how their names start.
# SGLang-Omni opens the files that hold them and none of the others.
PARTLY_LOADED = {
    "MiniMaxMusic3ForConditionalGeneration": (
        "qwen_7B/qwen_7B/model.safetensors.index.json",
        ("model.audio_extra_embedding", "model.audio_decoder."),
    )
}


def weight_bytes(config, files, read):
    """The bytes of the weights a model loads, out of the `files` of its checkpoint.

    Some hold the model a second time in another format. Everything counts when a
    checkpoint isn't arranged the way its engine expects. `read(name)` returns one of its
    JSON files, or {}."""
    names = [name for name in files if name.endswith(WEIGHTS)]
    paths = layouts.PIPELINES.get(architecture(config), {})
    if paths and all(any(n.startswith(p) for n in names) for p in paths):
        names = [n for n in names if n.startswith(tuple(paths))]
        index, tensors = PARTLY_LOADED.get(architecture(config), ("", ()))
        folder = index.rpartition("/")[0] + "/"
        places = read(index).get("weight_map") if index in files else None
        if isinstance(places, dict):
            needed = {
                folder + str(f) for t, f in places.items() if t.startswith(tensors)
            }
            if needed and needed <= set(names):
                names = [n for n in names if n in needed or not n.startswith(folder)]
    return sum(files[name]["size"] for name in names)


def resident_weights(card, target, config, weights):
    """Bytes the target's weights hold on the GPUs once loaded and quantized."""
    if card["quantization"] != "fp8":
        return weights
    files = target.get("files", {})
    method = target.get("quantization", checkpoint_quantization(config, files))
    dtype = target.get("dtype", checkpoint_dtype(config))
    # A checkpoint stored as FP8 loads as it is. Without a known 16-bit dtype, keep
    # the full size rather than guess.
    if method != "" or dtype not in ("bfloat16", "float16"):
        return weights
    # Online FP8 halves the linear layers. Embeddings and the output head stay 16-bit.
    copies = 1 if config.get("tie_word_embeddings") is True else 2
    kept = min(
        weights,
        2 * copies * positive(config, "vocab_size") * positive(config, "hidden_size"),
    )
    return kept + math.ceil((weights - kept) / 2)


def check_quantization(card, config, files):
    quant = card["quantization"]
    if quant not in LOADS:
        return
    method = checkpoint_quantization(config, files)
    if method is None or method in LOADS[quant]:
        return
    name = quant.upper()
    if method:
        raise ValueError(
            f"This checkpoint is already quantized with {method}, so {name} can’t "
            "load it. Set the card’s quantization to Auto to use the checkpoint’s "
            "own method."
        )
    raise ValueError(
        f"{name} needs a checkpoint quantized with {name}, and this one isn’t "
        "quantized. Choose a pre-quantized checkpoint, or use FP8 or Auto."
    )


def check_adapter(config, max_rank=0):
    cards.check(config.get("peft_type") == "LORA", "Expected a LoRA adapter")
    pattern = config.get("rank_pattern") or {}
    cards.check(isinstance(pattern, dict), "Invalid LoRA rank pattern")
    ranks = [config.get("r"), *pattern.values()]
    cards.check(all(type(r) is int and r > 0 for r in ranks), "Invalid LoRA rank")
    cards.check(
        not max_rank or max(ranks) <= max_rank,
        "Adapter exceeds the maximum LoRA rank",
    )


def adapter_config(part, snapshot, max_rank=0):
    """The PEFT config of an adapter checkpoint, checked for SGLang."""
    name = cards.within(part.get("folder", ""), "adapter_config.json")
    where = f" in {part['folder']}/" if part.get("folder") else ""
    cards.check(
        name in snapshot["files"],
        f"{part['repo']} has no adapter_config.json{where}, so SGLang can’t load it "
        "as a LoRA adapter",
    )
    config = model_config(part, snapshot, name)
    check_adapter(config, max_rank)
    return config


def inspect(card, cache=None, download_only=False, *, spec=None):
    """Checkpoint files per part, read from the `cache` folder of a part if present."""
    metadata = {}
    for key, part in {"target": card, **sources_for(card)}.items():
        gguf = card.get("gguf") if key == "target" else None
        extra = key == "target" and card["family"] in cards.SPECIAL
        sub = part.get("folder", "")
        folder = (cache or {}).get(key)
        if folder is not None:
            result = json.loads((folder / "manifest.json").read_text())
            if not (gguf or key == "tokenizer" or sub):
                # Weights cached before duplicates were skipped count once.
                result["files"] = cards.components(result["files"])
            if not (gguf or extra or key == "tokenizer" or sub):
                result["files"] = cards.shards(
                    result["files"],
                    lambda name: (folder / "weights" / name).read_bytes(),
                )
            metadata[key] = {**result, "folder": folder}
            continue
        meta = cards.metadata(part["repo"], part["revision"])
        files = selected(
            part["repo"],
            meta["sha"],
            meta["siblings"],
            gguf=gguf,
            tokenizer=key == "tokenizer",
            extra=extra,
            folder=sub,
        )
        if gguf:
            cards.check(
                all(name in files for name in cards.gguf_files(gguf)),
                "GGUF file not found at this revision",
            )
        if key != "tokenizer":
            cards.check(
                any(name.endswith(WEIGHTS) for name in files),
                "No supported checkpoint weights in " + cards.within(part["repo"], sub),
            )
        cards.check(
            all(type(f.get("size")) is int and f["size"] >= 0 for f in files.values()),
            "Hugging Face did not report all file sizes for " + part["repo"],
        )
        metadata[key] = {
            "revision": meta["sha"],
            "files": files,
            "task": meta.get("pipeline_tag"),
        }
    if card["family"] == "lora":
        # An adapter card downloading on its own.
        adapter_config(card, metadata["target"])
    for key in card.get("adapters", []):
        part = metadata["adapter-" + key]
        adapter = adapter_config(card["parts"][key], part, card["max_rank"])
        if spec is not None and spec.get("runtime", "native") == "native":
            native.check_lora_layout(
                key, adapter, spec.get("sglang_version", native.VERSION)
            )
        base = adapter.get("base_model_name_or_path")
        part["base_model"] = base if isinstance(base, str) else None
    quant = card.get("quantization")
    if not download_only or quant == "int4" or quant in LOADS:
        # Read config.json before any weights download, to confirm the checkpoint
        # loads with the card's quantization.
        config = model_config(card, metadata["target"])
        if quant == "int4":
            check_int4(config)
        target = metadata["target"]
        check_quantization(card, config, target["files"])
        check_gptq(card, config, target["files"], spec)
        # Read from the whole config: vision-language models keep these at the top.
        target["quantization"] = checkpoint_quantization(config, target["files"])
        target["quantization_settings"] = quantization_settings(config)
        settings = target["quantization_settings"]
        if (
            target["quantization"] == "modelopt"
            and "quant_algo" not in modelopt_settings(settings)
            and "hf_quant_config.json" in target["files"]
        ):
            # ModelOpt LLM checkpoints name the algorithm in a separate file.
            settings = model_config(card, target, "hf_quant_config.json") or None
        target["loaded_quantization"] = loaded_quantization(
            target["quantization"], settings
        )
        target["dtype"] = checkpoint_dtype(config)
    if download_only:
        return metadata
    if card.get("gguf"):
        config = model_config(card["tokenizer"], metadata["tokenizer"])
    draft_card = card["parts"].get(card.get("draft", ""), {})
    draft = (
        model_config(
            draft_card,
            metadata["draft"],
            cards.within(draft_card.get("folder", ""), "config.json"),
        )
        if "draft" in metadata
        else {}
    )
    text = config.get("text_config") or config
    if card["family"] in cards.OMNI:
        target = metadata["target"]

        def read(name):
            return model_config(card, target, name)

        target["loaded"] = weight_bytes(config, target["files"], read)
        text = {
            **text,
            "architectures": config.get("architectures"),
            "engines": engines(config, read),
        }
    return metadata, text, draft.get("text_config") or draft


def remaining_bytes(metadata, roots):
    """Bytes still to fetch into `roots`, a folder per part. Cached parts need none."""
    remaining = 0
    for key, meta in metadata.items():
        root = roots.get(key)
        if root is None or "folder" in meta:
            continue
        marker = root / "revision"
        reuse = marker.exists() and marker.read_text() == meta["revision"]
        for name, info in meta["files"].items():
            path = root / "weights" / name
            part = path.with_suffix(path.suffix + ".part")
            present = 0
            if reuse and path.is_file() and path.stat().st_size == info["size"]:
                present = info["size"]
            elif reuse and part.is_file() and part.stat().st_size <= info["size"]:
                present = part.stat().st_size
            remaining += info["size"] - present
        # Joining a split GGUF writes it out again before its files are removed.
        for name in meta["files"]:
            split = cards.gguf_split(name)
            if split and split[1] == 1:
                remaining += sum(
                    meta["files"][n]["size"]
                    for n in cards.gguf_files(name)
                    if n in meta["files"]
                )
    return remaining


def pin_revisions(card, metadata):
    card["revision"] = metadata["target"]["revision"]
    for key, part in sources_for(card).items():
        part["revision"] = metadata[key]["revision"]


def tuning(card, config, request):
    preset = request.get("preset", "latency")
    cards.check(preset in PRESETS, "Unknown deployment preset")
    default_context, default_clients = PRESETS[preset]
    limit = positive(config, "max_position_embeddings")
    context = request.get(
        "context_length", min(default_context, limit or default_context)
    )
    clients = request.get("concurrency", default_clients)
    if card["repo"] == "Qwen/Qwen3-0.6B" and card["family"] == "llm":
        if "concurrency" not in request:
            clients = min(clients, 8)
        limit = min(limit or 8192, 8192)
        default_context = min(default_context, limit)
    cards.check(
        type(context) is int and 256 <= context <= 1048576,
        "Context must be 256–1048576 tokens",
    )
    cards.check(
        type(clients) is int and 1 <= clients <= 256, "Concurrency must be 1–256"
    )
    if card["family"] in cards.OMNI:
        usual = usual_requests(card["family"], config)
        if "concurrency" in request:
            cards.check(usual, "This model sets how many requests it runs at once")
            return {"preset": preset, "concurrency": clients}
        if usual and preset == "memory":
            return {"preset": preset, "concurrency": max(1, usual // 4)}
        return {"preset": preset}
    if card["family"] in TUNABLE:
        cards.check(
            not limit or context <= limit,
            f"Checkpoint supports up to {limit} context tokens",
        )
        if card["repo"] == "Qwen/Qwen3-0.6B":
            cards.check(
                clients <= 8 and context * clients <= 65536,
                "Use up to 8 concurrent requests for Qwen3 0.6B",
            )
        return {"preset": preset, "context_length": context, "concurrency": clients}
    return {"preset": preset}


def architecture(config):
    names = config.get("architectures")
    return names[0] if isinstance(names, list) and names else ""


# Rerankers that read a query and a document as one pair, in both directions. SGLang
# serves them only without its prefix cache and with whole prompts at a time: it stops
# at the first pair that continues a cached one, as the second document of a request does.
CROSS_ENCODERS = {
    "BertForSequenceClassification",
    "XLMRobertaForSequenceClassification",
}
CROSS_ENCODER_ARGS = [
    "--is-embedding",
    "--disable-radix-cache",
    "--chunked-prefill-size",
    "-1",
    "--attention-backend",
    "triton",
]


def request_tokens(family, config):
    """The most cache one request takes in this model's engine, or 0 if the engine sets
    its own request limit."""
    name = architecture(config)
    if family == "asr":
        return ASR_REQUEST_TOKENS if name in ASR_ENGINES else 0
    return REQUEST_TOKENS.get(name, 0)


def usual_requests(family, config):
    """How many requests of full length run at once with the usual cache, or 0 when the
    model sets that itself."""
    each = request_tokens(family, config)
    if not each:
        return 0
    if family == "asr":
        return ENGINE_REQUESTS["asr"]
    return min(OMNI_REQUESTS, OMNI_CACHE_TOKENS // each)


def cache_tokens(family, config, settings):
    """How many tokens the attention cache of a speech, music or omni engine holds."""
    usual = CACHE_TOKENS.get(family, OMNI_CACHE_TOKENS)
    each = request_tokens(family, config)
    if not each or "concurrency" not in settings:
        return usual
    tokens = (each + REQUEST_MARGIN) * settings["concurrency"]
    # One recording can be longer than the pieces most are cut into.
    least = usual if family == "asr" else LEAST_TOKENS.get(architecture(config), 0)
    return max(least, tokens)


def engines(config, read=lambda name: {}):
    """The language models inside a speech, music or omni model's config.json. `read`
    returns another JSON file of the checkpoint."""
    if architecture(config) == "MiniMaxMusic3ForConditionalGeneration":
        config = read("language_model/config.json")
    found = []

    def walk(value):
        if not isinstance(value, dict):
            return
        if value.get("vocab_size") and value.get("num_attention_heads"):
            found.append(value)
        for part in value.values():
            walk(part)

    walk(config)
    return found


def cache_bytes(family, config, settings, inner):
    """The memory of that cache, or None if config.json doesn't tell."""
    each = [kv_per_token(engine, 1) for engine in inner]
    if not each or None in each:
        return None
    return sum(each) * cache_tokens(family, config, settings)


def more_cache(family, config, settings, inner):
    """How much more memory the cache takes than it does by itself."""
    if "concurrency" not in settings or family not in cards.OMNI:
        return 0
    chosen = cache_bytes(family, config, settings, inner)
    return chosen - cache_bytes(family, config, {}, inner) if chosen else 0


def positive(config, key):
    value = config.get(key)
    return value if type(value) is int and value > 0 else 0


def kv_per_token(config, count):
    layers = positive(config, "num_hidden_layers")
    heads = positive(config, "num_attention_heads")
    kv_heads = positive(config, "num_key_value_heads") or heads
    dimension = positive(config, "head_dim") or (
        positive(config, "hidden_size") // max(1, heads)
    )
    if (
        config.get("kv_lora_rank")
        or config.get("layer_types")
        and any("attention" not in str(layer) for layer in config["layer_types"])
    ):
        return None
    if not (layers and kv_heads and dimension):
        return None
    return 4 * layers * math.ceil(kv_heads / count) * dimension


def estimate(
    card, metadata, config, draft, settings, count, unified=False, nodes=1, pp=1
):
    """The memory a model takes on one machine, with `count` of its GPUs. Each of
    `nodes` machines holds an equal share of a split model."""
    total = count * nodes
    # GPUs that hold the same layers share their cache too.
    width = max(1, total // pp)

    def size(key):
        return sum(
            f["size"]
            for name, f in metadata.get(key, {}).get("files", {}).items()
            if name.endswith(WEIGHTS)
        )

    weights = metadata.get("target", {}).get("loaded", size("target"))
    resident = resident_weights(card, metadata.get("target", {}), config, weights)
    adapters = sum(size(key) for key in metadata if key.startswith("adapter-"))
    draft_weights = size("draft")
    staged = card["family"] in cards.OMNI
    tokens = settings.get("context_length", 0) * settings.get("concurrency", 0)
    kv = kv_per_token(config, width) if tokens else None
    draft_kv = kv_per_token(draft, width) if draft_weights and tokens else 0
    kv_bytes = math.ceil(tokens * ((kv or 0) + (draft_kv or 0)) / pp)
    if staged and unified:
        # Elsewhere these engines size their own cache.
        kv = cache_bytes(card["family"], config, settings, config.get("engines", []))
        kv_bytes = kv or 0
    # Reserve all adapter bytes per GPU and a conservative runtime allowance.
    overhead = max(2 * 1024**3, math.ceil((weights + draft_weights) * 0.15 / total))
    known = (
        math.ceil((resident + draft_weights) / total) + adapters + kv_bytes + overhead
    )
    # All of it is in memory at once while a model starts.
    loaded = math.ceil((weights + draft_weights) / nodes) + adapters * count
    more = more_cache(card["family"], config, settings, config.get("engines", []))
    if unified:
        # What the launch goes by when nobody has measured this model.
        needed = math.ceil(expected(card["family"], loaded, more) / count)
        overhead += max(0, needed - known)
        known = max(known, needed)
    # Loading needs the checkpoint at its stored size. SGLang quantizes online FP8
    # only after loading every 16-bit weight, and an FP8 checkpoint is already FP8.
    minimum = math.ceil(weights / total)
    return {
        "weights": math.ceil(resident / nodes),
        "adapters": adapters,
        "draft": math.ceil(draft_weights / nodes),
        "kv": kv_bytes * count if kv is not None and draft_kv is not None else None,
        "overhead": overhead * count,
        "required": known * count if unified else known,
        "minimum": minimum * count if unified else minimum,
        "loaded": loaded,
        "more_cache": more,
        "complete": kv is not None and draft_kv is not None,
        "download": sum(
            f["size"] for meta in metadata.values() for f in meta["files"].values()
        ),
    }


# What a model's cache and working memory take, and what the rest of the system keeps,
# on a machine whose GPU shares the system's memory. Voice, music and omni models run
# more stages beside their engine: under load Drama 3 takes 30 GiB more than its weights.
ROOM = 16 * 1024**3
STAGED_ROOM = 32 * 1024**3


def expected(family, weights, more=0):
    """The memory a model of this many bytes is expected to need. `more` is what its
    cache takes beyond the usual."""
    room = STAGED_ROOM if family in cards.OMNI - {"asr"} else ROOM
    return weights + max(2 * 1024**3, math.ceil(weights * 0.15)) + room + more


def shortfall(family, weights, free_mib, total_mib, more=0, nodes=1):
    """Why a model of this many bytes, never measured, may not fit in memory that the
    system also uses, or "" when it should.

    With little else in memory, only weights that can't fit count against it: closing
    programs would free nothing, and the rest is an estimate. `weights` is this
    machine's share of a model split over `nodes`."""
    free, total = free_mib * MIB, total_mib * MIB
    need = expected(family, weights, more)
    if free >= need or (free >= weights and free >= 0.75 * total):
        return ""
    if weights >= total:
        files = (
            "Its share of this model takes" if nodes > 1 else "This model’s files take"
        )
        return (
            f"{files} {math.ceil(weights / 1024**3)} GiB of memory, "
            f"and this machine has {total // 1024**3} GiB in all."
        )
    model = "Its share of this model" if nodes > 1 else "This model"
    return (
        f"{model} may need about {math.ceil(need / 1024**3)} GiB of memory, and "
        f"{free // 1024**3} GiB is free. Close programs that use memory, then try "
        "again."
    )


def trained_elsewhere(base, repo):
    # Only a Hub repository can be compared. Training often records a local path.
    hub = isinstance(base, str) and re.fullmatch(
        r"[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*", base, re.ASCII
    )
    return bool(hub) and base.lower() != repo.lower()


def evaluate(
    card,
    metadata,
    config,
    draft,
    settings,
    hardware,
    indices,
    runtime,
    install,
    replacing_live=False,
    nodes=1,
    pp=1,
):
    """Whether one machine can run a model, or its share of one split over `nodes`."""
    by_index = {g["index"]: g for g in hardware.get("gpus", [])}
    gpus = [by_index[i] for i in indices if i in by_index]
    errors, warnings = [], []
    count = len(indices)
    if not count or len(gpus) != count or len(set(indices)) != count:
        errors.append("Choose available NVIDIA GPU indices.")
    if runtime == "native":
        if error := hardware.get("native", {}).get("error"):
            errors.append(error)
        if install == "source" and hardware.get("native", {}).get(
            "source_tools_missing"
        ):
            errors.append("Install the source build tools on this peer.")
    if runtime == "docker" and hardware.get("docker") is False:
        errors.append("Docker isn’t running on this peer, or its account can’t use it.")
    if card["family"] in cards.SPECIAL and runtime != "native":
        errors.append("This family requires a native package.")
    if card["family"] in cards.OMNI and count != 1:
        errors.append("Omni placement uses one GPU with the default pipeline.")
    if card["family"] in cards.SPECIAL and nodes > 1:
        errors.append("This kind of model runs on one machine.")
    heads = positive(config, "num_attention_heads")
    if count * nodes % pp:
        errors.append("Pipeline stages must divide the number of GPUs.")
    width = max(1, count * nodes // pp)
    if card["family"] not in cards.SPECIAL and heads and heads % width:
        errors.append("Tensor parallelism must divide the model’s attention heads.")
    if len({g.get("name") for g in gpus}) > 1:
        errors.append("Choose matching GPU models for tensor parallelism.")
    target = metadata.get("target", {})
    settings_found = target.get(
        "quantization_settings", config.get("quantization_config")
    )
    quant = card["quantization"]
    if quant in ("auto", "int4"):
        # Planning reads the whole config.json: vision-language models keep the
        # quantization settings at its top level, outside the text config.
        if "loaded_quantization" in target:
            quant = target["loaded_quantization"]
        else:
            detected = config.get("quantization_config") or {}
            quant = loaded_quantization(detected.get("quant_method"), detected)
    minimum = MINIMUM_CAPABILITY.get(quant, 0)
    name = QUANTIZATION_NAMES.get(quant, str(quant).upper())
    if any(0 < g.get("sm", 0) < minimum for g in gpus):
        errors.append(
            f"{name} requires CUDA compute capability {minimum / 10:.1f} or newer."
        )
    awq = (
        isinstance(settings_found, dict)
        and str(settings_found.get("quant_method", "")).lower() == "awq"
    )
    sm = min((g.get("sm", 0) for g in gpus), default=0)
    if awq and sm and not errors:
        slow = "AWQ runs on SGLang’s slower kernel with FP16 activations"
        if sm < 80:
            warnings.append(f"Below compute capability 8.0, {slow}.")
        elif not marlin_layout("awq", settings_found):
            needs = marlin_requirement("awq")
            warnings.append(f"With this checkpoint, {slow}. {needs}.")
    for key in card.get("adapters", []):
        base = metadata.get("adapter-" + key, {}).get("base_model")
        if trained_elsewhere(base, card["repo"]):
            warnings.append(
                f"Adapter {key} was trained on {base}. It works only if that model "
                f"has the same architecture and sizes as {card['repo']}."
            )
    if quant == "modelopt_fp4" and 0 < sm < 100 and not errors:
        warnings.append(
            "Below compute capability 10.0, NVFP4 runs weight-only through SGLang’s "
            "FP4 Marlin kernel, with 16-bit activations."
        )
    budget = estimate(
        card,
        metadata,
        config,
        draft,
        settings,
        max(count, 1),
        hardware.get("unified", False),
        nodes,
        pp,
    )
    limits = [g.get("free_mib", 0) * MIB for g in gpus]
    if hardware.get("unified"):
        available = hardware.get("available_mib", 0) * MIB
        known_free = "available_mib" in hardware
    else:
        available = min(limits, default=0)
        known_free = bool(gpus) and all(g.get("total_mib", 0) > 0 for g in gpus)
    short = ""
    if hardware.get("unified") and known_free and not replacing_live:
        # The launch refuses for the same reason.
        short = shortfall(
            card["family"],
            budget["loaded"],
            hardware["available_mib"],
            hardware.get("ram_mib", 0),
            budget["more_cache"],
            nodes,
        )
    if replacing_live:
        warnings.append(
            "Current free memory excludes what this worker releases during replacement."
        )
    elif known_free and available < budget["minimum"]:
        errors.append("Available memory cannot fit the target checkpoint.")
    if not available and not errors:
        warnings.append("Free GPU memory is unavailable.")
    enough = known_free and available >= budget["required"]
    return {
        "errors": errors,
        "warnings": warnings,
        # Refused at launch, expected to fit, or worth a try.
        "short": short,
        "fits": "no" if errors or short else "yes" if enough else "maybe",
        "available": available,
        "memory_pool": "shared memory" if hardware.get("unified") else "per GPU",
        **budget,
    }


def disk_check(path, required):
    free = shutil.disk_usage(path).free
    cards.check(
        free >= required, "Insufficient disk space for the remaining checkpoint files"
    )
    return free


def everywhere(found):
    """Messages from several machines, naming the machine where only some have one.
    `found` is each machine's list."""
    result = []
    for text in dict.fromkeys(text for own in found.values() for text in own):
        having = [node[:8] for node, own in found.items() if text in own]
        same = len(having) == len(found)
        result.append(text if same else f"{' and '.join(having)}: {text}")
    return result


def together(parts):
    """One split placement from each machine's share of it, in the order they are given.
    The first machine takes the requests. The figures are for one machine, the one with
    the least room to spare."""
    tight = min(parts, key=lambda part: part["available"] - part["required"])
    order = ("yes", "maybe", "no")
    return {
        **tight,
        "errors": everywhere({part["node"]: part["errors"] for part in parts}),
        "warnings": everywhere({part["node"]: part["warnings"] for part in parts}),
        "short": " ".join(
            everywhere({p["node"]: [p["short"]] if p["short"] else [] for p in parts})
        ),
        "fits": max((part["fits"] for part in parts), key=order.index),
        "node": parts[0]["node"],
        "members": [part["node"] for part in parts],
        "held_by": sorted({name for part in parts for name in part["held_by"]}),
        "remaining": max(part["remaining"] for part in parts),
        "fetches": {part["node"]: part["remaining"] for part in parts},
        "replacing": False,
    }


def plan(card, checkpoint, request, peers):
    """Every place this model could go, best first, with whether it fits or why not."""
    metadata, config, draft = checkpoint
    stages = request.get("pp", 1)
    cards.check(type(stages) is int and stages >= 1, "Invalid pipeline stages")
    settings = tuning(card, config, request)
    runtime, install = request.get("runtime", "native"), request.get("install", "auto")
    candidates = []
    selected = None
    # Machines that could hold a part of this model, by the kind of GPU they have.
    alike = {}
    assessors = {}
    sizes = {
        key: sum(f["size"] for f in meta["files"].values())
        for key, meta in metadata.items()
    }
    for node, peer in peers.items():
        if not peer.get("online"):
            continue
        hardware = peer.get("hardware", {})
        holders = {
            gpu: name
            for name, w in peer.get("workers", {}).items()
            if w.get("state") not in ("stopped", "failed", "staged")
            for gpu in w.get("gpus", [])
        }
        gpus = hardware.get("gpus", [])
        disk_free = hardware.get("disk_free")
        # What this peer still has to fetch.
        remaining = sum(
            size for key, size in sizes.items() if key not in peer.get("cached", ())
        )

        def assess(
            indices,
            replacing_live=False,
            hardware=hardware,
            holders=holders,
            disk_free=disk_free,
            remaining=remaining,
            peer=peer,
            node=node,
            nodes=1,
        ):
            result = evaluate(
                card,
                metadata,
                config,
                draft,
                settings,
                hardware,
                indices,
                runtime,
                install,
                replacing_live,
                nodes,
                stages if nodes > 1 else 1,
            )
            if nodes > 1 and not peer.get("joint_start"):
                result["errors"].append(
                    "Update MindCluster on this machine to split a model with it."
                )
            # What this peer has downloaded is deployed with hard links.
            if disk_free is not None and disk_free < remaining:
                result["warnings"].append(
                    "Free disk is below the full download size. Existing partial or cached files may reduce this."
                )
            held = sorted({holders[i] for i in indices if i in holders})
            if held and not replacing_live:
                result["errors"].append("In use by " + " and ".join(held) + ".")
            if peer.get("busy"):
                result["errors"].append(
                    "This machine is busy with another change. Wait for it to finish."
                )
            if result["errors"]:
                result["fits"] = "no"
            return {
                **result,
                "node": node,
                "gpus": indices,
                "held_by": held,
                "remaining": remaining,
                "replacing": replacing_live,
            }

        assessors[node] = assess
        for gpu in gpus:
            if gpu["index"] not in holders:
                alike.setdefault((hardware.get("arch"), gpu["name"]), {}).setdefault(
                    node, {}
                )[gpu["index"]] = gpu
        if node == request.get("node"):
            indices = request.get("gpus", [])
            current = peer.get("workers", {}).get(request.get("alias", ""), {})
            replacing = (
                current.get("managed")
                and current.get("gpus") == indices
                and current.get("state") in ("ready", "draining")
            )
            selected = assess(indices, bool(replacing))
        candidates += [assess([g["index"]]) for g in gpus]
        free = [g for g in gpus if g["index"] not in holders]
        for name in sorted({g["name"] for g in free}):
            same = sorted(
                (g for g in free if g["name"] == name),
                key=lambda g: (-g.get("free_mib", 0), g["index"]),
            )
            for count in (2, 4, 8, 16):
                if count <= len(same):
                    candidates.append(assess(sorted(g["index"] for g in same[:count])))

    local = request.get("local")

    def split(nodes, indices):
        return together([assessors[n](indices, nodes=len(nodes)) for n in nodes])

    def spare(node):
        # Free memory counts the same whether it's the GPU's own or the machine's.
        hardware = peers[node].get("hardware", {})
        if hardware.get("unified"):
            return hardware.get("available_mib", 0)
        return max((g.get("free_mib", 0) for g in hardware.get("gpus", [])), default=0)

    if card["family"] not in cards.SPECIAL:
        for hosts in alike.values():
            # The machines with the most free memory, and this one first among them. One
            # that needs an update first is only offered when there is no other.
            old = lambda n: not peers[n].get("joint_start")
            ranked = sorted(hosts, key=lambda n: (old(n), -spare(n), n != local, n))
            for size in (2, 4, 8, 16):
                if size > len(ranked):
                    break
                nodes = sorted(ranked[:size], key=lambda n: n != local)
                common = sorted(set.intersection(*(set(hosts[n]) for n in nodes)))
                candidates += [split(nodes, [index]) for index in common]
                for count in (2, 4, 8, 16):
                    if count <= len(common):
                        candidates.append(split(nodes, common[:count]))
    members = request.get("members") or []
    if len(members) > 1:
        cards.check(
            all(type(n) is str for n in members) and len(set(members)) == len(members),
            "Choose distinct machines",
        )
        away = [n[:8] for n in members if n not in assessors]
        cards.check(not away, " and ".join(away) + " is offline")
        indices = request.get("gpus", [])
        selected = split(members, indices)
        kinds = {
            (peers[n]["hardware"].get("arch"), g["name"])
            for n in members
            for g in peers[n]["hardware"].get("gpus", [])
            if g["index"] in indices
        }
        if len(kinds) > 1:
            selected["errors"].append("Choose machines with the same kind of GPU.")
            selected["fits"] = "no"

    def score(candidate):
        free, required = candidate["available"], candidate["required"]
        size = len(candidate["gpus"])
        margin = free - required
        fits = ("yes", "maybe", "no").index(candidate["fits"])
        # A split model takes several machines and stops when one of them does, so any
        # single machine that may do comes first.
        fits = (fits == 2, "members" in candidate, fits)
        if settings["preset"] == "memory":
            return (fits, size, max(0, margin), candidate["node"])
        if settings["preset"] == "throughput":
            return (fits, -(free / max(1, required)), size, candidate["node"])
        return (fits, size, -margin, candidate["node"])

    candidates.sort(key=score)
    pin_revisions(card, metadata)
    return {
        "card": card,
        "settings": settings,
        "budget": selected
        or (candidates[0] if candidates else None)
        or estimate(card, metadata, config, draft, settings, 1),
        "candidates": candidates,
        "recommendation": next((c for c in candidates if c["fits"] != "no"), None),
        "selected": selected,
        # How many requests this model runs at once by itself, or 0 when that can't be
        # set. Text models have it in their settings.
        "usual_requests": usual_requests(card["family"], config)
        if card["family"] in cards.OMNI
        else 0,
    }
