"""Operator model library and Hugging Face metadata. No Hub credentials in records."""

import contextlib
import fcntl
import hashlib
import json
import os
import posixpath
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import native

FAMILIES = {
    # Text and vision-language models. Whether one reads images comes from its
    # checkpoint: see vision().
    "llm": "Text generation models",
    "diffusion-language": "Diffusion language models",
    "diffusion-media": "Diffusion media models",
    "omni": "Omni multimodal models",
    "tts": "Text-to-speech",
    "asr": "Speech recognition",
    "audio": "Other speech and audio models",
    "embedding": "Embedding models",
    "rerank": "Rerank and classification models",
    "reward": "Reward models",
    "decision": "Decision models",
    "draft": "Speculative draft models",
    "lora": "LoRA adapters",
}
# Families that were folded into another. Saved cards and deployments keep the old
# name until they're saved again, and are read as the new one.
ALIASES = {"vlm": "llm"}
OMNI = {"omni", "tts", "asr", "audio"}
AUXILIARY = {"draft", "lora"}
SPECIAL = OMNI | {"diffusion-media"}
QUANTIZATION = ("auto", "fp8", "int4", "awq", "gptq", "gguf")
# Files selected only for families with their own checkpoint loader.
EXTRA_FILES = (".bin", ".pt", ".pth", ".npy", ".npz", ".onnx")
# llama.cpp's gguf-split names the files of a divided GGUF stem-00001-of-00003.gguf.
SPLIT_GGUF = re.compile(r"(.+)-(\d{5})-of-(\d{5})\.gguf")
# SGLang loads the top-level safetensors this index names, and no others.
SHARD_INDEX = "model.safetensors.index.json"
# A diffusers pipeline keeps each component's weights in a folder this file names.
PIPELINE_INDEX = "model_index.json"
SINGLE_FILE_WEIGHTS = (".safetensors", ".bin", ".pt", ".pth", ".ckpt")
# Search choices, as the Hub API names them.
SEARCH_FORMATS = {"sglang": ["safetensors"], "gguf": ["gguf"], "any": []}
SEARCH_SORTS = ("downloads", "trendingScore", "likes", "lastModified", "createdAt")
SEARCH_TASKS = (
    "text-generation",
    "image-text-to-text",
    "text-to-image",
    "text-to-video",
    "any-to-any",
    "text-to-speech",
    "automatic-speech-recognition",
    "feature-extraction",
    "text-ranking",
    "text-classification",
)
# The Hugging Face token saved in Settings, which takes the place of HF_TOKEN.
TOKEN_FILE = "huggingface.json"
ENVIRONMENT_TOKEN = os.environ.get("HF_TOKEN")
ALGORITHMS = ("EAGLE3", "EAGLE", "STANDALONE", "DFLASH", "DSPARK")
# Speculating with a draft in the model's own repository. NEXTN is SGLang's name
# for the multi-token prediction (MTP) layers some checkpoints carry.
BUILTIN_ALGORITHMS = ("NEXTN", "DSPARK", "EAGLE3", "EAGLE", "DFLASH")
# The config keys that mark MTP layers, and a DSpark draft bundled in the weights.
MTP_KEYS = ("num_nextn_predict_layers", "mtp_num_hidden_layers", "num_mtp_layers")
DSPARK_KEYS = (
    "dspark_block_size",
    "dspark_markov_rank",
    "dspark_noise_token_id",
    "dspark_target_layer_ids",
)
# Folders in a model's repository that hold a draft, and the algorithm each takes.
DRAFT_FOLDERS = {
    "dspark": "DSPARK",
    "mtp": "NEXTN",
    "nextn": "NEXTN",
    "eagle3": "EAGLE3",
    "eagle": "EAGLE",
    "dflash": "DFLASH",
    "draft": "EAGLE3",
    "drafter": "EAGLE3",
    "speculator": "EAGLE3",
}
# Drafts and llama.cpp vision projectors kept as GGUF files beside a model's,
# named like dflash-Model-Q8_0.gguf and mmproj-Model-F16.gguf.
DRAFT_FILE = re.compile(
    r"(dflash|dspark|eagle3|eagle|mtp|nextn|drafter|draft|speculator)[-_.]", re.I
)
PROJECTOR_FILE = re.compile(r"mmproj[-_.]", re.I)
FOLDER = re.compile(r"[A-Za-z0-9_+-][A-Za-z0-9_.+-]*(/[A-Za-z0-9_+-][A-Za-z0-9_.+-]*)*")
IDENTIFIER = r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}"


