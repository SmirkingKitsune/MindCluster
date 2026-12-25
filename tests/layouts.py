"""What parts a checkpoint has, from its tensor names, its folders and Hugging Face."""

import json
import struct
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cards
import layouts
import provisioning
import worker

commit = "a" * 40
tmp = tempfile.TemporaryDirectory()
base = Path(tmp.name)


def card(key, family="llm", **extras):
    return {
        "id": key,
        "name": key,
        "family": family,
        "repo": "org/" + key,
        "revision": commit,
        **extras,
    }


def safetensors(tensors):
    header, at = {"__metadata__": {"format": "pt"}}, 0
    for name, size in tensors.items():
        header[name] = {"dtype": "U8", "shape": [size], "data_offsets": [at, at + size]}
        at += size
    head = json.dumps(header).encode()
    return struct.pack("<Q", len(head)) + head + bytes(at)


def download(data, files):
    """Puts a card's checkpoint in the cache as a finished download leaves it."""
    folder = base / "hub" / cards.part_key(layouts.own(cards.validate(data)))
    for name, content in files.items():
        path = folder / "weights" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(
            content if isinstance(content, bytes) else json.dumps(content).encode()
        )
    manifest = {n: {"size": (folder / "weights" / n).stat().st_size} for n in files}
    (folder / "manifest.json").write_text(json.dumps({"files": manifest}))
    return folder


def sizes(layout):
    return {p["role"]: p["bytes"] for p in layout["parts"]}


def read(data, files):
    download(data, files)
    return layouts.library(base, [cards.validate(data)])[data["id"]]


# A vision-language model with draft layers holds all three in one checkpoint, whatever
# its repository calls them.
seeing = {"vision_config": {"depth": 2}, "num_hidden_layers": 2}
for vision, mtp in (
    ("model.visual.blocks.0.w", "mtp.layers.0.w"),
    ("vision_encoder.transformer.w", "mtp_layers.0.w"),
    ("model.vision_tower.layers.0.w", "language_model.mtp.w"),
    ("mlp1.0.w", "model.nextn.w"),
):
    found = read(
        card("seeing-" + mtp.replace(".", "-")),
        {
            "config.json": seeing,
            "model-1.safetensors": safetensors(
                {"model.language_model.layers.0.w": 60, "lm_head.weight": 5, vision: 7}
            ),
            "model-2.safetensors": safetensors({mtp: 3}),
        },
    )
    assert sizes(found) == {"main": 65, "vision": 7, "draft": 3}, found
    assert found["measured"] and found["parts"][0] == {
        "role": "main",
        "bytes": 65,
        "files": 1,
    }

# DeepSeek numbers its draft layer after the last layer. Without draft layers in
# config.json, that number is one more layer of the model.
deep = {"model.layers.0.w": 10, "model.layers.1.w": 10, "model.layers.2.w": 4}
for config, expected in (
    ({"num_hidden_layers": 2, "num_nextn_predict_layers": 1}, {"main": 20, "draft": 4}),
    ({"num_hidden_layers": 3}, {"main": 24}),
):
    key = "deep-" + str(len(expected))
    files = {"config.json": config, "model.safetensors": safetensors(deep)}
    assert sizes(read(card(key), files)) == expected

# Names that say nothing count as the model, so no part is made up.
odd = {"backbone.0.w": 8, "audiovisualizer.w": 1, "scores.w": 1, "vital.w": 1}
assert sizes(read(card("odd"), {"model.safetensors": safetensors(odd)})) == {"main": 11}

