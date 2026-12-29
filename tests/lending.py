"""A machine that lacks a checkpoint copies it from another one that has it, over the
fastest link between them, unless Hugging Face is faster. Two daemons run the real helper.
Hugging Face is a small server, and curl and ip are stand-ins that give each address a
speed."""

import hashlib
import re
import shutil
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *

MiB = 1 << 20
home = Path(tmp.name)
python, curl = shutil.which("python3"), shutil.which("curl")
bin_dir, site = home / "bin", home / "site"
speeds, log = home / "speeds.json", home / "curl.log"
bin_dir.mkdir()
site.mkdir()
revision = "a" * 40
CABLE, LAN, PAIRED = "127.1.0.2", "127.2.0.2", "127.0.0.1"


def blob(data):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


index = {"model-00001-of-00002.safetensors": 1, "model-00002-of-00002.safetensors": 2}
weights = {name: os.urandom(45 * MiB + 11 * n) for name, n in index.items()}
weights["model.safetensors.index.json"] = json.dumps(
    {"weight_map": {f"layer.{n}": name for name, n in index.items()}}
).encode()
weights["config.json"] = json.dumps({"architectures": ["Qwen3ForCausalLM"]}).encode()
repos = {
    "org/model": weights,
    "org/little": {
        "model.safetensors": os.urandom(3 * MiB),
        "config.json": weights["config.json"],
    },
}
total = {repo: sum(map(len, files.values())) for repo, files in repos.items()}
sent = []


class Hub(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, data, status=200, **headers):
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        with contextlib.suppress(OSError):
            self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if found := re.fullmatch(r"/api/models/(\w+/\w+)/revision/\w+", path):
            siblings = [
                {"rfilename": name, "size": len(data), "blobId": blob(data)}
                | (
                    {"lfs": {"sha256": hashlib.sha256(data).hexdigest()}}
                    if name.endswith(".safetensors")
                    else {}
                )
                for name, data in repos[found[1]].items()
            ]
            return self.answer(
                json.dumps({"sha": revision, "siblings": siblings}).encode()
            )
        found = re.fullmatch(rf"/(\w+/\w+)/resolve/{revision}/(.+)", path)
        data = repos[found[1]][found[2]]
        start = int(re.sub(r"\D", "", self.headers.get("Range", "0")))
        if self.headers.get("X-Curl"):
            sent.append((found[2], start))
        if not start:
            return self.answer(data)
        span = f"bytes {start}-{len(data) - 1}/{len(data)}"
        return self.answer(data[start:], 206, Content_Range=span)


hub = ThreadingHTTPServer(("127.0.0.1", 0), Hub)
threading.Thread(target=hub.serve_forever, daemon=True).start()
# Python's requests for metadata go to the stand-in too, and a port's speed is what the
# test says.
(site / "sitecustomize.py").write_text(f"""
import os, pathlib, urllib.request

urlopen, read_text = urllib.request.urlopen, pathlib.Path.read_text


def ask(request, *args, **kwargs):
    url = getattr(request, "full_url", request)
    assert url.startswith("https://huggingface.co/"), url
    url = url.replace("https://huggingface.co", "http://127.0.0.1:{hub.server_port}")
    return urlopen(url, *args, **kwargs)


def read(path, *args, **kwargs):
    if str(path).startswith("/sys/class/net/"):
        path = pathlib.Path(os.environ["TEST_NET"]) / path.parent.name
    return read_text(path, *args, **kwargs)


urllib.request.urlopen, pathlib.Path.read_text = ask, read
""")
(bin_dir / "nvidia-smi").write_text('#!/bin/sh\necho "0, Test GPU, 24564, 24000, 0"\n')
(bin_dir / "ip").write_text("""#!/bin/sh
case "$*" in *route*) cat "$TEST_NET/route.json" ;; *) cat "$TEST_NET/address.json" ;; esac
""")
# No container ever starts, so a deployment ends once its files are there.
(bin_dir / "docker").write_text("""#!/bin/sh
case "$1" in image) echo "$5" ;; inspect) echo false ;; run) exit 1 ;; esac
""")
(bin_dir / "curl").write_text(f"""#!{python} -IS
import json, os, sys, time

args, url = sys.argv[1:-1], sys.argv[-1]
host = url.split("/")[2].split(":")[0]
speed = json.load(open({str(speeds)!r})).get(host)
with open({str(log)!r}, "a") as f:
    f.write(json.dumps([host, "/".join(url.split("/")[3:]), args]) + "\\n")
if speed == 0:
    sys.exit(7)
if speed:
    args += ["--limit-rate", str(speed)]
if host == "huggingface.co":
    args[args.index("=https")] = "=http"
    args += ["--header", "X-Curl: 1"]
    url = url.replace("https://huggingface.co", "http://127.0.0.1:{hub.server_port}")
os.execv({curl!r}, ["curl", *args, url])
""")
for stub in bin_dir.iterdir():
    stub.chmod(0o755)
