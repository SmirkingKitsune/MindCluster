"""A checkpoint's files from another machine of the cluster, when one has them and sends
them faster than Hugging Face does.

The daemon lists the machines, with what it uses to call them. A machine can often be
reached in several ways, such as a direct cable, the local network and a VPN, and the
address it was paired at may be the slowest. The speed a port reports is only its limit,
so each way that could be the fastest is timed on the start of a file that is needed
anyway. Wherever a file comes from, it is checked against Hugging Face's own hash."""

import contextlib
import ipaddress
import json
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cards
import native

# With less than this to fetch, timing takes longer than it saves.
SMALL = 64 << 20
# How long each way is timed for, in seconds from its first byte. The first part doesn't
# count, because a connection speeds up as it goes.
TRIAL, WARMUP = 2.0, 0.5
# How often the bytes are counted meanwhile.
POLL = 0.02
# How long a way may take to send its first byte.
PATIENCE = 6.0
# Files copied at once from another machine. One connection keeps one core busy with
# encryption, which is slower than a direct link or a fast disk.
STREAMS = 4
# How much faster Hugging Face has to be to go there for files a peer has.
MARGIN = 1.25
MBPS = 125000
# What curl exits with when it's answered with an HTTP error.
REFUSED = 22

_job = {"base": None, "machines": [], "rates": {}}


class Lost(RuntimeError):
    """A machine stopped sending, or can't send this file."""


class Refused(Lost):
    """A machine answered that it can't send this file. It may still have the others."""


class Halted(RuntimeError):
    """Another file of the same checkpoint failed."""


def use(base, machines):
    """Sets the machines that this job may copy from."""
    _job.update(base=base, machines=machines or [], rates={})


def any_to_ask():
    return bool(_job["machines"])