def check(value, message):
    if not value:
        raise ValueError(message)


def canonical(family):
    """A family's current name: a vision-language card is a text generation card."""
    return ALIASES.get(family, family)


def current(card):
    """A saved card as this version reads it, without rewriting the saved copy."""
    if not isinstance(card, dict) or card.get("family") not in ALIASES:
        return card
    return {**card, "family": canonical(card["family"])}


def vision(config):
    """Whether a checkpoint reads images, from its config.json.

    Like SGLang, this keys on the vision tower: several configs keep a null
    vision_config, and a checkpoint can declare itself text only."""
    return (
        isinstance(config, dict)
        and isinstance(config.get("vision_config"), dict)
        and not config.get("language_model_only")
    )


def source(data):
    repo, revision = data.get("repo", ""), data.get("revision", "main")
    check(
        isinstance(repo, str)
        and re.fullmatch(r"[\w-][\w.-]*/[\w-][\w.-]*", repo, re.ASCII)
        and ".." not in repo,
        "Use a Hugging Face repository in owner/model form",
    )
    check(
        isinstance(revision, str)
        and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./+-]{0,199}", revision)
        and ".." not in revision,
        "Specify a revision, tag or commit",
    )
    return {"repo": repo, "revision": revision}


def folder(value):
    """A folder in a repository, such as dspark or adapters/v2. Empty for the top."""
    check(
        value == ""
        or (isinstance(value, str) and len(value) <= 200 and FOLDER.fullmatch(value)),
        "Enter a folder in the repository, such as dspark",
    )
    return value


def within(sub, name):
    """`name` in the repository folder `sub`."""
    return posixpath.join(sub, name) if sub else name


def validate(data):
    check(isinstance(data, dict), "Expected a model card")
    card = source(data)
    for key in ("id", "name", "family"):
        check(isinstance(data.get(key), str), f"Missing card {key}")
        card[key] = data[key].strip()
    check(re.fullmatch(IDENTIFIER, card["id"]), "Invalid card ID")
    check(0 < len(card["name"]) <= 128, "Enter a card name up to 128 characters")
    family = card["family"] = canonical(card["family"])
    check(family in FAMILIES, "Unknown model family")
    quant = data.get("quantization", "auto")
    impl = data.get("implementation", "auto")
    check(quant in QUANTIZATION, "Unknown quantization")
    check(impl in ("auto", "sglang", "transformers"), "Unknown implementation")
    if family in SPECIAL | AUXILIARY:
        check(quant == impl == "auto", "This family uses its own checkpoint loader")
    card.update(quantization=quant, implementation=impl)
    if family == "diffusion-media":
        kind = data.get("media_kind", "auto")
        check(kind in ("auto", "image", "video"), "Unknown diffusion media type")
        card["media_kind"] = kind
    if quant == "gguf":
        filename = data.get("gguf", "")
        check(
            isinstance(filename, str)
            and re.fullmatch(r"[\w./+-]+\.gguf", filename)
            and not filename.startswith("/")
            and ".." not in filename,
            "Choose a single GGUF file in the repository",
        )
        split = gguf_split(filename)
        check(not split or split[1] == 1, "Choose the first file of a split GGUF")
        name = posixpath.basename(filename)
        check(
            not gguf_projector(filename),
            f"{name} is a vision projector for llama.cpp, not the model. "
            "Choose the model's own GGUF file",
        )
        check(
            not gguf_drafts([filename]),
            f"{name} is a speculative draft, not the model. "
            "Choose the model's own GGUF file",
        )
        card.update(gguf=filename, tokenizer=source(data.get("tokenizer", {})))
    if family == "diffusion-language":
        algorithm = data.get("dllm", "LowConfidence")
        check(re.fullmatch(IDENTIFIER, algorithm), "Invalid diffusion algorithm")
        card["dllm"] = algorithm
    if family == "draft":
        check(data.get("algorithm") in ALGORITHMS, "Select a draft algorithm")
        card["algorithm"] = data["algorithm"]
        card["specforge"] = data.get("specforge") is True
    if family in AUXILIARY and folder(data.get("folder", "")):
        # An adapter or draft that is one of several in its repository.
        card["folder"] = data["folder"]
    if family == "llm":
        adapters = data.get("adapters", [])
        check(
            isinstance(adapters, list)
            and len(adapters) <= 32
            and all(
                isinstance(x, str) and re.fullmatch(IDENTIFIER, x) for x in adapters
            )
            and len(set(adapters)) == len(adapters),
            "Choose up to 32 distinct adapters",
        )
        card["adapters"] = adapters
        rank = data.get("max_rank", 0)
        check(
            type(rank) is int and 0 <= rank <= 4096,
            "Enter the maximum LoRA rank as a whole number from 0 to 4096",
        )
        card["max_rank"] = rank
        default = data.get("default_adapter", "")
        check(default == "" or default in adapters, "Default adapter must be selected")
        card["default_adapter"] = default
    if family == "llm" and data.get("draft"):
        check(isinstance(data["draft"], str), "Invalid draft ID")
        card["draft"] = data["draft"]
    builtin = data.get("builtin_draft")
    if family == "llm" and builtin:
        check(
            isinstance(builtin, dict)
            and builtin.get("algorithm") in BUILTIN_ALGORITHMS
            and set(builtin) <= {"algorithm", "folder"},
            "Choose how SGLang speculates with the draft in this checkpoint",
        )
        check(not card.get("draft"), "Choose one draft")
        check(quant != "gguf", "SGLang loads a GGUF without its draft layers")
        card["builtin_draft"] = {
            "algorithm": builtin["algorithm"],
            "folder": folder(builtin.get("folder", "")),
        }
    return card


