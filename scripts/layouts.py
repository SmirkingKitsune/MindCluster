"""What a checkpoint is made of: which part of a model each weight file belongs to.

Reads safetensors headers of downloaded files, and file names and sizes otherwise. The
app draws a model's parts from this, and memory estimates leave out what a pipeline never
opens. It never decides how a model is loaded."""

import contextlib
import json
import posixpath
import re
import struct

import cards
import native

# Bumped when parts are told apart differently, so a saved answer is read again.
VERSION = 1
WEIGHTS = (".safetensors", ".gguf", ".bin", ".pt", ".pth", ".onnx")
# Parts by the words near the start of a tensor's name, in the order they're tried. The
# whole-word names are ones that could begin another word.
TENSORS = (
    # Speech made from the model's output: Drama 3's decoder, Qwen Omni's talker.
    ("speech", r"audio_decoder|speech_decoder|talker|code_predictor"),
    ("codec", r"code2wav|token2wav|vocoder|codec"),
    # Layers that draft tokens for the model they come with.
    ("draft", r"mtp|nextn"),
    (
        "vision",
        r"visual|vision|image_encoder|multi_modal_projector|mm_projector"
        r"|patch_merger|(vit|mlp1)$",
    ),
    (
        "hearing",
        r"audio_tower|audio_encoder|audio_model|audio_projector|speech_encoder|speaker_encoder",
    ),
    ("score", r"(score|classifier|v_head|value_head|reward_head)$"),
)
# Parts by the folder that holds them, as diffusers and omni pipelines name them.
FOLDERS = (
    ("main", r"transformer|unet|language_model|llm|thinker"),
    ("text", r"text_encoder"),
    ("vision", r"image_encoder|vision_encoder"),
    ("vae", r"vae|vqvae"),
    ("speech", r"audio_decoder|talker"),
    ("codec", r"codec|vocoder|code2wav|token2wav"),
)
# Repositories whose names don't say what their files are, by the paths their
# SGLang-Omni pipeline opens. It opens none of the others.
PIPELINES = {
    "MiniMaxMusic3ForConditionalGeneration": {
        "language_model/": "main",
        "qwen_7B/": "speech",
        "flowmatching_vae.pth": "vae",
        "dav.pth": "codec",
    }
}
# The largest header SGLang's own loader accepts.
HEADER_LIMIT = 100 * 1024**2


def tensor_sizes(path):
    """The bytes of each tensor in a safetensors file, or None when it can't be read."""
    try:
        with path.open("rb") as file:
            length = struct.unpack("<Q", file.read(8))[0]
            if length > HEADER_LIMIT:
                return None
            header = json.loads(file.read(length))
        return {
            name: info["data_offsets"][1] - info["data_offsets"][0]
            for name, info in header.items()
            if name != "__metadata__"
        }
    except (OSError, ValueError, KeyError, TypeError, IndexError, struct.error):
        return None


def extra_layer(config):
    """Where a DeepSeek-style checkpoint numbers its draft layer, after the last one."""
    text = config.get("text_config")
    configs = [config] + ([text] if isinstance(text, dict) else [])
    if not any(
        type(c.get(key)) is int and c[key] > 0
        for c in configs
        for key in cards.MTP_KEYS
    ):
        return None
    depth = next(
        (
            c["num_hidden_layers"]
            for c in reversed(configs)
            if type(c.get("num_hidden_layers")) is int
        ),
        None,
    )
    return None if depth is None else f".layers.{depth}."


def tensor_role(name, extra=None):
    """The part a tensor belongs to. A name that says nothing is the main model's."""
    if extra and extra in "." + name:
        return "draft"
    for word in name.split(".")[:3]:
        for role, words in TENSORS:
            if re.match(words, word):
                return role
    return "main"


def folder_role(folder):
    """The part a folder of weights holds, or None when its name doesn't say."""
    for word in reversed(folder.lower().split("/")):
        for role, words in FOLDERS:
            if re.match(f"({words})", word):
                return role
        if word in cards.DRAFT_FOLDERS:
            return "draft"
    return None


