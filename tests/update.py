"""Checks, downloads and installs signed updates against a stand-in for GitHub's
API, in fake desktop and headless installations, with no network or root."""

import base64
import hashlib
import http.server
import io
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import urllib.parse
from pathlib import Path
from typing import ClassVar

from common import cli, daemon, tmp

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import update

if os.geteuid() == 0:
    print("The update suite runs as an ordinary account, which can't install as root")
    sys.exit(77)
openssl = shutil.which("openssl")
if not openssl:
    print("The update suite signs its releases with the openssl program")
    sys.exit(77)

SCRIPT = Path(update.__file__).resolve()
ARCH = update.ARCH[platform.machine().lower()]
OTHER = "x64" if ARCH == "arm64" else "arm64"
base = Path(tmp.name) / "update"
cache = base / "cache"
base.mkdir()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def make_key(name):
    """An Ed25519 key, and its public half as TRUSTED lists it."""
    pem = base / f"{name}.pem"
    subprocess.run(
        [openssl, "genpkey", "-algorithm", "ed25519", "-out", pem],
        check=True,
        capture_output=True,
    )
    der = subprocess.run(
        [openssl, "pkey", "-in", pem, "-pubout", "-outform", "DER"],
        check=True,
        capture_output=True,
    ).stdout
    return pem, base64.b64encode(der[-32:]).decode()


def sign(data, key):
    """Signs as a release is signed, with openssl pkeyutl."""
    (base / "message").write_bytes(data)
    subprocess.run(
        [openssl, "pkeyutl", "-sign", "-rawin", "-inkey", key]
        + ["-in", base / "message", "-out", base / "message.sig"],
        check=True,
        capture_output=True,
    )
    return (base / "message.sig").read_bytes()


def trusting(*keys):
    """update.py with TRUSTED listing `keys`."""
    listed = "".join(f'"{key}", ' for key in keys)
    text, n = re.subn(
        r"^TRUSTED = \(.*?\)\n",
        f"TRUSTED = ({listed})\n",
        SCRIPT.read_text(),
        count=1,
        flags=re.MULTILINE | re.DOTALL,
    )
    assert n == 1
    return text


KEY, PUBLIC = make_key("release")
STRANGER, _ = make_key("stranger")
TRUSTING = trusting(PUBLIC)

# Signatures are checked with OpenSSL: RFC 8032's second test vector, then
# signatures openssl makes, which any change spoils.
vector = base64.b64encode(
    bytes.fromhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
).decode()
signature = bytes.fromhex(
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
    "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
)
assert update.signed(b"\x72", signature, (vector,))
assert not update.signed(b"\x73", signature, (vector,))
assert not update.signed(b"\x72", signature, ())
update.TRUSTED = (vector, PUBLIC)
message = b"0123  MindCluster-linux-arm64.tar.gz\n"
good = sign(message, KEY)
assert update.signed(message, good)
assert not update.signed(message + b" ", good)
assert not update.signed(message, bytes([good[0] ^ 1]) + good[1:])
assert not update.signed(message, good[:63])
assert not update.signed(message, sign(message, STRANGER))


# Versions sort as semantic versioning says.
versions = ["0.10.0", "0.5.0", "0.5.0-rc.10", "0.4.0", "0.5.0-alpha", "0.5.0-rc.2"]
assert sorted(versions, key=update.order) == [
    "0.4.0",
    "0.5.0-alpha",
    "0.5.0-rc.2",
    "0.5.0-rc.10",
    "0.5.0",
    "0.10.0",
]
assert update.version_of("v1.2.3") == "1.2.3" and update.version_of("nightly") is None
assert update.parse_sums(
    "{}  a.tar.gz\n{} *b.tar.gz\nnoise\n".format("A" * 64, "b" * 64)
) == {
    "a.tar.gz": "a" * 64,
    "b.tar.gz": "b" * 64,
}
assert update.asset_names("desktop", "1.0.0", "x64") == [
    "MindCluster-linux-x64.tar.gz",
    "MindCluster-linux-x86_64.tar.gz",
    "MindCluster-linux-amd64.tar.gz",
]
assert (
    update.asset_names("headless", "1.0.0", "arm64")[0]
    == "MindCluster-1.0.0-linux-arm64.tar.gz"
)

