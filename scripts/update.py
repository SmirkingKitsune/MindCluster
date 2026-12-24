"""Updates this installation to the newest MindCluster release built for it.

usage: update.py [--check] [--yes] [--json]
       update.py download --tag TAG [--json]
       update.py apply --tag TAG --archive FILE [--json]
       update.py verify SHA256SUMS [SIGNATURE]

With no command, it asks GitHub for MindCluster's releases and finds the newest
signed one with a build for this kind of installation on this processor. If
that is newer than the installed version and you agree, it downloads the build
and installs it. An installation that root owns is installed through sudo.
--check only reports, and --yes doesn't ask. Nothing here contacts GitHub
unless it is run.

A release is signed: its SHA256SUMS.sig is an Ed25519 signature of its
SHA256SUMS by one of the keys in TRUSTED, and SHA256SUMS lists each build's
SHA-256. A build is installed only if both check out. The keys come with this
installation, never from a release.

download and apply are those two halves. The desktop app runs them apart, so
that only apply runs as root. download leaves SHA256SUMS and its signature
beside the build. apply makes no network requests, and checks the signature
and the build again itself, so it trusts nothing the download step says.
verify checks a SHA256SUMS signature, and any files it lists that sit beside
it, as before uploading a release.

A desktop installation is the folder unpacked from MindCluster-linux-ARCH.tar.gz.
The new version is unpacked beside it and the two are swapped. install.sh then
runs in the new one, and if it fails the old one goes back. The old one stays
as FOLDER.previous until the next update, because the running app and daemon
still use it. A headless installation, from MindCluster-VERSION-linux-ARCH.tar.gz,
is a prefix whose bin/mindclusterd, bin/mindcluster and share/mindcluster are
replaced. Either way, nothing is replaced until the new daemon has run and
reported the release's version.
"""

import argparse
import base64
import contextlib
import ctypes
import ctypes.util
import datetime
import fcntl
import functools
import hashlib
import hmac
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath

REPO = "SmirkingKitsune/MindCluster"
GITHUB = "https://api.github.com"
# MindCluster's release signing keys: raw Ed25519 public keys in base64. A
# release must carry a signature of its SHA256SUMS by one of them. To change
# keys, ship a release signed with the old key that trusts the new one. See
# "Sign a release" in docs/operations.md.
TRUSTED = ("ZdLHBbBBwnOi+jgHZyX9lq+UntBSK/0il+fQg70JBNY=",)
SUMS, SIGNATURE = "SHA256SUMS", "SHA256SUMS.sig"
# The largest SHA256SUMS or signature read.
SMALL = 1 << 16
HERE = Path(__file__).resolve()
# Release builds name the processor as Node does. Other spellings are accepted.
ARCH = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "x64", "amd64": "x64"}
SPELLINGS = {"arm64": ("arm64", "aarch64"), "x64": ("x64", "x86_64", "amd64")}
VERSION = re.compile(r"v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?")
# The files each kind of build must have, beside the daemon.
LAYOUT = {
    "desktop": (
        "MindCluster",
        "chrome-sandbox",
        "install.sh",
        "resources/app/package.json",
        "resources/bin/mindclusterd",
        "resources/share/mindcluster/scripts/worker.py",
    ),
    "headless": ("bin/mindclusterd", "share/mindcluster/scripts/worker.py"),
}
DAEMON = {"desktop": "resources/bin/mindclusterd", "headless": "bin/mindclusterd"}
# The interpreter sudo runs apply with, which only root can change.
PYTHON = "/usr/bin/python3" if Path("/usr/bin/python3").exists() else sys.executable
# The most release notes the app is sent.
NOTES = 20000
json_mode = False