os.environ["PATH"] = f"{bin_dir}:{os.environ['PATH']}"
os.environ["PYTHONPATH"] = str(site)
os.environ.pop("HF_TOKEN", None)


class Machine(Node):
    def __init__(self, name, **ports):
        self.net = home / name
        self.net.mkdir()
        self.on(**ports)
        super().__init__(peer_bind="0.0.0.0", name=name)

    def on(self, **ports):
        """Sets the networks it's on. Every machine has a container network."""
        ports["docker0"] = ("172.17.0.1/16", 10000)
        links = []
        for device, (address, speed) in ports.items():
            local, prefix = address.split("/")
            address = {"family": "inet", "local": local, "prefixlen": int(prefix)}
            links.append({"ifname": device, "flags": ["UP"], "addr_info": [address]})
            (self.net / device).write_text(f"{speed}\n")
        (self.net / "address.json").write_text(json.dumps(links))
        (self.net / "route.json").write_text(json.dumps([{"dev": "eth0"}]))

    def start(self):
        os.environ["TEST_NET"] = str(self.net)
        super().start()

    def job(self, repo="org/model"):
        jobs = self.admin("cards", {"action": "downloads"})["jobs"]
        return next(job for job in jobs if job["repo"] == repo)

    def path(self, repo):
        key = cards.part_key(
            {"repo": repo, "revision": revision, "gguf": None}
            | {"tokenizer": False, "extra": False}
        )
        return self.root / "hub" / key

    def begin(self, repo):
        card = library[repo]
        request = {"action": "start-download", "id": card["id"], "card": card}
        self.admin("cards", request)

    def download(self, repo="org/model", state="completed"):
        """Downloads a model to its end, and returns the hosts its files came from, with
        how much of the time each was asked, and what Hugging Face sent."""
        log.write_text("")
        sent.clear()
        self.begin(repo)
        return self.finish(repo, state)

    def finish(self, repo="org/model", state="completed"):
        ended = ("completed", "failed")
        wait(lambda: self.job(repo)["state"] in ended, timeout=40)
        assert self.job(repo)["state"] == state, self.job(repo)
        if state == "completed":
            for name, data in repos[repo].items():
                assert (self.path(repo) / "weights" / name).read_bytes() == data, name
        return asked()

    def forget(self):
        shutil.rmtree(self.root / "hub")


def asked():
    """The host of every request for a file's contents, in order."""
    lines = [json.loads(line) for line in log.read_text().splitlines()]
    return [h for h, path, _ in lines if path == "checkpoint-data" or "resolve" in path]


def pace(**hosts):
    names = {"cable": CABLE, "lan": LAN, "paired": PAIRED, "hub": "huggingface.co"}
    speeds.write_text(json.dumps({names[k]: v * MiB for k, v in hosts.items()}))


sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import contextlib

import cards

cable = {"cable0": ("127.1.0.1/24", 200000)}
lan = {"eth0": ("127.2.0.1/24", 1000)}
vpn = {"vpn0": ("127.3.0.1/32", -1)}
pace()
first = Machine(
    "first",
    cable0=("127.1.0.2/24", 200000),
    eth0=("127.2.0.2/24", 2500),
    vpn0=("127.3.0.2/32", -1),
)
second = Machine("second", **cable, **lan, **vpn)
for repo in repos:
    card = {"id": repo[4:], "family": "llm", "name": repo[4:], "repo": repo}
    card["revision"] = revision
    for node in (first, second):
        found = node.admin("cards", {"action": "save", "card": card})["cards"]
library = {card["repo"]: card for card in found}
second.admin("pair", first.admin("invite"))


def known(node, other):
    peer = node.admin("status")["peers"].get(other.id, {})
    return peer.get("online") and peer.get("lends") and peer["hardware"]["networks"]


wait(lambda: known(second, first) and known(first, second), timeout=30)

# No machine has it yet, so it comes from Hugging Face.
for repo in repos:
    assert set(first.download(repo)) == {"huggingface.co"}
    assert first.path(repo).is_dir()

# The direct cable is the fastest link, and faster than the way to the internet could be.
# The machines were paired at another address. Hugging Face sends no weights at all.
pace(cable=600, lan=60, paired=20, hub=30)
hosts = second.download()
assert set(hosts) == {CABLE} and not sent, (hosts, sent)
second.forget()
print("copied over the cable")

# With no cable, the local network is timed against Hugging Face. What the timing brought
# is kept, so nothing crosses twice.
second.on(**lan, **vpn)
hosts = second.download()
assert hosts[0] == LAN and hosts.count("huggingface.co") == 1, hosts
assert hosts[-1] == LAN and PAIRED not in hosts and len(sent) == 1, (hosts, sent)
second.forget()
print("copied over the local network")