# Both programs report their version, which the updater reads.
version = subprocess.run(
    [daemon, "--version"], capture_output=True, text=True, check=True
)
built = version.stdout.split()[1]
assert version.stdout == f"mindclusterd {built}\n" and update.VERSION.fullmatch(built)
assert subprocess.run(
    [cli, "--version"], capture_output=True, text=True, check=False
).stdout == (f"mindcluster {built}\n")


def fake_daemon(version):
    return f'#!/bin/sh\n[ "$1" = --version ] && echo mindclusterd {version} && exit 0\nexit 1\n'


def write(folder, files):
    for name, text in files.items():
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(0o755 if text.startswith("#!") else 0o644)


def desktop_files(version, install_sh="#!/bin/sh\necho Checked the installation.\n"):
    return {
        "MindCluster": "#!/bin/sh\n",
        "chrome-sandbox": "",
        "install.sh": install_sh,
        "resources/app/package.json": json.dumps({"version": version}),
        "resources/bin/mindclusterd": fake_daemon(version),
        "resources/bin/mindcluster": "#!/bin/sh\n",
        "resources/share/mindcluster/scripts/worker.py": "",
        "resources/share/mindcluster/scripts/update.py": TRUSTING,
        f"resources/share/mindcluster/version-{version}": "",
    }


def headless_files(version):
    return {
        "bin/mindclusterd": fake_daemon(version),
        "bin/mindcluster": f"#!/bin/sh\necho cli {version}\n",
        "share/mindcluster/scripts/worker.py": "",
        "share/mindcluster/scripts/update.py": TRUSTING,
        f"share/mindcluster/version-{version}": "",
    }


def archive(top, files, extra=None):
    """A gzipped tarball holding `files` in the folder `top`."""
    staging = base / "staging"
    shutil.rmtree(staging, ignore_errors=True)
    write(staging / top, files)
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        tar.add(staging / top, arcname=top)
        if extra:
            extra(tar)
    shutil.rmtree(staging)
    return out.getvalue()


desktop_asset = f"MindCluster-linux-{ARCH}.tar.gz"
desktop_top = f"MindCluster-linux-{ARCH}"


def headless_asset(version):
    return f"MindCluster-{version}-linux-{ARCH}.tar.gz"


class GitHub(http.server.BaseHTTPRequestHandler):
    """Answers the two API routes the updater uses, and serves release files."""

    releases: ClassVar[list] = []
    files: ClassVar[dict] = {}
    limited = False

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        prefix = f"/repos/{update.REPO}/releases"
        body = None
        if self.limited and path.startswith(prefix):
            self.send_response(403)
            self.send_header("X-RateLimit-Remaining", "0")
            self.send_header("X-RateLimit-Reset", "0")
            self.end_headers()
            return
        if path == prefix:
            body = json.dumps(self.releases).encode()
        elif path.startswith(prefix + "/tags/"):
            tag = urllib.parse.unquote(path.rsplit("/", 1)[1])
            found = [r for r in self.releases if r["tag_name"] == tag]
            body = json.dumps(found[0]).encode() if found else None
        else:
            body = self.files.get(path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), GitHub)
threading.Thread(target=server.serve_forever, daemon=True).start()
origin = f"http://127.0.0.1:{server.server_address[1]}"