# Speech models: an audio encoder, a decoder and a codec in a file of its own.
assert sizes(
    read(
        card("listen", "asr"),
        {
            "model.safetensors": safetensors(
                {"thinker.model.w": 9, "thinker.audio_tower.w": 2}
            )
        },
    )
) == {"main": 9, "hearing": 2}
assert sizes(
    read(
        card("speak", "tts"),
        {
            "model.safetensors": safetensors(
                {"model.layers.0.w": 30, "audio_decoder_mtp.layers.0.w": 4}
            ),
            "codec.pth": bytes(6),
        },
    )
) == {"main": 30, "speech": 4, "codec": 6}
# A model that is all talker is still a model.
talk = {"talker.model.w": 20, "speaker_encoder.w": 1, "code2wav.w": 3}
assert sizes(read(card("talk", "tts"), {"model.safetensors": safetensors(talk)})) == {
    "main": 20,
    "codec": 3,
    "hearing": 1,
}

# A reranker's score head.
assert sizes(
    read(
        card("rank", "rerank"),
        {"model.safetensors": safetensors({"roberta.w": 9, "classifier.w": 1})},
    )
) == {"main": 9, "score": 1}

# A diffusers pipeline keeps each part in a folder. Its text encoder's own vision tower
# belongs to the text encoder.
picture = {
    "model_index.json": {"_class_name": "P"},
    "transformer/a.safetensors": safetensors({"blocks.w": 40}),
    "text_encoder/a.safetensors": safetensors({"model.w": 15, "visual.w": 2}),
    "text_encoder_2/a.safetensors": safetensors({"model.w": 1}),
    "vae/a.safetensors": safetensors({"decoder.w": 3}),
}
found = sizes(read(card("picture", "diffusion-media"), picture))
assert list(found) == ["main", "text", "vae"] and found["main"] < 200, found

# Adapters kept in folders beside a model aren't part of it, and neither is a folder
# that repeats it. A draft folder is named.
beside = {
    "config.json": seeing,
    "model.safetensors": safetensors({"model.w": 50}),
    "lora/adapter_model.safetensors": safetensors({"a.w": 5}),
    "transformer/copy.safetensors": safetensors({"model.w": 50}),
    "dflash/model.safetensors": safetensors({"d.w": 4}),
}
found = read(card("beside"), beside)
assert [p["role"] for p in found["parts"]] == ["main", "draft", "other"], found
assert found["parts"][0]["bytes"] == 50 and found["parts"][2]["files"] == 2

# MiniMax Music 3's repository holds a second copy that its pipeline never opens.
music = {
    "config.json": {"architectures": ["MiniMaxMusic3ForConditionalGeneration"]},
    "language_model/a.safetensors": bytes(17),
    "qwen_7B/qwen_7B/a.safetensors": bytes(18),
    "transformer/a.safetensors": bytes(9),
    "flowmatching_vae.pth": bytes(10),
    "dav.pth": bytes(1),
}
assert sizes(read(card("music", "tts"), music)) == {
    "main": 17,
    "speech": 18,
    "codec": 1,
    "vae": 10,
    "other": 9,
}

# A header that can't be read counts its file whole, and isn't called measured.
found = read(card("broken"), {"model.safetensors": b"\xff" * 40, "config.json": seeing})
assert not found["measured"]
assert sizes(found) == {"main": 40, "vision": None}

# The answer is saved, so the library lists it without opening the files again, and it
# outlives the download. An answer from another version is read again.
seen = card("seeing-mtp-layers-0-w")
with patch.object(layouts, "tensor_sizes", side_effect=AssertionError("read twice")):
    assert layouts.library(base, [seen])[seen["id"]]["measured"]
    assert layouts.library(base, [seen], read=False)
key = cards.part_key(layouts.own(seen))
worker.remove_download(base, key)
assert not (base / "hub" / key).exists()
assert sizes(layouts.library(base, [seen])[seen["id"]])["vision"] == 7
record = json.loads(layouts.path(base, key).read_text())
layouts.path(base, key).write_text(json.dumps({**record, "version": 0}))
assert not layouts.library(base, [seen])
# The library's own listing carries what's saved and reads nothing.
(base / "cards.json").write_text(
    json.dumps({"rank": cards.validate(card("rank", "rerank"))})
)
with patch.object(
    layouts, "tensor_sizes", side_effect=AssertionError("read in a listing")
):
    listing = worker.worker("cards", {}, base)