# Hugging Face is used for the rest when it's the faster one.
pace(lan=15, hub=80)
hosts = second.download()
assert hosts[0] == LAN and set(hosts[1:]) == {"huggingface.co"}, hosts
assert sent[0][1] > 0, "The bytes from the other machine weren't kept"
second.forget()

# Machines with no network in common have only the address they were paired at.
second.on(**vpn)
pace(paired=15, hub=80)
hosts = second.download()
assert hosts[0] == PAIRED and set(hosts[1:]) == {"huggingface.co"}, hosts
second.forget()
pace(paired=80, hub=15)
hosts = second.download()
assert set(hosts) == {PAIRED, "huggingface.co"} and hosts[-1] == PAIRED, hosts
assert len(sent) == 1, sent
second.forget()
print("chose between a paired address and Hugging Face")

# Little is not timed: a network they share is used, and otherwise Hugging Face.
assert set(second.download("org/little")) == {"huggingface.co"}
second.forget()
second.on(**cable, **lan, **vpn)
assert set(second.download("org/little")) == {CABLE}
second.forget()

# A cable that's down leaves the next link.
pace(cable=0, lan=100, hub=15)
hosts = second.download()
assert set(hosts) <= {LAN, "huggingface.co"} and hosts[-1] == LAN, hosts
second.forget()

# A file that was damaged on the other machine is replaced from Hugging Face. The others
# still come from there.
pace(cable=600, hub=100)
name = "model-00002-of-00002.safetensors"
stored = first.path("org/model") / "weights" / name
with stored.open("r+b") as f:
    f.write(bytes(8))
second.download()
assert sent == [(name, 0)], sent
second.forget()
stored.write_bytes(weights[name])
# One that it no longer has whole isn't sent at all.
with stored.open("r+b") as f:
    f.truncate(5 * MiB)
second.download()
assert {file for file, _ in sent} == {name}, sent
second.forget()
stored.write_bytes(weights[name])
print("replaced a damaged file")

# A machine that goes away in the middle: Hugging Face sends only what's missing.
pace(cable=12, hub=200)
second.on(**cable)
(second.net / "route.json").write_text("[]")
log.write_text("")
sent.clear()
pace(cable=12, hub=1)
second.begin("org/model")
wait(lambda: second.job().get("from") == first.id, timeout=20)
wait(lambda: second.job()["bytes"] > 40 * MiB, timeout=20)
first.proc.kill()
first.proc.wait()
pace(cable=12, hub=200)
second.finish()
assert "from" not in second.job()
assert sent and all(start for file, start in sent if file in index), sent
second.forget()
first.start()
wait(lambda: known(second, first), timeout=30)
print("finished from Hugging Face")

# Pausing stops the copy, and resuming goes on from there.
pace(cable=10, hub=1)
second.begin("org/model")
wait(lambda: second.job()["bytes"] > 30 * MiB, timeout=20)
second.admin("cards", {"action": "pause-download", "id": second.job()["key"]})
wait(lambda: second.job()["state"] == "paused")
held = second.job()["bytes"]
time.sleep(1)
assert second.job()["bytes"] == held < total["org/model"]
pace(cable=600, hub=1)
second.admin("cards", {"action": "resume-download", "id": second.job()["key"]})
second.finish()
second.forget()
print("paused and resumed")

# A model split across both: one machine has it in a deployment, and the other copies it
# over the cable before either loads. Nothing about the other machine stays behind.
pace(cable=600, hub=1)
second.on(**cable, **lan, **vpn)
folder = first.root / "models/earlier"
folder.parent.mkdir(exist_ok=True)
first.path("org/model").rename(folder)
card = library["org/model"]
record = {"id": "earlier", "profile": "card", "card": cards.deployment(card)}
(folder / "deployment.json").write_text(json.dumps(record))
log.write_text("")
sent.clear()
first.admin(
    "group",
    {
        "id": "shared",
        "action": "deploy",
        "members": [first.id, second.id],
        "gpus": [0],
        "profile": "card",
        "card": card,
        "runtime": "docker",
        "image": "lmsysorg/sglang@sha256:" + "a" * 64,
        "port": port(),
    },
)


def part(node):
    return node.admin("status")["peers"][node.id]["workers"].get("shared", {})


nodes = (first, second)
wait(lambda: all(part(n).get("state") == "failed" for n in nodes), timeout=30)
assert all("during load" in part(n)["error"] for n in nodes), [part(n) for n in nodes]
assert set(asked()) == {CABLE} and not sent, (asked(), sent)
for path in second.root.rglob("*.json"):
    if path.name not in ("peers.json", "config.json"):
        assert "lenders" not in path.read_text(errors="replace"), path
token = json.loads((second.root / "peers.json").read_text())[first.id]["token"]
assert token not in log.read_text(), "A token is in curl's command line"
print("copied for a split model")
