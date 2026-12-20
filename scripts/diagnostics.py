"""Bounded operator diagnostics for a managed model worker."""

import json
import math
import re
import subprocess
import urllib.error
import urllib.request

OUTPUT_LIMIT = 24576
METRICS = {"sglang:spec_accept_rate": "rate", "sglang:spec_accept_length": "length"}


def tail(path):
    try:
        with path.open("rb") as stream:
            end = stream.seek(0, 2)
            stream.seek(max(0, end - OUTPUT_LIMIT))
            data = stream.read(OUTPUT_LIMIT)
        if end > OUTPUT_LIMIT:
            data = data.partition(b"\n")[2]
        return data.decode(errors="replace")
    except FileNotFoundError:
        return ""


def log(folder, container=None):
    if container:
        run = subprocess.run(
            ["docker", "logs", "--tail", "150", container],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=5,
            check=False,
        )
        return (
            run.stdout[-OUTPUT_LIMIT:].decode(errors="replace")
            if run.returncode == 0
            else ""
        )
    return tail(folder / "server.log")


def read_metrics(body):
    values = {}
    for line in body.splitlines():
        match = re.fullmatch(
            r"(sglang:spec_accept_rate|sglang:spec_accept_length)(?:\{.*\})?\s+(\S+)(?:\s+\d+)?",
            line,
        )
        if not match:
            continue
        try:
            value = float(match[2])
        except ValueError:
            continue
        name = METRICS[match[1]]
        if math.isfinite(value) and value >= 0 and (name != "rate" or value <= 1):
            values.setdefault(name, []).append(value)
    # A worker can publish several rank/model series. Keep only an unambiguous sample.
    return {
        name: rows[0]
        for name, rows in values.items()
        if rows
        and all(value == rows[0] for value in rows)
        and (name != "rate" or rows[0] > 0 or max(values.get("length", [0])) > 0)
    }


def architecture(config):
    text = config.get("text_config") or config
    names = config.get("architectures") or []
    pipeline = config.get("_class_name")
    return {
        "architectures": names if isinstance(names, list) else [],
        "model_type": config.get("model_type")
        or (pipeline if isinstance(pipeline, str) else None),
        "context": text.get("max_position_embeddings"),
    }


def weights(folder, inspect=False):
    path = folder / "manifest.json"
    if not path.is_file():
        return {}
    manifest = json.loads(path.read_text())
    parts = {key: value["revision"] for key, value in manifest.get("parts", {}).items()}
    size = sum(
        file["size"]
        for part in [manifest, *manifest.get("parts", {}).values()]
        for file in part["files"].values()
    )
    result = {"revision": manifest["revision"], "bytes": size, "parts": parts}
    if inspect:
        for filename in ("config.json", "model_index.json"):
            if filename not in manifest["files"]:
                continue
            try:
                with (folder / "weights" / filename).open("rb") as stream:
                    config = json.loads(stream.read(1024**2))
                if isinstance(config, dict):
                    result["architecture"] = architecture(config)
                    break
            except (OSError, ValueError):
                continue
    return result


class LocalOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def speculation(port):
    try:
        # The daemon supplies the port for a ready managed worker.
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), LocalOnly()
        )
        with opener.open(f"http://127.0.0.1:{int(port)}/metrics", timeout=2) as reply:
            return read_metrics(reply.read(512 * 1024).decode(errors="replace"))
    except OSError:
        return {}