def resolve(card, library):
    result = dict(card)
    parts = {}
    for name in card.get("adapters", []):
        check(
            library.get(name, {}).get("family") == "lora", f"Missing LoRA card {name}"
        )
        parts[name] = library[name]
    if card.get("draft"):
        name = card["draft"]
        check(
            library.get(name, {}).get("family") == "draft", f"Missing draft card {name}"
        )
        check(
            not parts or library[name]["algorithm"] != "STANDALONE",
            "Choose an EAGLE, EAGLE3 or DFLASH draft when using LoRA",
        )
        parts[name] = library[name]
    result["parts"] = parts
    return result


def deployment(data):
    card = validate(data)
    check(card["family"] not in AUXILIARY, "Attach this card to a target model")
    parts = {key: validate(part) for key, part in data.get("parts", {}).items()}
    check(all(k == v["id"] for k, v in parts.items()), "Dependency ID mismatch")
    return resolve(card, parts)


def sources(card):
    """The other checkpoints a resolved card depends on, by their stage folder name."""
    parts = {}
    if "tokenizer" in card:
        parts["tokenizer"] = card["tokenizer"]
    for key, part in card["parts"].items():
        parts["draft" if part["family"] == "draft" else "adapter-" + key] = part
    return parts


def checkpoints(card):
    """Every checkpoint a resolved card needs, with the options selecting its files."""
    found = {
        "target": {
            "repo": card["repo"],
            "revision": card["revision"],
            "gguf": card.get("gguf"),
            "tokenizer": False,
            "extra": card["family"] in SPECIAL,
        }
    }
    if card.get("folder"):
        found["target"]["folder"] = card["folder"]
    for key, part in sources(card).items():
        found[key] = {
            "repo": part["repo"],
            "revision": part["revision"],
            "gguf": None,
            "tokenizer": key == "tokenizer",
            "extra": False,
        }
        if part.get("folder"):
            found[key]["folder"] = part["folder"]
    return found


def own(card):
    """A resolved card with only its own checkpoints: the ones it downloads.

    A model's adapters and draft are cards of their own, downloaded from their
    cards or when the model is deployed, so one that can't be downloaded never
    stops the model."""
    result = {**card, "parts": {}}
    result.pop("draft", None)
    if "adapters" in result:
        result.update(adapters=[], default_adapter="")
    return result