def release(tag, assets, draft=False, sums=None, digests=True, signer=KEY, edit=None):
    """Publishes a release whose SHA256SUMS `signer` signs, and which `edit`
    then changes."""
    entries = []
    for name, data in assets.items():
        path = f"/download/{tag}/{name}"
        GitHub.files[path] = data
        entry = {"name": name, "size": len(data), "state": "uploaded"}
        entry["browser_download_url"] = origin + path
        if digests:
            entry["digest"] = "sha256:" + sha(data)
        entries.append(entry)
    if sums is None:
        sums = "".join(f"{sha(data)}  {name}\n" for name, data in assets.items())
    sums = sums.encode()
    if signer:
        GitHub.files[f"/download/{tag}/SHA256SUMS.sig"] = sign(sums, signer)
        entries.append(
            {
                "name": "SHA256SUMS.sig",
                "state": "uploaded",
                "browser_download_url": f"{origin}/download/{tag}/SHA256SUMS.sig",
            }
        )
    GitHub.files[f"/download/{tag}/SHA256SUMS"] = edit(sums) if edit else sums
    entries.append(
        {
            "name": "SHA256SUMS",
            "state": "uploaded",
            "browser_download_url": f"{origin}/download/{tag}/SHA256SUMS",
        }
    )
    GitHub.releases.insert(
        0,
        {
            "tag_name": tag,
            "name": f"MindCluster {tag[1:]}",
            "draft": draft,
            "prerelease": True,
            "published_at": "2026-12-30T10:00:00Z",
            "body": f"Notes for {tag}",
            "html_url": f"{origin}/releases/{tag}",
            "assets": entries,
        },
    )