def parts(files, config=None, read=lambda name: None, names=None):
    """The parts of a checkpoint, from `files`, a map of names to file records.

    `read(name)` returns the tensor sizes of one of them, or None. Without them a
    top-level file counts as the main model whole. The parts `config` or the tensor
    `names` of an index say are inside it are then listed with no size."""
    config = config if isinstance(config, dict) else {}
    pipeline = PIPELINES.get(next(iter(config.get("architectures") or []), None))
    extra = extra_layer(config)
    found, measured = {}, True

    def add(role, size, name):
        part = found.setdefault(role, {"role": role, "bytes": 0, "files": set()})
        part["bytes"] += size
        part["files"].add(name)

    # Weights at the top are the model. Folders beside them hold something else, such
    # as adapters, unless their name says what.
    whole = any(n.endswith(WEIGHTS) and "/" not in n for n in files) and not pipeline
    for name, info in files.items():
        if not name.endswith(WEIGHTS):
            continue
        folder = posixpath.dirname(name)
        if pipeline:
            role = next((r for p, r in pipeline.items() if name.startswith(p)), "other")
        elif folder:
            role = folder_role(folder) or "other"
            if whole and role == "main":
                role = "other"
        else:
            role = None
        if role:
            add(role, info["size"], name)
            continue
        sizes = read(name) if name.endswith(".safetensors") else None
        if sizes is None:
            stem = folder_role(posixpath.splitext(name)[0].lower())
            add(stem if stem in ("codec", "vae") else "main", info["size"], name)
            measured = measured and not name.endswith(".safetensors")
            continue
        for tensor, size in sizes.items():
            add(tensor_role(tensor, extra), size, name)
    if found and "main" not in found:
        # The model itself, by whatever name: Qwen3-TTS is all talker.
        largest = max(found.values(), key=lambda p: p["bytes"])
        del found[largest["role"]]
        found["main"] = {**largest, "role": "main"}
    if not measured:
        inside = {tensor_role(n, extra) for n in names or []}
        if cards.vision(config):
            inside.add("vision")
        if names is None and extra:
            inside.add("draft")
        for role in inside - set(found):
            found[role] = {"role": role, "bytes": None, "files": set()}
    order = [role for role, _ in TENSORS] + ["text", "vae", "other"]
    return {
        "parts": [
            {**part, "files": len(part["files"])}
            for part in sorted(
                found.values(),
                key=lambda p: -1 if p["role"] == "main" else order.index(p["role"]),
            )
        ],
        # Whether the sizes are of the parts themselves.
        "measured": measured and bool(found),
    }


def unloaded(siblings):
    """GGUF files beside a model's that SGLang doesn't load: llama.cpp's vision
    projectors and drafts."""
    sizes = {f["rfilename"]: f.get("size") for f in siblings}
    names = [n for n in sizes if n.endswith(".gguf")]
    drafts = cards.gguf_drafts(names)
    return [
        {"file": n, "role": "vision", "bytes": sizes[n]}
        for n in sorted(names)
        if cards.gguf_projector(n)
    ] + [
        {
            "file": name,
            "role": "draft",
            "bytes": sum(sizes.get(n) or 0 for n in cards.gguf_files(name)),
        }
        for name in cards.gguf_choices(list(drafts))
    ]


def path(base, key):
    return base / "hub" / (key + ".layout.json")


def saved(base, key):
    with contextlib.suppress(OSError, ValueError):
        found = json.loads(path(base, key).read_text())
        if found.pop("version", None) == VERSION:
            return found
    return None


def save(base, key, layout):
    path(base, key).parent.mkdir(exist_ok=True)
    native.write_record(path(base, key), {"version": VERSION, **layout})
    return layout


def used(files, selection, read):
    """`files` without the duplicate weights SGLang wouldn't load."""
    if selection.get("gguf") or selection.get("tokenizer") or selection.get("folder"):
        return files
    files = cards.components(files)
    return files if selection.get("extra") else cards.shards(files, read)


def cached(base, selection):
    """The layout of a checkpoint pinned to a commit: the saved one, or read from its
    downloaded files. None when neither is there."""
    if not re.fullmatch("[a-f0-9]{40}", selection["revision"]):
        return None
    key = cards.part_key(selection)
    found = saved(base, key)
    if found and found["measured"]:
        return found
    folder = base / "hub" / key
    try:
        files = json.loads((folder / "manifest.json").read_text())["files"]
    except (OSError, ValueError, KeyError):
        return found
    weights = folder / "weights"
    config = {}
    with contextlib.suppress(OSError, ValueError):
        config = json.loads((weights / "config.json").read_text())
    result = parts(
        used(files, selection, lambda name: (weights / name).read_bytes()),
        config,
        lambda name: tensor_sizes(weights / name),
    )
    if found and "unloaded" in found:
        result["unloaded"] = found["unloaded"]
    return save(base, key, result)


def own(card):
    """What selects a card's own checkpoint, without its tokenizer, draft or adapters."""
    return cards.checkpoints({**card, "parts": {}})["target"]


def library(base, saved_cards, read=True):
    """The layouts of these cards' own checkpoints by card ID, without asking Hugging
    Face. With `read` off, only those saved: reading a library of headers for the first
    time takes seconds."""
    found = {}
    for card in saved_cards:
        with contextlib.suppress(OSError, ValueError, KeyError):
            selection = own(card)
            layout = (
                cached(base, selection)
                if read
                else saved(base, cards.part_key(selection))
            )
            if layout:
                found[card["id"]] = layout
    return found
