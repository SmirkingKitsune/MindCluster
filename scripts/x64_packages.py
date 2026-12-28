"""Download the x86-64 libraries MindCluster is built against, from Ubuntu's archive.

    python3 scripts/x64_packages.py build/deps-x64

For building on a machine with another processor (see "Build for x86-64" in
docs/operations.md). Nothing is installed: the packages are unpacked into the folder.
The package index must be signed by Ubuntu's archive key, and each package must have
the checksum the index gives it."""

import hashlib
import lzma
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ARCHIVE = "http://archive.ubuntu.com/ubuntu/"
KEYRING = "/usr/share/keyrings/ubuntu-archive-keyring.gpg"
# The release whose libraries the ARM64 build uses too.
RELEASE = "noble"
PACKAGES = {
    "main": (
        "libboost1.83-dev",
        "libcurl4-openssl-dev",
        "libcurl4t64",
        "libsqlite3-0",
        "libsqlite3-dev",
        "libssl-dev",
        "libssl3t64",
    ),
    "universe": ("nlohmann-json3-dev",),
}


def get(path):
    with urllib.request.urlopen(ARCHIVE + path, timeout=60) as reply:
        return reply.read()


def verified(data, digest, name):
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"{name} doesn't have the checksum Ubuntu gives it")
    return data


def release_sums(pocket):
    """The SHA-256 of each index in a signed release file."""
    with tempfile.TemporaryDirectory() as folder:
        signed, plain = Path(folder, "InRelease"), Path(folder, "Release")
        signed.write_bytes(get(f"dists/{pocket}/InRelease"))
        checked = subprocess.run(
            ["gpgv", "--keyring", KEYRING, "--output", str(plain), str(signed)],
            capture_output=True,
            text=True,
            check=False,
        )
        if checked.returncode:
            raise SystemExit(f"{pocket} isn't signed by Ubuntu:\n{checked.stderr}")
        text = plain.read_text()
    lines = text[text.index("\nSHA256:") :].splitlines()
    return {f[2]: f[0] for f in map(str.split, lines) if len(f) == 3}


def newer(a, b):
    compared = subprocess.run(["dpkg", "--compare-versions", a, "gt", b], check=False)
    return compared.returncode == 0


def newest():
    """The newest version of each package, from the release and its updates."""
    found = {}
    for pocket in (RELEASE, RELEASE + "-updates", RELEASE + "-security"):
        sums = release_sums(pocket)
        for part, names in PACKAGES.items():
            index = f"{part}/binary-amd64/Packages.xz"
            data = verified(get(f"dists/{pocket}/{index}"), sums[index], index)
            for block in lzma.decompress(data).decode().split("\n\n"):
                fields = dict(
                    re.findall(r"^([A-Za-z0-9]+): (.*)$", block, re.MULTILINE)
                )
                name = fields.get("Package")
                if name in names and (
                    name not in found
                    or newer(fields["Version"], found[name]["Version"])
                ):
                    found[name] = fields
    return found


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    folder = Path(sys.argv[1])
    found = newest()
    missing = {n for names in PACKAGES.values() for n in names} - found.keys()
    if missing:
        raise SystemExit("Not in Ubuntu's archive: " + ", ".join(sorted(missing)))
    # Files of an older version must not stay beside the new ones.
    shutil.rmtree(folder / "usr", ignore_errors=True)
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as downloads:
        for name, fields in sorted(found.items()):
            package = Path(downloads, name + ".deb")
            package.write_bytes(
                verified(get(fields["Filename"]), fields["SHA256"], name)
            )
            subprocess.run(["dpkg-deb", "-x", package, folder], check=True)
            print(name, fields["Version"])


if __name__ == "__main__":
    main()