def networks():
    """This machine's IPv4 addresses, each with its port's speed in Mbit/s, or 0 when
    the port doesn't say, as for Wi-Fi and VPNs."""
    try:
        listed = json.loads(_ip("address"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return []
    found = []
    for link in listed:
        if "LOOPBACK" in link.get("flags", ()) or link.get("operstate") == "DOWN":
            continue
        for address in link.get("addr_info", []):
            if "local" in address:
                found.append(
                    {
                        "device": link["ifname"],
                        "address": address["local"],
                        "prefix": address["prefixlen"],
                        "mbps": _speed(link["ifname"]),
                    }
                )
    return found


def _ip(*what):
    return subprocess.run(
        ["ip", "-json", "-4", *what], check=True, capture_output=True, timeout=10
    ).stdout


def _speed(device):
    with contextlib.suppress(OSError, ValueError):
        return max(0, int(Path(f"/sys/class/net/{device}/speed").read_text()))
    return 0


def uplink(mine):
    """The speed of the port that leads to the internet, or 0 if that isn't known."""
    with contextlib.suppress(OSError, ValueError, subprocess.SubprocessError):
        out = json.loads(_ip("route", "show", "default"))
        device = min(out, key=lambda route: route.get("metric", 0))["dev"]
        return max((n["mbps"] for n in mine if n["device"] == device), default=0)
    return 0


def routes(machine, mine):
    """The addresses to try a machine at, with the most each could carry in Mbit/s. The
    networks both are on come first, and the address it was paired at last."""
    direct = {}
    for theirs in machine.get("networks") or []:
        if machine.get("bind") not in ("0.0.0.0", theirs["address"]):
            continue
        for ours in mine:
            network = ipaddress.ip_network(
                f"{ours['address']}/{ours['prefix']}", strict=False
            )
            # Machines give their container networks the same address.
            if (
                theirs["address"] != ours["address"]
                and theirs["prefix"] == ours["prefix"]
                and ipaddress.ip_address(theirs["address"]) in network
            ):
                most = min(ours["mbps"], theirs["mbps"])
                known = direct.get(theirs["address"], 0)
                direct[theirs["address"]] = max(known, most)
    ranked = sorted(direct.items(), key=lambda way: -way[1])
    found = [(f"https://{host}:{machine['port']}", most) for host, most in ranked]
    if machine["url"] not in [url for url, _ in found]:
        found.append((machine["url"], 0))
    return found


class Way:
    """One address of a machine that has a checkpoint."""

    def __init__(self, machine, url, mbps, files, key):
        self.machine, self.url, self.mbps = machine, url, mbps
        self.files, self.key = files, key
        self.lost, self.refused = False, set()

    def has(self, item):
        """Whether it has this very file, going by its size and hash."""
        if self.lost or item["rfilename"] in self.refused:
            return False
        found = self.files.get(item["rfilename"])
        expected = (item.get("lfs") or {}).get("sha256")
        return bool(
            found
            and found["size"] == item["size"]
            and expected in (None, found["sha256"])
        )

    def start(self, item, tmp):
        """Starts adding the rest of a file to tmp."""
        offset = tmp.stat().st_size if tmp.exists() else 0
        body = {"key": self.key, "file": item["rfilename"], "offset": offset}
        with tmp.open("ab") as out:
            process = subprocess.Popen(
                _curl(self.machine, self.url, "/checkpoint-data", body),
                stdin=subprocess.PIPE,
                stdout=out,
                stderr=subprocess.DEVNULL,
            )
        with contextlib.suppress(BrokenPipeError):
            process.stdin.write(_token(self.machine).encode())
        with contextlib.suppress(BrokenPipeError):
            process.stdin.close()
        return process

    def ended(self, process, item):
        if process.returncode == REFUSED:
            self.refused.add(item["rfilename"])
            raise Refused("Another machine no longer has a file")

    def fetch(self, item, tmp, check):
        """Copies a file, going on after a dropped connection while bytes arrive."""
        stalled = 0
        while True:
            before = tmp.stat().st_size if tmp.exists() else 0
            if before > item["size"]:
                tmp.unlink()
                before = 0
            if before == item["size"]:
                tmp.touch()
                return
            process = self.start(item, tmp)
            try:
                while True:
                    check()
                    with contextlib.suppress(subprocess.TimeoutExpired):
                        process.wait(timeout=0.2)
                        break
            finally:
                _end(process)
            self.ended(process, item)
            if tmp.stat().st_size > before:
                stalled = 0
                continue
            stalled += 1
            if stalled >= 2:
                raise Lost("Copying from another machine stopped")
            time.sleep(1)


def _end(process):
    if process.poll() is None:
        process.kill()
        process.wait()


def _token(machine):
    return f"Authorization: Bearer {machine['token']}\n"


def _curl(machine, url, path, body):
    # The pin says that it's the machine this one was paired with, before anything is
    # sent. The token goes in on stdin, so it never appears in process listings.
    base = _job["base"]
    return [
        *("curl", "-q", "--fail", "--silent", "--http1.1", "--noproxy", "*"),
        *("--proto", "=https", "--insecure", "--pinnedpubkey", machine["pin"]),
        *("--cert", str(base / "cert.pem"), "--key", str(base / "key.pem")),
        *("--connect-timeout", "3", "--speed-limit", "1000", "--speed-time", "30"),
        *("--header", "@-", "--header", "Content-Type: application/json"),
        *("--data", json.dumps(body), url + path),
    ]


def _ask(machine, key, mine):
    """The ways to a machine that has this checkpoint, from the first that answers."""
    ways = routes(machine, mine)
    for number, (url, _) in enumerate(ways):
        try:
            reply = subprocess.run(
                _curl(machine, url, "/checkpoint", {"key": key}),
                input=_token(machine),
                text=True,
                capture_output=True,
                timeout=40,
                check=False,
            )
            # It answered that it doesn't have it.
            if reply.returncode == REFUSED:
                return []
            if reply.returncode == 0:
                files = json.loads(reply.stdout)["files"]
                return [Way(machine, *way, files, key) for way in ways[number:]]
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            continue
    return []


class Lending:
    """Where to get the files of one checkpoint: its machines, fastest first, and
    Hugging Face. `hub` downloads from there, with the same start() and fetch()."""

    def __init__(self, key, hub, note):
        self.hub, self.note = hub, note
        self.mine = networks()
        machines = _job["machines"]
        with ThreadPoolExecutor(max(1, len(machines))) as pool:
            asked = pool.map(lambda m: _ask(m, key, self.mine), machines)
            self.ways = [way for ways in asked for way in ways]
        self.order = [hub]

    def time(self, source, item, tmp, check):
        """Bytes a second from one source, keeping what arrives. 0 if nothing does."""
        held = tmp.stat().st_size if tmp.exists() else 0
        began, first, mark, last = time.monotonic(), None, None, held
        process = source.start(item, tmp)
        try:
            while True:
                check()
                ended = process.poll() is not None
                at, last = time.monotonic(), tmp.stat().st_size if tmp.exists() else 0
                if last > held and not first:
                    first = at
                if first and not mark and at - first >= WARMUP:
                    mark = (at, last)
                if ended or (first and at - first >= TRIAL):
                    break
                if not first and at - began >= PATIENCE:
                    break
                time.sleep(POLL)
        finally:
            _end(process)
        if not first:
            source.ended(process, item)
            return 0
        if mark and last > mark[1] and at - mark[0] >= WARMUP:
            return (last - mark[1]) / (at - mark[0])
        # It ended within the warm-up. Connecting took part of the time, and says nothing
        # about the link.
        return (last - held) / (at - first + POLL)

    def rank(self, missing, partial, check):
        """Puts the sources in order. `partial` says where a file's bytes are kept."""
        rates = _job["rates"]

        def left(item):
            tmp = partial(item)
            return item["size"] - (tmp.stat().st_size if tmp.exists() else 0)

        def test(source, name):
            """Times a source on the biggest file that still needs bytes."""
            for item in sorted(missing, key=lambda i: -i["size"]):
                if name in rates:
                    break
                if left(item) <= 0 or not source.has(item):
                    continue
                with contextlib.suppress(Refused):
                    rates[name] = self.time(source, item, partial(item), check)
                    if not rates[name] and source is not self.hub:
                        source.lost = True
            return rates.get(name, 0)

        # One that sent nothing for an earlier checkpoint of this job isn't tried again.
        self.ways = [
            way
            for way in self.ways
            if rates.get(way.url) != 0 and any(map(way.has, missing))
        ]
        self.ways.sort(key=lambda way: -way.mbps)
        best = max((rates.get(way.url, 0) for way in self.ways), default=0)
        if self.ways and sum(map(left, missing)) >= SMALL:
            for way in self.ways:
                # One whose port can't carry more than the best does isn't worth timing.
                # One that doesn't say is only for when the others don't work.
                if best < way.mbps * MBPS or not (way.mbps or best):
                    best = max(best, test(way, way.url))
            # Hugging Face can't send more than the port that leads there carries.
            most = uplink(self.mine)
            if not most or best < 0.9 * most * MBPS:
                test(self.hub, None)

        def merit(source):
            if source is self.hub:
                return rates.get(None, 0) / MARGIN
            if source.url in rates:
                return rates[source.url]
            if not source.mbps:
                return -1
            guess = 0.9 * source.mbps * MBPS
            return min(guess, 0.99 * best) if best else guess

        self.order = sorted([*self.ways, self.hub], key=merit, reverse=True)
        self.tell()

    def tell(self):
        """Notes which machine the files come from, for the app."""
        source = next(s for s in self.order if s is self.hub or not s.lost)
        self.note(None if source is self.hub else source.machine["id"])

    @property
    def streams(self):
        return 1 if self.order[0] is self.hub else STREAMS

    def fetch(self, item, tmp, check):
        """Gets one file from the best source that has it, or else from the next."""
        problem = None
        for source in self.order:
            try:
                if source is self.hub:
                    return source.fetch(item, tmp, check)
                if source.has(item):
                    return source.fetch(item, tmp, check or native.stopped)
            except Refused:
                pass
            except Lost:
                source.lost = True
                self.tell()
            except RuntimeError as exc:
                # A download that was paused, or whose daemon exited, ends here.
                if type(exc) is not RuntimeError:
                    raise
                problem = exc
        raise problem


def together(work, items, streams, check):
    """Runs work(item, check) for several items at once. When one fails, the others end
    too, and its error is the one raised."""
    halt = threading.Event()

    def checked():
        if halt.is_set():
            raise Halted("Another file failed")
        native.stopped()
        if check:
            check()

    def one(item):
        checked()
        try:
            return work(item, checked)
        except BaseException:
            halt.set()
            raise

    with ThreadPoolExecutor(streams) as pool:
        try:
            jobs = [pool.submit(one, item) for item in items]
            problems = [job.exception() for job in jobs]
        except BaseException:
            halt.set()
            raise
    for problem in problems:
        if problem and not isinstance(problem, Halted):
            raise problem
    return [job.result() for job in jobs]


def lend(base, key, deployed):
    """The folder here that holds a checkpoint, and its files, for another machine.
    `deployed` has the ones in deployments of library models."""
    cards.check(re.fullmatch("[a-f0-9]{64}", key), "Invalid checkpoint")
    folder = base / "hub" / key
    if not (folder / "manifest.json").is_file():
        folder = deployed.get(key) or _built_in(base, key)
    if folder is None:
        return {}
    manifest = json.loads((folder / "manifest.json").read_text())
    return {"folder": str(folder.relative_to(base)), "files": manifest["files"]}


def _built_in(base, key):
    """A deployment of a built-in model with this checkpoint."""
    for path in sorted((base / "models").glob("*/manifest.json")):
        with contextlib.suppress(OSError, ValueError, KeyError):
            manifest = json.loads(path.read_text())
            chosen = {"gguf": None, "tokenizer": False, "extra": False}
            chosen |= {k: manifest[k] for k in ("repo", "revision")}
            if "parts" not in manifest and cards.part_key(chosen) == key:
                return path.parent
    return None
