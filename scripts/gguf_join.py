"""Join a GGUF that llama.cpp's gguf-split divided into one file.

SGLang loads a GGUF model from a single file. Each file of a split holds a GGUF
header for its own tensors, and the first also holds the model's metadata. The
joined file keeps that metadata without the split.* keys, lists every tensor, and
follows the list with each file's tensor data in turn. Tensor data is copied as
it is, so any quantization type joins the same way.
"""

import hashlib
import struct

MAGIC = b"GGUF"
STRING, ARRAY = 8, 9
# Sizes of the scalar value types, by GGUF type number.
SCALARS = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
UNSIGNED = {0: "<B", 2: "<H", 4: "<I", 10: "<Q", 1: "<b", 3: "<h", 5: "<i", 11: "<q"}
SPLIT_KEYS = {"split.no", "split.count", "split.tensors.count"}
CHUNK = 16 * 1024**2


class Reader:
    def __init__(self, f):
        self.f = f
        self.raw = bytearray()

    def take(self, n):
        data = self.f.read(n)
        if len(data) != n:
            raise ValueError("The GGUF file ends early")
        self.raw += data
        return data

    def u32(self):
        return struct.unpack("<I", self.take(4))[0]

    def u64(self):
        return struct.unpack("<Q", self.take(8))[0]

    def string(self):
        return self.take(self.u64()).decode("utf-8")

    def value(self, kind):
        if kind in SCALARS:
            data = self.take(SCALARS[kind])
            return struct.unpack(UNSIGNED[kind], data)[0] if kind in UNSIGNED else None
        if kind == STRING:
            return self.string()
        if kind == ARRAY:
            inner, count = self.u32(), self.u64()
            if inner in SCALARS:
                self.take(SCALARS[inner] * count)
            else:
                for _ in range(count):
                    self.value(inner)
            return None
        raise ValueError(f"Unknown GGUF value type {kind}")

    def mark(self):
        data = bytes(self.raw)
        self.raw.clear()
        return data


def header(path):
    """The parts of one GGUF file the join needs."""
    with open(path, "rb") as f:
        r = Reader(f)
        if r.take(4) != MAGIC:
            raise ValueError(f"{path.name} is not a GGUF file")
        version = r.u32()
        if version < 2:
            raise ValueError(f"{path.name} is GGUF version {version}, too old to join")
        tensors, count = r.u64(), r.u64()
        r.mark()
        keys, values = [], {}
        for _ in range(count):
            key = r.string()
            values[key] = r.value(r.u32())
            keys.append((key, r.mark()))
        infos = []
        for _ in range(tensors):
            r.string()
            dims = r.u32()
            for _ in range(dims):
                r.u64()
            r.u32()
            described = r.mark()
            infos.append((described, r.u64()))
            r.mark()
        alignment = values.get("general.alignment", 32)
        if not isinstance(alignment, int) or alignment <= 0 or alignment % 8:
            raise ValueError(f"{path.name} has an invalid alignment")
        start = -(-f.tell() // alignment) * alignment
        f.seek(0, 2)
        size = f.tell()
    if start > size:
        raise ValueError(f"{path.name} ends before its tensor data")
    return {
        "version": version,
        "keys": keys,
        "values": values,
        "tensors": infos,
        "alignment": alignment,
        "start": start,
        "length": size - start,
    }


def join(paths, out, check=None):
    """Write the GGUF split across `paths`, in order, to `out`. Returns its sha256."""
    splits = [header(path) for path in paths]
    first = splits[0]
    alignment, version = first["alignment"], first["version"]
    expected = first["values"].get("split.count")
    if expected is not None and expected != len(paths):
        raise ValueError(f"The GGUF is split into {expected} files, not {len(paths)}")
    for number, split in enumerate(splits):
        if split["values"].get("split.no", number) != number:
            raise ValueError(f"{paths[number].name} is out of order")
        if split["alignment"] != alignment or split["version"] != version:
            raise ValueError("The files of this GGUF don't match")
    total = sum(len(split["tensors"]) for split in splits)
    listed = first["values"].get("split.tensors.count")
    if listed is not None and listed != total:
        raise ValueError(f"The split GGUF lists {listed} tensors but holds {total}")
    keys = [raw for key, raw in first["keys"] if key not in SPLIT_KEYS]
    # Each file's tensor data follows the last, starting on an aligned offset.
    bases, base = [], 0
    for split in splits:
        bases.append(base)
        base = -(-(base + split["length"]) // alignment) * alignment
    digest = hashlib.sha256()
    written = 0

    def emit(data):
        nonlocal written
        f.write(data)
        digest.update(data)
        written += len(data)

    with open(out, "wb") as f:
        emit(MAGIC + struct.pack("<IQQ", version, total, len(keys)))
        for raw in keys:
            emit(raw)
        for split, base in zip(splits, bases):
            for described, offset in split["tensors"]:
                emit(described + struct.pack("<Q", offset + base))
        emit(b"\0" * (-written % alignment))
        data = written
        for path, split, base in zip(paths, splits, bases):
            emit(b"\0" * (data + base - written))
            with open(path, "rb") as source:
                source.seek(split["start"])
                left = split["length"]
                while left:
                    if check:
                        check()
                    chunk = source.read(min(CHUNK, left))
                    if not chunk:
                        raise ValueError(f"{path.name} ends early")
                    emit(chunk)
                    left -= len(chunk)
        f.flush()
    return digest.hexdigest()
