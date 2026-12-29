"""This machine's SGLang: which releases are installed, the newest one published, and
installing a newer one ahead of the deployments that use it.

An update installs a release beside the ones already here. Running models keep the
environment they were deployed with until they are deployed again.
"""

import json
import os
import platform
import re
import shutil
import urllib.error
import urllib.request

import cards
import native

# What uv installs into an environment, with room to spare. 1.0.0's takes 9 GB. The
# cache holds the same files, not second copies.
ROOM = 15 * 10**9
RELEASE = re.compile(r"\d+\.\d+\.\d+(?:\.post\d+)?")
# The engines numbered like SGLang itself. SGLang-Omni has releases of its own.
ENGINES = ("sglang", "diffusion")


def order(version):
    """Sorts releases, with a post release after the one it corrects."""
    return [int(part) for part in re.findall(r"\d+", version)]


def installed(base, cuda):
    """The environments ready on this machine for its CUDA toolkit, newest first."""
    family = base / "runtimes" / f"{platform.machine()}-cuda{cuda}-py312"
    found = set()
    for engine in ENGINES:
        inside = "" if engine == "sglang" else engine + "/"
        for marker in family.glob(f"*/{inside}*-*/ready.json"):
            version = marker.relative_to(family).parts[0]
            try:
                info = json.loads(marker.read_text())
            except (OSError, ValueError):
                continue
            # One an earlier MindCluster installed with the wrong PyTorch isn't used.
            build = native.torch_build(version, engine)
            if RELEASE.fullmatch(version) and (
                not build or info.get("torch_index") == build["index"]
            ):
                found.add((engine, version))
    return [
        {"engine": engine, "version": version}
        for engine, version in sorted(
            found, key=lambda e: (order(e[1]), e[0]), reverse=True
        )
    ]


def usable(base, family, engines):
    """The newest release installed here that runs this kind of model, or None when a
    deployment would have to install one first. `engines` is what installed() found."""
    if family in cards.OMNI:
        pattern = f"{platform.machine()}-*/{native.OMNI_VERSION}/omni/*/ready.json"
        ready = any((base / "runtimes").glob(pattern))
        return native.OMNI_VERSION if ready else None
    needed = "diffusion" if family == "diffusion-media" else "sglang"
    known = [
        e["version"]
        for e in engines
        if e["engine"] == needed and e["version"] in native.RELEASES
    ]
    return max(known, key=order, default=None)


def report(base, cuda):
    """What the daemon tells the cluster about this machine's SGLang."""
    ready = installed(base, cuda) if cuda else []
    known = [e["version"] for e in ready if e["version"] in native.RELEASES]
    return {
        "installed": ready,
        # New deployments here use this one, unless they name another.
        "version": max([native.VERSION, *known], key=order),
        # The releases this version of MindCluster can install as an update.
        "releases": sorted(native.RELEASES, key=order),
    }


def fits(filename):
    """Whether a wheel installs on this machine's processor and managed Python 3.12."""
    parts = filename.removesuffix(".whl").split("-")
    if not filename.endswith(".whl") or len(parts) < 5:
        return False
    python, abi, system = parts[-3:]
    pythons = python.split(".")
    stable = abi == "abi3" and any(
        re.fullmatch(r"cp3(\d+)", p) and int(p[3:]) <= 12 for p in pythons
    )
    return (stable or "cp312" in pythons or "py3" in pythons) and (
        system == "any" or system.endswith("_" + platform.machine())
    )


def newest():
    """The newest stable SGLang on the package index with a wheel for this machine."""
    index = os.environ.get("MC_ENGINE_INDEX", "https://pypi.org/simple").rstrip("/")
    request = urllib.request.Request(
        index + "/sglang/", headers={"Accept": "application/vnd.pypi.simple.v1+json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as reply:
            files = json.loads(reply.read(32 << 20))["files"]
        releases = {}
        for file in files:
            name = file["filename"]
            version = name.split("-")[1] if name.count("-") >= 4 else ""
            if RELEASE.fullmatch(version) and not file.get("yanked") and fits(name):
                releases[version] = str(file.get("upload-time") or "")[:10]
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise RuntimeError("Couldn’t read SGLang’s releases from PyPI") from exc
    if not releases:
        raise RuntimeError("PyPI lists no SGLang release for this machine")
    latest = max(releases, key=order)
    return {"latest": latest, "published": releases[latest]}


def update(base, version, host):
    """Install a release for every engine this machine has, and report what it has now."""
    if version not in native.RELEASES:
        raise ValueError(f"This version of MindCluster can’t install SGLang {version}")
    if not host["gpus"]:
        raise ValueError(
            "NVIDIA GPU unavailable. Check nvidia-smi and the NVIDIA driver."
        )
    cuda = host.get("native", {}).get("cuda")
    if not cuda:
        raise ValueError(
            host.get("native", {}).get("error") or "CUDA Toolkit unavailable"
        )
    here = installed(base, cuda)
    engines = {e["engine"] for e in here} or {"sglang"}
    missing = [
        engine
        for engine in ENGINES
        if engine in engines and {"engine": engine, "version": version} not in here
    ]
    if shutil.disk_usage(base).free < ROOM * len(missing):
        raise ValueError(
            f"SGLang {version} needs about {ROOM * len(missing) // 10**9} GB of free disk space"
        )
    for engine in missing:
        native.prepare(
            base,
            {
                "engine": engine,
                "sglang_version": version,
                "gpus": [gpu["index"] for gpu in host["gpus"]],
            },
        )
    return report(base, cuda)