class Failure(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Failure(message)


@functools.cache
def libcrypto():
    """OpenSSL's libcrypto, which checks signatures: Python's hashlib and ssl
    already depend on it."""
    for name in (
        ctypes.util.find_library("crypto"),
        "libcrypto.so.3",
        "libcrypto.so.1.1",
    ):
        try:
            lib = ctypes.CDLL(name) if name else None
        except OSError:
            continue
        if lib is None or not hasattr(lib, "EVP_DigestVerify"):
            continue
        pointer, size, data = ctypes.c_void_p, ctypes.c_size_t, ctypes.c_char_p
        lib.EVP_PKEY_new_raw_public_key.restype = pointer
        lib.EVP_PKEY_new_raw_public_key.argtypes = [ctypes.c_int, pointer, data, size]
        lib.EVP_PKEY_free.argtypes = [pointer]
        lib.EVP_MD_CTX_new.restype = pointer
        lib.EVP_MD_CTX_free.argtypes = [pointer]
        lib.EVP_DigestVerifyInit.argtypes = [pointer] * 5
        lib.EVP_DigestVerify.argtypes = [pointer, data, size, data, size]
        lib.ERR_clear_error.argtypes = []
        return lib
    raise Failure(
        "Checking a release's signature needs OpenSSL's libcrypto, 1.1.1 or newer"
    )


def signed(message, signature, keys=None):
    """Whether `signature` is an Ed25519 signature of `message` by one of `keys`,
    by default TRUSTED."""
    ed25519 = 1087  # NID_ED25519, the same in OpenSSL 1.1.1 and 3
    lib = libcrypto()
    if len(signature) != 64:
        return False
    for key in TRUSTED if keys is None else keys:
        raw = base64.b64decode(key)
        pkey = lib.EVP_PKEY_new_raw_public_key(ed25519, None, raw, len(raw))
        context = lib.EVP_MD_CTX_new() if pkey else None
        try:
            if (
                context
                and lib.EVP_DigestVerifyInit(context, None, None, None, pkey) == 1
                and lib.EVP_DigestVerify(context, signature, 64, message, len(message))
                == 1
            ):
                return True
        finally:
            lib.EVP_MD_CTX_free(context)
            lib.EVP_PKEY_free(pkey)
            # A failed check leaves errors that Python's ssl module would see later.
            lib.ERR_clear_error()
    return False


def check_signed(sums, signature):
    check(
        TRUSTED,
        "This copy of MindCluster trusts no release signing key, so it can't update",
    )
    check(
        signed(sums, signature),
        f"The release's {SUMS} isn't signed by a MindCluster release key",
    )


def say(message):
    """Tells the person what is happening or, with --json, the app."""
    if json_mode:
        print(json.dumps({"step": message}), flush=True)
    else:
        print(message, flush=True)


def size_text(n):
    if not n:
        return "an unknown size"
    return f"{n / 1e6:.1f} MB" if n < 10e6 else f"{n / 1e6:.0f} MB"


def installation(script=HERE):
    """What kind of installation holds this script, and where it is."""
    share = script.parent.parent
    if share.name == "mindcluster-resources":
        build = share.parent
        return {"kind": "build", "root": build, "daemon": build / "mindclusterd"}
    check(
        share.name == "mindcluster" and share.parent.name == "share",
        f"{script} isn't part of a MindCluster installation",
    )
    prefix = share.parent.parent
    folder = prefix.parent
    if (
        prefix.name == "resources"
        and (folder / "MindCluster").is_file()
        and (folder / "install.sh").is_file()
    ):
        return {
            "kind": "desktop",
            "root": folder,
            "daemon": prefix / "bin/mindclusterd",
        }
    return {"kind": "headless", "root": prefix, "daemon": prefix / "bin/mindclusterd"}


def machine():
    check(
        sys.platform.startswith("linux"),
        "MindCluster releases are built for Linux only",
    )
    arch = ARCH.get(platform.machine().lower())
    check(arch, f"No MindCluster release is built for {platform.machine()} processors")
    return arch


def version_of(tag):
    """A release tag's version, such as 0.5.0 for v0.5.0, or None."""
    if not isinstance(tag, str) or not VERSION.fullmatch(tag):
        return None
    return tag.removeprefix("v")


def order(version):
    """A key that sorts versions as semantic versioning does."""
    major, minor, patch, pre = VERSION.fullmatch(version).groups()
    core = (int(major), int(minor), int(patch))
    if not pre:
        return (*core, 1, ())
    parts = tuple((0, int(p), "") if p.isdigit() else (1, 0, p) for p in pre.split("."))
    return (*core, 0, parts)


def reported_version(daemon):
    """The version a daemon binary reports with --version."""
    try:
        out = subprocess.run(
            [str(daemon), "--version"],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except OSError as e:
        raise Failure(f"{daemon} can't run on this machine: {e.strerror}") from e
    except subprocess.TimeoutExpired as e:
        raise Failure(f"{daemon} didn't report its version") from e
    words = out.stdout.split()
    check(
        out.returncode == 0
        and len(words) == 2
        and words[0] == "mindclusterd"
        and VERSION.fullmatch(words[1]),
        f"{daemon} didn't report its version",
    )
    return words[1]


def api():
    # Tests point MC_UPDATE_API at a stand-in for GitHub. Root always uses GitHub.
    override = os.environ.get("MC_UPDATE_API") if os.geteuid() else None
    return (override or GITHUB).rstrip("/")


def fetch(url, accept, timeout=30):
    check(
        url.startswith("https://") or api() != GITHUB,
        f"GitHub gave an address that isn't HTTPS: {url}",
    )
    request = urllib.request.Request(
        url, headers={"Accept": accept, "User-Agent": "MindCluster-update"}
    )
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as e:
        if e.code in (403, 429) and e.headers.get("X-RateLimit-Remaining") == "0":
            reset = int(e.headers.get("X-RateLimit-Reset") or 0)
            when = (
                time.strftime("after %H:%M", time.localtime(reset))
                if reset
                else "in an hour"
            )
            raise Failure(
                "GitHub answers 60 update checks an hour from each address, "
                f"and this one has used them. Try again {when}."
            ) from e
        raise Failure(f"GitHub refused {url} with HTTP {e.code}") from e
    except urllib.error.URLError as e:
        raise Failure(f"Couldn't reach GitHub: {e.reason}") from e
    except OSError as e:
        raise Failure(f"Couldn't reach GitHub: {e}") from e


def get_json(url):
    with fetch(url, "application/vnd.github+json") as reply:
        try:
            return json.load(reply)
        except (ValueError, OSError) as e:
            raise Failure(f"GitHub's reply from {url} wasn't readable") from e


def asset_names(kind, version, arch):
    """The names a release gives this kind of installation's build."""
    if kind == "headless":
        return [f"MindCluster-{version}-linux-{a}.tar.gz" for a in SPELLINGS[arch]]
    return [f"MindCluster-linux-{a}.tar.gz" for a in SPELLINGS[arch]]


def pick(release, kind, arch):
    """This installation's build in a GitHub release, or None."""
    if not isinstance(release, dict) or release.get("draft"):
        return None
    tag = release.get("tag_name")
    version = version_of(tag)
    if not version:
        return None
    assets = {
        a.get("name"): a
        for a in release.get("assets") or []
        if isinstance(a, dict) and a.get("state", "uploaded") == "uploaded"
    }
    asset = next(
        (assets[n] for n in asset_names(kind, version, arch) if n in assets), None
    )
    sums, signature = assets.get(SUMS), assets.get(SIGNATURE)
    if not asset or not sums:
        return None
    return {
        "version": version,
        "tag": tag,
        "name": str(release.get("name") or f"MindCluster {version}"),
        "published": release.get("published_at"),
        "prerelease": bool(release.get("prerelease")),
        "notes": str(release.get("body") or "")[:NOTES],
        "page": release.get("html_url"),
        "asset": asset["name"],
        "size": asset.get("size"),
        "url": asset.get("browser_download_url"),
        "digest": asset.get("digest"),
        "sums": sums.get("browser_download_url"),
        "signature": signature and signature.get("browser_download_url"),
    }


def newest(kind, arch):
    """The newest signed release with this installation's build, prereleases
    included, and the version of any newer one that isn't signed."""
    releases = get_json(f"{api()}/repos/{REPO}/releases?per_page=50")
    check(isinstance(releases, list), "GitHub's list of releases wasn't readable")
    best = unsigned = None
    for release in releases:
        found = pick(release, kind, arch)
        if not found:
            continue
        if not found["signature"]:
            if not unsigned or order(found["version"]) > order(unsigned):
                unsigned = found["version"]
        elif not best or order(found["version"]) > order(best["version"]):
            best = found
    if unsigned and best and order(unsigned) <= order(best["version"]):
        unsigned = None
    return best, unsigned


def needs_root(install):
    """Whether installing needs root: root owns the installation, or this account
    can't write where an update changes it."""
    if os.geteuid() == 0 or install["kind"] == "build":
        return False
    root = install["root"]
    places = (
        [root.parent]
        if install["kind"] == "desktop"
        else [root / "bin", root / "share"]
    )
    return root.stat().st_uid == 0 or not all(os.access(p, os.W_OK) for p in places)


def report(install, arch):
    current = reported_version(install["daemon"])
    latest, unsigned = newest(install["kind"], arch)
    return {
        "installed": current,
        "kind": install["kind"],
        "root": str(install["root"]),
        "platform": f"linux-{arch}",
        "latest": latest,
        "newer": bool(latest) and order(latest["version"]) > order(current),
        # A newer release that can't be installed, because it isn't signed.
        "unsigned": unsigned if unsigned and order(unsigned) > order(current) else None,
        "needs_root": needs_root(install),
    }


def parse_sums(text):
    """A SHA256SUMS file's checksums, by file name."""
    sums = {}
    for line in text.splitlines():
        m = re.fullmatch(r"([0-9a-fA-F]{64}) [ *](.+)", line.strip())
        if m:
            sums[m[2]] = m[1].lower()
    return sums


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def downloads(tag):
    """Where a build is downloaded. An account keeps one release's build, in its
    cache. Root gets a new folder each time."""
    if os.geteuid() == 0:
        return Path(tempfile.mkdtemp(prefix="mindcluster-update-", dir="/var/tmp"))
    cache = os.environ.get("XDG_CACHE_HOME", "")
    base = Path(cache if os.path.isabs(cache) else Path.home() / ".cache")
    updates = base / "mindcluster/updates"
    updates.mkdir(parents=True, exist_ok=True, mode=0o700)
    for old in updates.iterdir():
        if old.name != tag:
            shutil.rmtree(old, ignore_errors=True)
    folder = updates / tag
    folder.mkdir(exist_ok=True, mode=0o700)
    return folder


class Progress:
    """Reports a download's progress, at most five times a second."""

    def __init__(self, total):
        self.total = total
        self.shown = 0.0
        self.tty = not json_mode and sys.stderr.isatty()

    def __call__(self, done, final=False):
        now = time.monotonic()
        if not final and now - self.shown < 0.2:
            return
        self.shown = now
        if json_mode:
            print(json.dumps({"downloaded": done, "total": self.total}), flush=True)
        elif self.tty:
            of = f" of {size_text(self.total)}" if self.total else ""
            end = "\n" if final else ""
            print(
                f"\rDownloading {done / 1e6:.0f} MB{of}  ",
                end=end,
                file=sys.stderr,
                flush=True,
            )


def fetch_small(url):
    with fetch(url, "application/octet-stream") as reply:
        data = reply.read(SMALL + 1)
    check(len(data) <= SMALL, f"{url} is too large to be a {SUMS} or its signature")
    return data


def read_small(path):
    """Reads a SHA256SUMS or signature, refusing a link or anything but a file."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        raise Failure(f"Can't read {path}: {e.strerror}") from e
    with os.fdopen(fd, "rb") as f:
        check(stat.S_ISREG(os.fstat(f.fileno()).st_mode), f"{path} isn't a file")
        data = f.read(SMALL + 1)
    check(len(data) <= SMALL, f"{path} is too large to be a {SUMS} or its signature")
    return data


def listed(sums, name):
    """The SHA-256 a signed SHA256SUMS gives `name`."""
    expected = parse_sums(sums.decode("utf-8", "replace")).get(name)
    check(expected, f"The release's {SUMS} doesn't list {name}")
    return expected


def download(install, arch, tag):
    """Downloads a release's build for this installation, with its SHA256SUMS
    and signature beside it, and checks all three. Returns the build and its
    SHA-256."""
    check(version_of(tag), f"{tag} isn't a release tag")
    release = get_json(f"{api()}/repos/{REPO}/releases/tags/{urllib.parse.quote(tag)}")
    found = pick(release, install["kind"], arch)
    check(found, f"{tag} has no build for this installation on linux-{arch}")
    check(found["signature"], f"{tag} isn't signed, so it can't be installed")
    sums, signature = fetch_small(found["sums"]), fetch_small(found["signature"])
    check_signed(sums, signature)
    expected = listed(sums, found["asset"])
    digest = str(found.get("digest") or "")
    check(
        not digest.startswith("sha256:") or digest[7:].lower() == expected,
        f"GitHub's checksum for {found['asset']} differs from the release's {SUMS}",
    )
    folder = downloads(tag)
    (folder / SUMS).write_bytes(sums)
    (folder / SIGNATURE).write_bytes(signature)
    target = folder / found["asset"]
    if target.is_file() and sha256_file(target) == expected:
        say(f"{found['asset']} is already downloaded")
        return target, expected
    say(f"Downloading {found['asset']}, {size_text(found['size'])}")
    part = target.with_name(target.name + ".part")
    limit = found["size"] or 0
    digest = hashlib.sha256()
    done = 0
    try:
        with fetch(found["url"], "application/octet-stream", timeout=60) as reply:
            show = Progress(int(reply.headers.get("Content-Length") or limit))
            with open(part, "wb") as out:
                while chunk := reply.read(1 << 20):
                    done += len(chunk)
                    check(
                        not limit or done <= limit,
                        "The download is larger than GitHub said",
                    )
                    digest.update(chunk)
                    out.write(chunk)
                    show(done)
            show(done, final=True)
        check(
            digest.hexdigest() == expected,
            f"{found['asset']} doesn't match the release's {SUMS}, so it was discarded",
        )
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    os.replace(part, target)
    return target, expected


@contextlib.contextmanager
def locked(folder):
    """Updates of one installation take turns."""
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure("Another update of this installation is running") from None
        yield
    finally:
        os.close(fd)


def copy_checked(source, target, expected):
    """Copies the archive somewhere only this account can change, and checks the
    copy, so the file can't be swapped after it was checked."""
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        raise Failure(f"Can't read {source}: {e.strerror}") from e
    digest = hashlib.sha256()
    with os.fdopen(fd, "rb") as src, open(target, "xb") as out:
        check(stat.S_ISREG(os.fstat(src.fileno()).st_mode), f"{source} isn't a file")
        while chunk := src.read(1 << 20):
            digest.update(chunk)
            out.write(chunk)
    check(
        hmac.compare_digest(digest.hexdigest(), expected.lower()),
        f"{source} doesn't match the release's signed {SUMS}",
    )


def inspect(archive):
    """The archive's one top folder and its unpacked size. Release archives hold
    only files and folders, so anything else, such as a link or a path that
    leaves the folder, is refused."""
    tops, size = set(), 0
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar:
                path = PurePosixPath(member.name)
                check(
                    path.parts and not path.is_absolute() and ".." not in path.parts,
                    f"The archive holds an unsafe path: {member.name}",
                )
                check(
                    member.isreg() or member.isdir(),
                    f"The archive holds {member.name}, which is neither a file nor a folder",
                )
                tops.add(path.parts[0])
                size += member.size
    except (tarfile.TarError, EOFError, OSError) as e:
        raise Failure(f"The archive can't be read: {e}") from e
    check(len(tops) == 1, "The archive should hold one folder")
    return tops.pop(), size


def unpack(archive, folder):
    folder.mkdir()
    with tarfile.open(archive, "r:gz") as tar:
        if hasattr(tarfile, "data_filter"):
            tar.extractall(folder, filter="data")
        else:
            # inspect() has already refused links and paths outside the folder.
            tar.extractall(folder)


def running_from(folder):
    """The processes whose program is in `folder`."""
    inside = str(folder) + "/"
    found = []
    for entry in os.scandir("/proc"):
        if entry.name.isdigit():
            with contextlib.suppress(OSError):
                if os.readlink(f"/proc/{entry.name}/exe").startswith(inside):
                    found.append(int(entry.name))
    return sorted(found)


def swap_desktop(root, new, work):
    """Swaps the new folder in, keeps the old one beside it, and runs install.sh,
    putting the old one back if that fails. Returns where the old one is."""
    previous = root.with_name(root.name + ".previous")
    # The version before last leaves with the work folder once this succeeds.
    older = work / "older"
    if os.path.lexists(previous):
        busy = running_from(previous)
        check(
            not busy,
            f"The version before this one is still running from {previous}, as process "
            f"{busy[0] if busy else ''}. Restart MindCluster and its daemon, then update again.",
        )
        os.rename(previous, older)

    def restore():
        os.rename(previous, root)
        if os.path.lexists(older):
            os.rename(older, previous)

    os.rename(root, previous)
    try:
        os.rename(new, root)
    except OSError:
        restore()
        raise
    # Root runs install.sh. An installation this account owns, as in tests, can
    # only be checked: install.sh changes nothing without root.
    command = [str(root / "install.sh")] + ([] if os.geteuid() == 0 else ["--check"])
    say("Running install.sh")
    done = subprocess.run(command, capture_output=True, text=True, check=False)
    for line in done.stdout.splitlines():
        say(line)
    if done.returncode:
        os.rename(root, work / "failed")
        restore()
        lines = done.stderr.strip().splitlines()
        why = lines[-1] if lines else f"It exited with status {done.returncode}."
        raise Failure(
            f"install.sh failed, so the previous version is back in place. {why}"
        )
    return previous


def swap_headless(root, new, work):
    """Replaces share/mindcluster and the programs in bin."""
    share, old = root / "share/mindcluster", work / "old-share"
    staged = []
    try:
        for program in ("mindclusterd", "mindcluster"):
            source = new / "bin" / program
            if source.is_file():
                temp = root / "bin" / f".{program}.update-{os.getpid()}"
                shutil.copy2(source, temp)
                staged.append((temp, root / "bin" / program))
        os.rename(share, old)
        try:
            os.rename(new / "share/mindcluster", share)
        except OSError:
            os.rename(old, share)
            raise
        for temp, target in staged:
            os.replace(temp, target)
    finally:
        for temp, _ in staged:
            temp.unlink(missing_ok=True)


def apply(install, arch, tag, archive):
    """Installs a downloaded build, which must sit beside the release's signed
    SHA256SUMS. A genuine build of another release fails the version check, and
    one older than the installed version is refused."""
    version = version_of(tag)
    check(version, f"{tag} isn't a release tag")
    kind, root = install["kind"], install["root"]
    check(
        kind != "build",
        "This is a development build. Update the checkout with git and build it again.",
    )
    current = reported_version(install["daemon"])
    check(
        order(version) >= order(current),
        f"MindCluster {version} is older than the installed {current}, so it wasn't installed",
    )
    archive = Path(archive)
    check(
        archive.name in asset_names(kind, version, arch),
        f"{archive.name} isn't the name of the {kind} build of MindCluster {version} "
        f"for linux-{arch}",
    )
    os.umask(0o022)
    # Work beside what changes, so that it moves by renaming.
    place = root.parent if kind == "desktop" else root / "share"
    with locked(place):
        work = Path(tempfile.mkdtemp(prefix=f".{root.name}.update-", dir=place))
        try:
            say("Checking the release's signature and the download")
            sums = read_small(archive.with_name(SUMS))
            check_signed(sums, read_small(archive.with_name(SIGNATURE)))
            copy = work / "archive.tar.gz"
            copy_checked(archive, copy, listed(sums, archive.name))
            top, size = inspect(copy)
            free = shutil.disk_usage(work).free
            check(
                free > size + (64 << 20),
                f"Unpacking needs {size_text(size)} free beside {root}, "
                f"and {size_text(free)} is free",
            )
            say(f"Unpacking MindCluster {version}")
            unpack(copy, work / "tree")
            copy.unlink()
            new = work / "tree" / top
            for name in LAYOUT[kind]:
                check(
                    (new / name).is_file(),
                    f"The archive has no {name}, so it isn't a {kind} build of MindCluster",
                )
            built = reported_version(new / DAEMON[kind])
            check(
                built == version,
                f"The archive's daemon is version {built}, not {version}",
            )
            if kind == "desktop":
                previous = swap_desktop(root, new, work)
            else:
                swap_headless(root, new, work)
        finally:
            shutil.rmtree(work, ignore_errors=True)
    say(f"MindCluster {version} is installed in {root}.")
    result = {"installed": version, "root": str(root)}
    if kind == "desktop":
        say(f"The version it replaced is in {previous} until the next update.")
        result["previous"] = str(previous)
    return result


def services():
    """This account's running MindCluster services."""
    try:
        out = subprocess.run(
            ["systemctl", "--user", "list-units", "mindclusterd*.service"]
            + ["--state=active", "--no-legend", "--plain"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        ).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    return [line.split()[0] for line in out.splitlines() if line.strip()]


def next_steps(install, version):
    if install["kind"] == "desktop":
        return [
            f"Open MindCluster and choose Settings → Updates → Restart to run {version}."
        ]
    units = [] if os.geteuid() == 0 else services()
    if units:
        return [
            f"Restart the daemon to run {version}: systemctl --user restart {' '.join(units)}"
        ]
    return [f"Restart the daemon to run {version}."]


def published(text):
    try:
        moment = datetime.datetime.fromisoformat(str(text))
    except ValueError:
        return ""
    return f", published {moment.day} {moment:%B %Y}"


def interactive(install, arch, args):
    found = report(install, arch)
    if json_mode and args.check:
        return found
    latest, kind = found["latest"], install["kind"]
    where = (
        "as a development build"
        if kind == "build"
        else "as a " + kind + " installation"
    )
    say(f"MindCluster {found['installed']} is installed in {install['root']} {where}.")
    if found["unsigned"]:
        say(
            f"MindCluster {found['unsigned']} is newer, but it isn't signed, "
            "so it can't be installed."
        )
    if not latest:
        say(f"No signed release has a build for this installation on linux-{arch} yet.")
        return found
    if not found["newer"]:
        say(
            f"No release is newer. The newest build for linux-{arch} is {latest['version']}."
        )
        return found
    say(
        f"MindCluster {latest['version']} is available: {latest['asset']}, "
        f"{size_text(latest['size'])}{published(latest['published'])}."
    )
    if args.check:
        return found
    check(
        kind != "build",
        "This is a development build. Update the checkout with git and build it again.",
    )
    if not args.yes:
        check(
            not json_mode and sys.stdin.isatty(), "Pass --yes to install without asking"
        )
        answer = (
            input(f"Install MindCluster {latest['version']}? [y/N] ").strip().lower()
        )
        if answer not in ("y", "yes"):
            say("Nothing was changed.")
            return found
    archive, _ = download(install, arch, latest["tag"])
    if found["needs_root"]:
        say("Installing needs root, so sudo may ask for your password.")
        command = [PYTHON, str(HERE), "apply", "--tag", latest["tag"]]
        command += ["--archive", str(archive)]
        if json_mode:
            command.append("--json")
        code = subprocess.call(["sudo", *command])
        if code:
            # apply has said why.
            raise SystemExit(code)
    else:
        apply(install, arch, latest["tag"], archive)
    shutil.rmtree(archive.parent, ignore_errors=True)
    for line in next_steps(install, latest["version"]):
        say(line)
    return {**found, "updated": latest["version"]}


def verify(paths):
    """Checks a SHA256SUMS signature against TRUSTED, and the files it lists
    that sit beside it."""
    check(
        1 <= len(paths) <= 2,
        f"verify takes a {SUMS} file and, if it isn't beside it, its signature",
    )
    sums_path = Path(paths[0])
    signature = (
        Path(paths[1])
        if len(paths) == 2
        else sums_path.with_name(sums_path.name + ".sig")
    )
    sums = read_small(sums_path)
    check_signed(sums, read_small(signature))
    say(f"{sums_path} is signed by a MindCluster release key.")
    matched = []
    for name, digest in parse_sums(sums.decode("utf-8", "replace")).items():
        file = sums_path.parent / name
        if "/" not in name and file.is_file():
            check(sha256_file(file) == digest, f"{name} doesn't match {sums_path.name}")
            say(f"{name} matches it.")
            matched.append(name)
    return {"signed": True, "matched": matched}


def main(argv=None):
    global json_mode
    parser = argparse.ArgumentParser(
        prog="mindcluster update",
        description="Install the newest MindCluster release built for this machine.",
    )
    parser.add_argument("command", nargs="?", choices=("download", "apply", "verify"))
    parser.add_argument(
        "paths", nargs="*", help="for verify: SHA256SUMS and its signature"
    )
    parser.add_argument(
        "--check", action="store_true", help="only report the newest build"
    )
    parser.add_argument("--yes", action="store_true", help="install without asking")
    parser.add_argument("--json", action="store_true", help="write JSON lines")
    parser.add_argument("--tag", help="the release to download or apply")
    parser.add_argument("--archive", help="the downloaded build to apply")
    args = parser.parse_args(argv)
    json_mode = args.json
    try:
        check(
            not args.paths or args.command == "verify", "Only verify takes file names"
        )
        if args.command == "verify":
            result = verify(args.paths)
            if json_mode:
                print(json.dumps({"result": result}), flush=True)
            return 0
        install = installation()
        arch = machine()
        if args.command == "download":
            check(args.tag, "download needs --tag")
            archive, digest = download(install, arch, args.tag)
            result = {"archive": str(archive), "sha256": digest}
        elif args.command == "apply":
            check(args.tag and args.archive, "apply needs --tag and --archive")
            result = apply(install, arch, args.tag, args.archive)
        else:
            result = interactive(install, arch, args)
    except Failure as e:
        if json_mode:
            print(json.dumps({"error": str(e)}), flush=True)
        else:
            print(f"mindcluster update: {e}", file=sys.stderr)
        return 1
    if json_mode:
        print(json.dumps({"result": result}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