def run(script, *args):
    env = dict(os.environ, MC_UPDATE_API=origin, XDG_CACHE_HOME=str(cache))
    out = subprocess.run(
        [sys.executable, str(script), *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=False,
    )
    lines = [
        json.loads(line) for line in out.stdout.splitlines() if line.startswith("{")
    ]
    return out, lines


def ok(script, *args):
    out, lines = run(script, *args, "--json")
    assert out.returncode == 0, (out.stdout, out.stderr)
    return lines[-1]["result"], lines


def refused(script, *args):
    out, lines = run(script, *args, "--json")
    assert out.returncode == 1, (out.stdout, out.stderr)
    return lines[-1]["error"]


release("v0.9.0", {desktop_asset: archive(desktop_top, desktop_files("0.9.0"))})
release(
    "v1.2.0-rc.1", {desktop_asset: archive(desktop_top, desktop_files("1.2.0-rc.1"))}
)
newest = archive(desktop_top, desktop_files("1.2.0"))
release(
    "v1.2.0",
    {
        desktop_asset: newest,
        headless_asset("1.2.0"): archive(
            "MindCluster-1.2.0-Linux", headless_files("1.2.0")
        ),
    },
)
# Newer releases with no build for this machine, or still a draft, don't count.
release("v1.2.1", {f"MindCluster-linux-{OTHER}.tar.gz": b"other"})
release("v1.3.0", {desktop_asset: b"draft"}, draft=True)
# Nor does one that isn't signed, though a check says it's there.
unsigned = archive(desktop_top, desktop_files("1.2.2"))
release("v1.2.2", {desktop_asset: unsigned}, signer=None)

# A desktop installation finds the newest signed release with its build.
opt = base / "opt"
desktop = opt / desktop_top
write(desktop, desktop_files("1.0.0"))
script = desktop / "resources/share/mindcluster/scripts/update.py"
found, _ = ok(script, "--check")
assert found["kind"] == "desktop" and found["root"] == str(desktop), found
assert found["installed"] == "1.0.0" and found["platform"] == f"linux-{ARCH}"
assert found["newer"] and not found["needs_root"]
latest = found["latest"]
assert latest["version"] == "1.2.0" and latest["tag"] == "v1.2.0", latest
assert latest["asset"] == desktop_asset and latest["size"] == len(newest)
assert latest["notes"] == "Notes for v1.2.0" and latest["prerelease"]
assert found["unsigned"] == "1.2.2", found
out, _ = run(script, "--check")
assert "MindCluster 1.2.2 is newer, but it isn't signed" in out.stdout, out.stdout
assert "MindCluster 1.2.0 is available" in out.stdout, out.stdout

# The download is checked, and kept with SHA256SUMS and its signature until
# it's installed.
got, _ = ok(script, "download", "--tag", "v1.2.0")
archive_path = Path(got["archive"])
assert archive_path == cache / "mindcluster/updates/v1.2.0" / desktop_asset
assert archive_path.read_bytes() == newest and got["sha256"] == sha(newest)
assert sorted(p.name for p in archive_path.parent.iterdir()) == sorted(
    [desktop_asset, "SHA256SUMS", "SHA256SUMS.sig"]
)
again, lines = ok(script, "download", "--tag", "v1.2.0")
assert again == got and any("already downloaded" in m.get("step", "") for m in lines)

# A release that isn't signed, is signed with another key, or whose SHA256SUMS
# changed after signing, is refused before its build downloads. So is any
# release, where update.py trusts no key.
assert "isn't signed, so it can't be installed" in refused(
    script, "download", "--tag", "v1.2.2"
)
release("v1.2.3", {desktop_asset: unsigned}, signer=STRANGER)
assert "isn't signed by a MindCluster release key" in refused(
    script, "download", "--tag", "v1.2.3"
)
release("v1.2.4", {desktop_asset: unsigned}, edit=lambda sums: sums.replace(b"a", b"b"))
assert "isn't signed by a MindCluster release key" in refused(
    script, "download", "--tag", "v1.2.4"
)
assert not (cache / "mindcluster/updates/v1.2.3").exists()
untrusting = base / "untrusting" / desktop_top
write(
    untrusting,
    {
        **desktop_files("1.0.0"),
        "resources/share/mindcluster/scripts/update.py": trusting(),
    },
)
assert "trusts no release signing key" in refused(
    untrusting / "resources/share/mindcluster/scripts/update.py",
    "download",
    "--tag",
    "v1.2.0",
)

# A damaged download, or checksums that disagree, are refused.
bad = archive(desktop_top, desktop_files("1.2.9"))
release(
    "v1.2.9", {desktop_asset: bad}, sums=f"{'0' * 64}  {desktop_asset}\n", digests=False
)
assert "doesn't match the release's SHA256SUMS" in refused(
    script, "download", "--tag", "v1.2.9"
)
assert not list((cache / "mindcluster/updates").glob("*/*.part"))
release("v1.2.10", {desktop_asset: bad}, sums=f"{'0' * 64}  {desktop_asset}\n")
assert "GitHub's checksum" in refused(script, "download", "--tag", "v1.2.10")
release("v1.2.11", {desktop_asset: bad}, sums="# nothing\n")
assert "doesn't list" in refused(script, "download", "--tag", "v1.2.11")
assert "no build" in refused(script, "download", "--tag", "v1.2.1")
# Checks from here on see only the good releases.
damaged = {"v1.2.3", "v1.2.4", "v1.2.9", "v1.2.10", "v1.2.11"}
GitHub.releases = [r for r in GitHub.releases if r["tag_name"] not in damaged]
# Downloading another release drops the one kept before.
got, _ = ok(script, "download", "--tag", "v1.2.0")
assert sorted(p.name for p in (cache / "mindcluster/updates").iterdir()) == ["v1.2.0"]


def version_in(folder, share="resources/share/mindcluster"):
    return sorted(p.name for p in (folder / share).glob("version-*"))


def leftovers():
    return [p.name for p in opt.iterdir() if ".update-" in p.name]


def staged(tag, data, name=desktop_asset, key=KEY):
    """A build in a folder of its own, beside a SHA256SUMS that `key` signed."""
    folder = base / "staged" / tag
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    (folder / name).write_bytes(data)
    sums = f"{sha(data)}  {name}\n".encode()
    (folder / "SHA256SUMS").write_bytes(sums)
    (folder / "SHA256SUMS.sig").write_bytes(sign(sums, key))
    return folder / name


def apply(tag, data, **options):
    path = staged(tag, data, **options)
    return run(script, "apply", "--tag", tag, "--archive", str(path), "--json")


def copied(change):
    """The download's folder, copied and then changed."""
    folder = base / "copied"
    shutil.rmtree(folder, ignore_errors=True)
    shutil.copytree(archive_path.parent, folder)
    change(folder)
    return str(folder / desktop_asset)


# apply checks the signature and the build itself, whatever download found.
for change, reason in [
    (
        lambda f: (f / desktop_asset).write_bytes(newest + b"!"),
        "doesn't match the release's signed SHA256SUMS",
    ),
    (
        lambda f: (f / "SHA256SUMS").write_text(
            f"{sha(newest + b'!')}  {desktop_asset}\n"
        ),
        "isn't signed by a MindCluster release key",
    ),
    (lambda f: (f / "SHA256SUMS.sig").unlink(), "Can't read"),
]:
    error = refused(script, "apply", "--tag", "v1.2.0", "--archive", copied(change))
    assert reason in error, error
out, lines = apply("v1.2.0", newest, key=STRANGER)
assert "isn't signed by a MindCluster release key" in lines[-1]["error"], lines
out, lines = apply("v0.9.0", archive(desktop_top, desktop_files("0.9.0")))
assert "older than the installed 1.0.0" in lines[-1]["error"], lines
out, lines = apply("v1.2.0", newest, name="MindCluster.tar.gz")
assert "isn't the name of the desktop build" in lines[-1]["error"], lines
assert version_in(desktop) == ["version-1.0.0"] and not leftovers()

result, lines = ok(script, "apply", "--tag", "v1.2.0", "--archive", got["archive"])
previous = opt / (desktop_top + ".previous")
assert result == {"installed": "1.2.0", "root": str(desktop), "previous": str(previous)}
assert version_in(desktop) == ["version-1.2.0"] and version_in(previous) == [
    "version-1.0.0"
]
assert any(m.get("step") == "Checked the installation." for m in lines), lines
assert not leftovers()
script = desktop / "resources/share/mindcluster/scripts/update.py"
assert ok(script, "--check")[0]["installed"] == "1.2.0"

# verify checks a release's signature, and the files beside its SHA256SUMS, as
# before uploading one.
sums_path = staged("v1.2.0", newest).with_name("SHA256SUMS")
result, lines = ok(script, "verify", str(sums_path))
assert result == {"signed": True, "matched": [desktop_asset]}, result
assert ok(script, "verify", str(sums_path), str(sums_path.with_name("SHA256SUMS.sig")))
(base / "untrusting.py").write_text(trusting())
assert "trusts no release signing key" in refused(
    base / "untrusting.py", "verify", str(sums_path)
)
sums_path.with_name(desktop_asset).write_bytes(b"changed")
assert "doesn't match SHA256SUMS" in refused(script, "verify", str(sums_path))


# The version before last can't go while a program still runs from it.
# Its name stays "sleep", because some systems' coreutils is one program that goes by it.
sleeper = previous / "resources/bin/sleep"
shutil.copy2(shutil.which("sleep"), sleeper)
busy = subprocess.Popen([sleeper, "60"])
try:
    out, lines = apply("v1.2.0", newest)
    assert out.returncode == 1 and f"as process {busy.pid}" in lines[-1]["error"], lines
finally:
    busy.kill()
    busy.wait()
assert version_in(desktop) == ["version-1.2.0"] and version_in(previous) == [
    "version-1.0.0"
]

# If install.sh fails, both versions go back where they were.
failing = "#!/bin/sh\necho 'This folder is not safe.' >&2\nexit 1\n"
out, lines = apply("v1.2.5", archive(desktop_top, desktop_files("1.2.5", failing)))
assert out.returncode == 1, lines
assert lines[-1]["error"] == (
    "install.sh failed, so the previous version is back in place. This folder is not safe."
)
assert version_in(desktop) == ["version-1.2.0"] and version_in(previous) == [
    "version-1.0.0"
]
assert not leftovers()

# A build whose daemon reports another version, or that isn't a desktop build, is refused.
mislabelled = desktop_files("1.2.7")
mislabelled["resources/bin/mindclusterd"] = fake_daemon("1.2.6")
out, lines = apply("v1.2.7", archive(desktop_top, mislabelled))
assert "is version 1.2.6, not 1.2.7" in lines[-1]["error"], lines
out, lines = apply(
    "v1.2.0", archive("MindCluster-1.2.0-Linux", headless_files("1.2.0"))
)
assert "isn't a desktop build" in lines[-1]["error"], lines


# Links, and paths outside the archive's folder, are refused before unpacking.
def link(tar):
    member = tarfile.TarInfo(desktop_top + "/escape")
    member.type, member.linkname = tarfile.SYMTYPE, "/etc"
    tar.addfile(member)


def outside(tar):
    member = tarfile.TarInfo("../outside")
    tar.addfile(member, io.BytesIO(b""))


out, lines = apply("v1.2.0", archive(desktop_top, desktop_files("1.2.0"), link))
assert "neither a file nor a folder" in lines[-1]["error"], lines
out, lines = apply("v1.2.0", archive(desktop_top, desktop_files("1.2.0"), outside))
assert "unsafe path" in lines[-1]["error"], lines
assert version_in(desktop) == ["version-1.2.0"] and not leftovers()
assert not (opt / "outside").exists()

# A headless installation replaces its programs and helpers, and nothing else in
# its prefix. Without --check or --json it asks, unless told --yes.
prefix = base / "usr"
write(prefix, headless_files("1.0.0"))
write(prefix, {"bin/other": "#!/bin/sh\n", "share/other/keep": "kept"})
script = prefix / "share/mindcluster/scripts/update.py"
found, _ = ok(script, "--check")
assert found["kind"] == "headless" and found["root"] == str(prefix)
assert found["latest"]["asset"] == headless_asset("1.2.0") and found["newer"]
out, _ = run(script)
assert out.returncode == 1 and "Pass --yes" in out.stderr, out.stderr
assert version_in(prefix, "share/mindcluster") == ["version-1.0.0"]
out, _ = run(script, "--yes")
assert out.returncode == 0, (out.stdout, out.stderr)
assert "Restart the daemon to run 1.2.0" in out.stdout, out.stdout
assert version_in(prefix, "share/mindcluster") == ["version-1.2.0"]
assert subprocess.run(
    [prefix / "bin/mindcluster"], capture_output=True, text=True, check=False
).stdout == ("cli 1.2.0\n")
assert (prefix / "bin/other").is_file() and (
    prefix / "share/other/keep"
).read_text() == "kept"
assert sorted(p.name for p in (prefix / "bin").iterdir()) == [
    "mindcluster",
    "mindclusterd",
    "other",
]
assert sorted(p.name for p in (prefix / "share").iterdir()) == ["mindcluster", "other"]
# The installed download is gone, and a second run has nothing to do.
assert not (cache / "mindcluster/updates/v1.2.0").exists()
out, _ = run(prefix / "share/mindcluster/scripts/update.py", "--yes")
assert out.returncode == 0 and "No release is newer" in out.stdout, out.stdout

# A development build checks, through mindcluster update, but never installs.
env = dict(os.environ, MC_UPDATE_API=origin, XDG_CACHE_HOME=str(cache))
out = subprocess.run(
    [cli, "update", "--check", "--json"],
    capture_output=True,
    text=True,
    env=env,
    check=False,
)
assert out.returncode == 0, out.stderr
found = json.loads(out.stdout.splitlines()[-1])["result"]
assert found["kind"] == "build" and found["installed"] == built, found
assert found["latest"]["version"] == "1.2.0" and not found["needs_root"]
assert found["newer"] == (update.order("1.2.0") > update.order(built))
out = subprocess.run(
    [cli, "update", "apply", "--tag", "v1.2.0", "--archive", got["archive"], "--json"],
    capture_output=True,
    text=True,
    env=env,
    check=False,
)
assert out.returncode == 1 and "development build" in out.stdout, out.stdout

# GitHub's hourly limit for unauthenticated checks gets a plain answer.
GitHub.limited = True
assert "60 update checks an hour" in refused(script, "--check")
GitHub.limited = False
server.shutdown()
print("update ok")