assert sizes(listing["layouts"]["rank"]) == {"main": 9, "score": 1}
layouts.path(base, cards.part_key(layouts.own(card("rank", "rerank")))).unlink()
assert worker.worker("cards", {}, base)["layouts"] == {}
answer = worker.worker("cards", {"action": "layouts"}, base)
assert sizes(answer["layouts"]["rank"]) == {"main": 9, "score": 1}
# A card that isn't pinned to a commit has no layout of its own yet.
assert not layouts.library(base, [card("rank", "rerank", revision="main")])


# Before a download, Hugging Face gives file sizes, and the index and config.json say
# what is inside them.
def hub(*names, **files):
    return {
        "sha": commit,
        "siblings": [{"rfilename": n, "size": s} for n, s in [*files.items(), *names]],
    }


remote = hub(
    ("model-00001-of-00002.safetensors", 70),
    ("model-00002-of-00002.safetensors", 30),
    ("consolidated.safetensors", 100),
    (cards.SHARD_INDEX, 1),
    ("config.json", 1),
)
index = {
    "weight_map": {
        "model.layers.0.w": "model-00001-of-00002.safetensors",
        "mtp.w": "model-00002-of-00002.safetensors",
    }
}
with (
    patch.object(cards, "metadata", lambda *_: remote),
    patch.object(cards, "hub_file", lambda *_, **__: json.dumps(index).encode()),
    patch.object(provisioning, "model_config", lambda *_: seeing),
):
    found = worker.worker("cards", {"action": "layout", "card": card("far")}, base)
# The second copy of the weights doesn't count.
assert not found["measured"]
assert sizes(found) == {"main": 100, "draft": None, "vision": None}, found
# It's saved, so the next look needs no network. Once downloaded it's read properly.
with patch.object(cards, "metadata", side_effect=AssertionError("asked again")):
    again = worker.worker("cards", {"action": "layout", "card": card("far")}, base)
assert sizes(again) == sizes(found)
assert sizes(
    read(
        card("far"),
        {
            "config.json": seeing,
            "model.safetensors": safetensors({"model.w": 90, "visual.w": 9}),
        },
    )
) == {"main": 90, "vision": 9}

# A GGUF is one file. The projector and draft beside it are listed as not loaded, also
# for one downloaded before this was recorded.
projector, draft = "mmproj-gguf-f16.gguf", "dflash-gguf-Q8_0.gguf"
remote = hub(
    ("gguf.Q8_0.gguf", 29), ("gguf.Q4_K_M.gguf", 16), (projector, 9), (draft, 2)
)
quantized = card(
    "gguf",
    quantization="gguf",
    gguf="gguf.Q8_0.gguf",
    tokenizer={"repo": "org/base", "revision": commit},
)
download(quantized, {"gguf.Q8_0.gguf": bytes(29)})
assert "unloaded" not in layouts.library(base, [cards.validate(quantized)])["gguf"]
with patch.object(cards, "metadata", lambda *_, **__: remote):
    found = worker.worker("cards", {"action": "layout", "card": quantized}, base)
    info = cards.huggingface({"repo": "org/gguf", "revision": commit})
assert sizes(found) == {"main": 29}
assert found["unloaded"] == [
    {"file": projector, "role": "vision", "bytes": 9},
    {"file": draft, "role": "draft", "bytes": 2},
]
assert layouts.library(base, [cards.validate(quantized)])["gguf"] == found
# Add a model lists them too, with the size of every GGUF.
assert info["gguf_projectors"] == [{"file": projector, "bytes": 9}]
assert info["gguf_bytes"] == {"gguf.Q8_0.gguf": 29, "gguf.Q4_K_M.gguf": 16}
print("Checkpoint layouts passed")