def part_key(selection):
    """Cached weights are keyed on what selects their files, never on card settings."""
    fields = ("repo", "revision", "gguf", "tokenizer", "extra")
    identity = {k: selection[k] for k in fields}
    # Keys from before folders keep their value.
    if selection.get("folder"):
        identity["folder"] = selection["folder"]
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def cache_paths(base, card):
    """The cache folder of each checkpoint, or None until every revision is pinned."""
    found = checkpoints(card)
    if not all(re.fullmatch("[a-f0-9]{40}", p["revision"]) for p in found.values()):
        return None
    return {key: base / "hub" / part_key(selection) for key, selection in found.items()}


def download_key(paths):
    names = sorted(path.name for path in paths.values())
    return hashlib.sha256(json.dumps(names).encode()).hexdigest()


def legacy_path(base, card):
    """Where versions before per-checkpoint caching stored a card's weights."""
    found = checkpoints(card)
    if not all(re.fullmatch("[a-f0-9]{40}", p["revision"]) for p in found.values()):
        return None
    identity = json.dumps(card, sort_keys=True).encode()
    return base / "hub" / hashlib.sha256(identity).hexdigest()


def migrate(base, known=()):
    """Split whole-card snapshots from older versions into per-checkpoint folders.

    Folders are renamed, never copied or downloaded again. A folder another process
    holds is left for a later call."""
    hub = base / "hub"
    if not hub.is_dir():
        return
    library = list(known)
    with contextlib.suppress(OSError, ValueError, KeyError):
        saved = json.loads((base / "cards.json").read_text())
        for card in saved.values():
            if card["family"] not in AUXILIARY:
                with contextlib.suppress(ValueError, KeyError):
                    library.append(resolve(card, saved))
    jobs = {}
    for path in hub.glob("*.job.json"):
        with contextlib.suppress(OSError, ValueError, KeyError):
            job = json.loads(path.read_text())
            jobs[job["key"]] = job
            library.append(job["card"])
    owners = {}
    for card in library:
        with contextlib.suppress(KeyError):
            old = legacy_path(base, card)
            if old:
                owners.setdefault(old.name, card)
    names = set()
    for path in hub.iterdir():
        name = path.name.split(".", 1)[0]
        if re.fullmatch("[a-f0-9]{64}", name):
            names.add(name)
    for name in sorted(names):
        try:
            _migrate_one(base, name, owners.get(name), jobs.get(name))
        except (OSError, ValueError, KeyError) as exc:
            print(f"Could not convert cached checkpoint {name}: {exc}", file=sys.stderr)


def _place(hub, source, selection, manifest, suffix=""):
    """Move one checkpoint folder to its cache key unless that key is busy."""
    if not source.is_dir():
        return
    key = part_key(selection)
    with (hub / (key + ".lock")).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if manifest is not None:
            size = sum(f["size"] for f in manifest["files"].values())
            native.write_record(
                source / "source.json",
                {
                    "repo": selection["repo"],
                    "revision": selection["revision"],
                    "bytes": size,
                    "selection": selection,
                },
            )
        if (hub / key).exists() or (hub / (key + suffix)).exists():
            shutil.rmtree(source)  # The same checkpoint is already here.
        else:
            source.rename(hub / (key + suffix))


def _empty(folder):
    return not folder.exists() or not any(folder.iterdir())


