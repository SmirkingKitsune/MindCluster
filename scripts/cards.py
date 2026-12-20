"""Operator model library and Hugging Face metadata. No Hub credentials in records."""

import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import native

FAMILIES = {
    "llm": "Large language models",
    "diffusion-language": "Diffusion language models",
    "vlm": "Vision-language models",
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
OMNI = {"omni", "tts", "asr", "audio"}
AUXILIARY = {"draft", "lora"}
SPECIAL = OMNI | {"diffusion-media"}
QUANTIZATION = ("auto", "fp8", "int4", "awq", "gptq", "gguf")
# Files selected only for families with their own checkpoint loader.
EXTRA_FILES = (".bin", ".pt", ".pth", ".npy", ".npz", ".onnx")
ALGORITHMS = ("EAGLE3", "EAGLE", "STANDALONE", "DFLASH")
IDENTIFIER = r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}"


def check(value, message):
    if not value:
        raise ValueError(message)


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


def validate(data):
    check(isinstance(data, dict), "Expected a model card")
    card = source(data)
    for key in ("id", "name", "family"):
        check(isinstance(data.get(key), str), f"Missing card {key}")
        card[key] = data[key].strip()
    check(re.fullmatch(IDENTIFIER, card["id"]), "Invalid card ID")
    check(0 < len(card["name"]) <= 128, "Enter a card name up to 128 characters")
    family = card["family"]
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
        card.update(gguf=filename, tokenizer=source(data.get("tokenizer", {})))
    if family == "diffusion-language":
        algorithm = data.get("dllm", "LowConfidence")
        check(re.fullmatch(IDENTIFIER, algorithm), "Invalid diffusion algorithm")
        card["dllm"] = algorithm
    if family == "draft":
        check(data.get("algorithm") in ALGORITHMS, "Select a draft algorithm")
        card["algorithm"] = data["algorithm"]
        card["specforge"] = data.get("specforge") is True
    if family in ("llm", "vlm"):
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
    for key, part in sources(card).items():
        found[key] = {
            "repo": part["repo"],
            "revision": part["revision"],
            "gguf": None,
            "tokenizer": key == "tokenizer",
            "extra": False,
        }
    return found


def part_key(selection):
    """Cached weights are keyed on what selects their files, never on card settings."""
    fields = ("repo", "revision", "gguf", "tokenizer", "extra")
    identity = {k: selection[k] for k in fields}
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
            check(
                library.get(key) == request.get("previous"),
                "Card already exists or has changed. Reload the library.",
            )
            library[key] = card
        elif action == "delete":
            key = request["id"]
            check(
                key in library and library[key] == request.get("previous"),
                "Card changed. Reload the library.",
            )
            del library[key]
        elif action == "resolve":
            check(request["id"] in library, "Card no longer exists")
            if "card" in request:
                check(
                    library[request["id"]] == request["card"],
                    "Card changed. Reopen the library before continuing.",
                )
            return resolve(library[request["id"]], library)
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
            if card["family"] in AUXILIARY:
                continue
            paths = cache_paths(base, resolve(card, library))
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
            downloads.append({"key": path.parent.name, **json.loads(path.read_text())})
        return {
            "cache": cache,
            "cached_bytes": cached_bytes,
            "downloads": downloads,
            "cards": list(library.values()),
            "families": FAMILIES,
            "examples": json.loads(examples.read_text()),
            "authenticated": bool(os.getenv("HF_TOKEN")),
        }


def headers():
    token = os.getenv("HF_TOKEN")
    return {"Authorization": "Bearer " + token} if token else {}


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
                "Check the daemon’s HF_TOKEN and repository access"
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
        rows = hub(
            "?"
            + urllib.parse.urlencode(
                {"search": query, "limit": 20, "sort": "downloads"}
            )
        )
        return {
            "results": [
                {
                    "repo": row["id"],
                    "task": row.get("pipeline_tag"),
                    "downloads": row.get("downloads", 0),
                }
                for row in rows
            ]
        }
    meta = metadata(**source(request))
    files = meta["siblings"]
    return {
        "revision": meta["sha"],
        "task": meta.get("pipeline_tag"),
        "gated": bool(meta.get("gated")),
        "gguf": [f["rfilename"] for f in files if f["rfilename"].endswith(".gguf")],
        "bytes": sum(
            f.get("size", 0) for f in files if f["rfilename"].endswith(".safetensors")
        ),
    }