def _migrate_one(base, name, card, job):
    hub = base / "hub"
    folder, partial = hub / name, hub / (name + ".partial")
    info = folder / "source.json"
    recorded = json.loads(info.read_text()) if info.is_file() else None
    paths = cache_paths(base, job["card"]) if job else None
    misplaced = recorded is not None and (
        "selection" not in recorded or part_key(recorded["selection"]) != name
    )
    moved_job = paths and download_key(paths) != name
    if not (misplaced or (card and partial.is_dir()) or moved_job):
        return  # Already current. Take no lock that a download could need.
    with (hub / (name + ".lock")).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        selections = checkpoints(card) if card else {}
        recorded = json.loads(info.read_text()) if info.is_file() else None
        if recorded is not None and "selection" in recorded:
            if part_key(recorded["selection"]) != name:
                # Finish a move that was interrupted.
                _place(hub, folder, recorded["selection"], None)
        elif recorded is not None:
            manifest = json.loads((folder / "manifest.json").read_text())
            for key, child in manifest.get("parts", {}).items():
                selection = selections.get(key) or {
                    "repo": child["repo"],
                    "revision": child["revision"],
                    "gguf": None,
                    "tokenizer": key == "tokenizer",
                    "extra": False,
                }
                _place(hub, folder / "parts" / key, selection, child)
            files = manifest["files"]
            gguf = [n for n in files if n.endswith(".gguf")]
            selection = selections.get("target") or {
                "repo": manifest["repo"],
                "revision": manifest["revision"],
                "gguf": gguf[0] if len(gguf) == 1 else None,
                "tokenizer": False,
                "extra": any(n.endswith(EXTRA_FILES) for n in files),
            }
            target = {k: v for k, v in manifest.items() if k != "parts"}
            if _empty(folder / "parts"):
                shutil.rmtree(folder / "parts", ignore_errors=True)
                native.write_record(folder / "manifest.json", target)
                _place(hub, folder, selection, target)
        if card and partial.is_dir():
            # Keep interrupted downloads, so they resume where they stopped.
            for key, selection in selections.items():
                if key != "target":
                    _place(hub, partial / "parts" / key, selection, None, ".partial")
            if _empty(partial / "parts"):
                shutil.rmtree(partial / "parts", ignore_errors=True)
                _place(hub, partial, selections["target"], None, ".partial")
        if paths and download_key(paths) != name:
            moved = hub / (download_key(paths) + ".job.json")
            if not moved.exists():
                job.pop("parts", None)
                native.write_record(moved, {**job, "key": download_key(paths)})
            (hub / (name + ".job.json")).unlink()
            (hub / (name + ".job.control")).unlink(missing_ok=True)


def catalog(base, request):
    path = base / "cards.json"
    with (base / "cards.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        library = json.loads(path.read_text()) if path.exists() else {}
        action = request.get("action", "list")
        if action == "save":
            card = validate(request["card"])
            key = card["id"]
            # The app sees saved cards as current() reads them.
            check(
                current(library.get(key)) == current(request.get("previous")),
                "Card already exists or has changed. Reload the library.",
            )
            library[key] = card
        elif action == "delete":
            key = request["id"]
            check(
                key in library
                and current(library[key]) == current(request.get("previous")),
                "Card changed. Reload the library.",
            )
            del library[key]
        elif action == "resolve":
            check(request["id"] in library, "Card no longer exists")
            if "card" in request:
                check(
                    current(library[request["id"]]) == current(request["card"]),
                    "Card changed. Reopen the library before continuing.",
                )
            return resolve(current(library[request["id"]]), library)
        else:
            check(action == "list", "Unknown library operation")
        if action != "list":
            for target in library.values():
                resolve(target, library)
            native.write_record(path, library)
        examples = Path(__file__).resolve().parents[1] / "profiles/cards.json"
        migrate(base)
        cache, cached_bytes = {}, {}
        for key, card in library.items():
            paths = cache_paths(base, own(card))
            if paths:
                cache[key] = all(path.is_dir() for path in paths.values())
                try:
                    cached_bytes[key] = sum(
                        json.loads((path / "source.json").read_text())["bytes"]
                        for path in paths.values()
                    )
                except FileNotFoundError:
                    pass
        downloads = []
        for path in (base / "hub").glob("*/source.json"):
            if not re.fullmatch("[a-f0-9]{64}", path.parent.name):
                continue
            entry = {"key": path.parent.name, **json.loads(path.read_text())}
            if (used := path.parent / "used").exists():
                entry["used"] = int(used.stat().st_mtime * 1000)
            downloads.append(entry)
        return {
            "cache": cache,
            "cached_bytes": cached_bytes,
            "downloads": downloads,
            # A card saved as vision-language stays so in cards.json until it's
            # saved again, so an earlier version can still read the library.
            "cards": [current(card) for card in library.values()],
            "families": FAMILIES,
            "examples": json.loads(examples.read_text()),
            "authenticated": bool(os.getenv("HF_TOKEN")),
        }


def headers():
    token = os.getenv("HF_TOKEN")
    return {"Authorization": "Bearer " + token} if token else {}


def gguf_split(name):
    """(stem, number, count) for one file of a GGUF divided into several, else None."""
    found = SPLIT_GGUF.fullmatch(name or "")
    if not found or int(found[3]) < 2 or not 1 <= int(found[2]) <= int(found[3]):
        return None
    return found[1], int(found[2]), int(found[3])


def gguf_files(name):
    """Every file of the GGUF that `name` names, in order."""
    split = gguf_split(name)
    if not split:
        return [name]
    stem, _, count = split
    return [f"{stem}-{n:05d}-of-{count:05d}.gguf" for n in range(1, count + 1)]


def gguf_joined(name):
    """The one file a split GGUF becomes after downloading. SGLang loads one file."""
    split = gguf_split(name)
    return split[0] + ".gguf" if split else name


def gguf_choices(names):
    """The GGUF files a card can name, with how many files each is split into."""
    present = set(names)
    choices = {}
    for name in names:
        split = gguf_split(name)
        if not split:
            choices[name] = 1
        elif split[1] == 1 and all(n in present for n in gguf_files(name)):
            choices[name] = split[2]
    return choices


def gguf_drafts(names):
    """The GGUF files among `names` that hold a speculative draft, with its algorithm.

    A draft sits in a draft folder, such as MTP/ or dflash/, or is named for one,
    such as dflash-Model-Q8_0.gguf. A name counts only beside GGUF files not
    named that way, so a model that happens to be called Eagle keeps its files."""

    def by_folder(name):
        folders = [f.lower() for f in name.split("/")[:-1]]
        return next(
            (DRAFT_FOLDERS[f] for f in reversed(folders) if f in DRAFT_FOLDERS), None
        )

    def by_name(name):
        found = DRAFT_FILE.match(posixpath.basename(name))
        return DRAFT_FOLDERS[found[1].lower()] if found else None

    plain = any(
        not by_folder(n) and not by_name(n) and not gguf_projector(n) for n in names
    )
    found = {}
    for name in names:
        algorithm = (plain and by_name(name)) or by_folder(name)
        if algorithm:
            found[name] = algorithm
    return found


def gguf_projector(name):
    """Whether a GGUF is a llama.cpp vision projector rather than a model."""
    return bool(PROJECTOR_FILE.match(posixpath.basename(name)))


def shards(files, read):
    """`files` without the top-level safetensors SGLang wouldn't load.

    Some repositories hold the same weights twice, such as Mistral's
    consolidated.safetensors beside model-00001-of-00003.safetensors. Like SGLang,
    keep the top-level files that model.safetensors.index.json names or, without an
    index, model.safetensors over consolidated.safetensors. `files` maps names to
    file records and `read(name)` returns the bytes of one of them."""
    top = {n for n in files if n.endswith(".safetensors") and "/" not in n}
    if SHARD_INDEX in files and top:
        try:
            used = set(json.loads(read(SHARD_INDEX))["weight_map"].values())
        except (KeyError, TypeError, AttributeError, ValueError):
            return files
        unused = top - used if top & used else set()
    elif top == {"consolidated.safetensors", "model.safetensors"}:
        unused = {"consolidated.safetensors"}
    else:
        return files
    return {n: f for n, f in files.items() if n not in unused}


def components(files):
    """`files` without the top-level weights of a diffusers repository.

    A diffusers pipeline keeps each component's weights in its own folder, named
    in model_index.json, and SGLang loads those folders. Some repositories also
    ship the whole model as top-level files for other tools, such as FLUX.1's
    flux1-schnell.safetensors and ae.safetensors."""
    if PIPELINE_INDEX not in files:
        return files
    return {
        n: f
        for n, f in files.items()
        if "/" in n or not n.endswith(SINGLE_FILE_WEIGHTS)
    }


def saved_token(base):
    path = base / TOKEN_FILE
    if not path.is_file():
        return None
    with contextlib.suppress(ValueError, OSError):
        saved = json.loads(path.read_text())
        if isinstance(saved, dict) and isinstance(saved.get("token"), str):
            return saved
    return None


def use_token(base):
    """Use the token saved in Settings, if there is one, in place of HF_TOKEN."""
    saved = saved_token(base)
    if saved:
        os.environ["HF_TOKEN"] = saved["token"]


def token_status(base):
    """Which Hugging Face token the daemon uses, without the token itself."""
    saved = saved_token(base)
    if saved:
        return {
            "source": "settings",
            "ending": saved["token"][-4:],
            "account": saved.get("account"),
        }
    return {"source": "environment" if os.getenv("HF_TOKEN") else None}


def whoami(token):
    """The Hugging Face account a token belongs to."""
    request = urllib.request.Request(
        "https://huggingface.co/api/whoami-v2",
        headers={"Authorization": "Bearer " + token},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            account = json.loads(response.read(1024**2))
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise ValueError("Hugging Face didn’t accept this token") from exc
        raise RuntimeError(f"Hugging Face returned HTTP {exc.code}") from exc
    except (OSError, ValueError) as exc:
        raise RuntimeError(
            "Couldn’t reach Hugging Face to check the token, so it wasn’t saved"
        ) from exc
    return account.get("name") if isinstance(account, dict) else None


def save_token(base, token):
    check(
        isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_-]{8,256}", token.strip()),
        "Paste a Hugging Face access token, such as hf_…",
    )
    token = token.strip()
    record = {"token": token, "account": whoami(token)}
    path = base / TOKEN_FILE
    tmp = path.with_suffix(".tmp")
    # Only the daemon's account can read the token.
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(record, f)
    os.replace(tmp, path)
    return token_status(base)


def remove_token(base):
    (base / TOKEN_FILE).unlink(missing_ok=True)
    if ENVIRONMENT_TOKEN:
        os.environ["HF_TOKEN"] = ENVIRONMENT_TOKEN
    else:
        os.environ.pop("HF_TOKEN", None)
    return token_status(base)


def hub_file(repo, revision, name, limit=64 * 1024**2):
    """A small file from a repository at a commit, such as a shard index."""
    source({"repo": repo, "revision": revision})
    url = "https://huggingface.co/{}/resolve/{}/{}".format(
        repo, revision, urllib.parse.quote(name)
    )
    request = urllib.request.Request(url)
    # The token goes to Hugging Face only, not to the storage it redirects to.
    for key, value in headers().items():
        request.add_unredirected_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read(limit + 1)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(
            f"Hugging Face returned HTTP {exc.code} for {name} in {repo}"
        ) from exc
    except OSError as exc:
        raise RuntimeError(f"Could not read {name} from Hugging Face") from exc
    check(len(data) <= limit, f"{name} in {repo} is too large")
    return data


def hub(path):
    url = "https://huggingface.co/api/models" + path
    try:
        with urllib.request.urlopen(
            urllib.request.Request(url, headers=headers()), timeout=30
        ) as r:
            return json.load(r)
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise ValueError(
                "Check the Hugging Face token in Settings and your access to "
                "this repository"
            ) from exc
        if exc.code == 404:
            raise ValueError("Repository or revision not found") from exc
        raise RuntimeError(f"Hugging Face returned HTTP {exc.code}") from exc
    except OSError as exc:
        raise RuntimeError("Could not connect to Hugging Face") from exc


def metadata(repo, revision):
    source({"repo": repo, "revision": revision})
    meta = hub(f"/{repo}/revision/{urllib.parse.quote(revision, safe='')}?blobs=true")
    check(re.fullmatch("[a-f0-9]{40}", meta["sha"]), "Unresolved revision")
    if re.fullmatch("[a-f0-9]{40}", revision):
        check(revision == meta["sha"], "Hugging Face returned a different commit")
    return meta


def huggingface(request):
    if "query" in request:
        query = request["query"].strip()
        check(1 <= len(query) <= 150, "Enter a model name")
        form = request.get("format", "sglang")
        sort = request.get("sort", "downloads")
        task = request.get("task", "")
        check(form in SEARCH_FORMATS, "Unknown weight format")
        check(sort in SEARCH_SORTS, "Unknown sort order")
        check(task == "" or task in SEARCH_TASKS, "Unknown task")
        params = [("search", query), ("limit", 30), ("sort", sort)]
        params += [("filter", tag) for tag in SEARCH_FORMATS[form]]
        if task:
            params.append(("pipeline_tag", task))
        rows = hub("?" + urllib.parse.urlencode(params))
        return {
            "results": [
                {
                    "repo": row["id"],
                    "task": row.get("pipeline_tag"),
                    "downloads": row.get("downloads", 0),
                    **listing(row),
                }
                for row in rows
            ]
        }
    repo = source(request)["repo"]
    meta = metadata(**source(request))
    files = {f["rfilename"]: f for f in meta["siblings"]}
    try:
        weights = shards(
            components(files), lambda name: hub_file(repo, meta["sha"], name)
        )
    except (RuntimeError, ValueError):
        # The size is a guide. Count every file if the index can't be read.
        weights = files
    names = [n for n in files if n.endswith(".gguf")]
    drafts = gguf_drafts(names)
    gguf = gguf_choices([n for n in names if n not in drafts and not gguf_projector(n)])
    configs = {posixpath.dirname(n) for n in files if n.endswith("/config.json")}
    weighted = {posixpath.dirname(n) for n in files if n.endswith(".safetensors")}
    return {
        # Folders holding a PEFT adapter, "" for the top of the repository.
        "adapter_folders": sorted(
            posixpath.dirname(n)
            for n in files
            if posixpath.basename(n) == "adapter_config.json"
        ),
        # Folders holding a checkpoint of their own, such as a draft.
        "model_folders": sorted(configs & weighted),
        "revision": meta["sha"],
        "task": meta.get("pipeline_tag"),
        "gated": bool(meta.get("gated")),
        "gguf": list(gguf),
        "gguf_parts": {name: count for name, count in gguf.items() if count > 1},
        # Drafts kept as GGUF files for llama.cpp. SGLang 1.0 can't load them.
        "gguf_drafts": [
            {"file": name, "algorithm": drafts[name], "parts": count}
            for name, count in gguf_choices(list(drafts)).items()
        ],
        # Vision encoders kept as GGUF files for llama.cpp, which SGLang doesn't load.
        "gguf_projectors": [
            {"file": n, "bytes": files[n].get("size", 0)}
            for n in sorted(names)
            if gguf_projector(n)
        ],
        # The size of each GGUF choice, all its files together.
        "gguf_bytes": {
            name: sum(files[n].get("size", 0) for n in gguf_files(name) if n in files)
            for name in gguf
        },
        "bytes": sum(
            f.get("size", 0) for n, f in weights.items() if n.endswith(".safetensors")
        ),
        "downloads": meta.get("downloads", 0),
        "modified": meta.get("lastModified"),
        **listing(meta),
    }


def builtin_drafts(config, folders, weight_names=None):
    """Drafts SGLang can load from a model's own repository.

    `config` is the model's config.json, `folders` the repository folders that
    hold a checkpoint, and `weight_names` the tensor names of its weights when
    its index says them, to tell whether a quantized copy kept its MTP layers."""
    if not isinstance(config, dict):
        return []
    text = config.get("text_config")
    configs = [config] + ([text] if isinstance(text, dict) else [])
    found = []
    layers = max(
        (c.get(k) for c in configs for k in MTP_KEYS if type(c.get(k)) is int),
        default=0,
    )
    if layers > 0:
        depth = next(
            (
                c["num_hidden_layers"]
                for c in reversed(configs)
                if type(c.get("num_hidden_layers")) is int
            ),
            None,
        )
        names = weight_names or []
        # DeepSeek-style checkpoints number their MTP layer after the last layer.
        extra_layer = f".layers.{depth}." if depth is not None else None
        kept = not names or any(
            "mtp" in n or "nextn" in n or (extra_layer and extra_layer in n)
            for n in names
        )
        if kept:
            found.append({"kind": "mtp", "algorithm": "NEXTN", "folder": ""})
    if any(c.get(k) is not None for c in configs for k in DSPARK_KEYS):
        found.append({"kind": "dspark", "algorithm": "DSPARK", "folder": ""})
    for name in folders:
        algorithm = DRAFT_FOLDERS.get(posixpath.basename(name).lower())
        if algorithm:
            found.append({"kind": "folder", "algorithm": algorithm, "folder": name})
    return found


def listing(row):
    """What the library shows about a Hub repository besides its files."""
    tags = [t for t in row.get("tags", []) if isinstance(t, str)]
    return {
        "likes": row.get("likes", 0),
        "library": row.get("library_name"),
        "created": row.get("createdAt"),
        # Format and adapter tags, and the models a repository derives from.
        "tags": [
            t
            for t in tags
            if t in ("gguf", "lora", "peft", "safetensors", "diffusers")
            or t.startswith(("base_model:", "license:"))
        ][:24],
    }
