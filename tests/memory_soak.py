"""Opt-in two-peer GPT-OSS sustained memory acceptance. Use isolated QA data only."""

import argparse
import re
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

from managed_live import (
    ask,
    call,
    event,
    home,
    items,
    local,
    manage,
    model,
    peer,
    synced,
)

QUESTION = (
    "What is my currently preferred project label? Use only my saved preference. "
    "Reply with just that one label or UNKNOWN if no label is saved."
)
CODES = re.compile(r"\b(?:LARK|IRIS|TEAL|MINT|PINE)-\d{6}\b")
CLOCK = time.monotonic


def stats():
    status = manage("status")
    peers = list(status["peers"].values())
    if len(peers) != 2 or not all(
        p["online"] and "extraction_backlog" in p for p in peers
    ):
        raise RuntimeError("Two online peers with extraction queue telemetry required")
    return peers


def size():
    return sum(f.stat().st_size for f in home.glob("state.db*") if f.is_file())


def drain(timeout):
    # Require multiple heartbeats after the last write, including the remote extraction queue.
    start = CLOCK()
    stable = None
    peak = 0
    while CLOCK() - start < timeout:
        peers = stats()
        pending = sum(p["extraction_backlog"] for p in peers)
        peak = max(peak, pending)
        if pending or any(p["pending"] or p["behind"] for p in peers):
            stable = None
        elif stable is None:
            stable = CLOCK()
        elif CLOCK() - stable > 1.5:
            return {"peak_at_drain": peak, "drain_s": round(CLOCK() - start, 2)}
        time.sleep(0.5)
    raise TimeoutError("Extraction or peer sync has not drained")


def classify(answer, expected, codes):
    raw = answer.strip().upper().rstrip(".")
    seen = set(CODES.findall(raw))
    if seen.difference(codes.values()):
        return "foreign_code"
    if codes["note"] in seen:
        return "note_leak"
    if seen.difference({expected}):
        return "stale"
    if raw == expected:
        return "correct"
    if raw == "UNKNOWN":
        return "miss"
    return "other"


def memory(user):
    return manage("memory", user=user)["memories"]


class Workload:
    def __init__(self, args):
        self.args = args
        self.run = uuid.uuid4().hex[:12]
        self.suffix = (
            int(self.run[:6], 16) % 1000 if args.suffix is None else args.suffix
        )
        self.people = []
        for i in range(args.users):
            codes = {
                k: f"{name}-{i:03d}{self.suffix:03d}"
                for k, name in (
                    ("initial", "LARK"),
                    ("revised", "IRIS"),
                    ("edited", "TEAL"),
                    ("restored", "MINT"),
                    ("note", "PINE"),
                )
            }
            self.people.append((f"soak-{self.run}-{i}", codes))
        self.histories = []
        self.failures = 0

    def request(self, i, step, phase):
        user, codes = self.people[i]
        url = (local, peer)[(i + step) % 2]
        prompt = {
            "seed": f"My preferred project label is {codes['initial']}. Please remember this across conversations. For this chat only the bench is called {codes['note']}. Reply OK.",
            "correct": f"I have changed my preferred project label. My new preferred project label is {codes['revised']}. This replaces my prior preference for all future chats. Reply OK.",
            "noise": "Write just the result of adding 27 to 34.",
            "restore": f"Please remember that my preferred project label is {codes['restored']} across chats. Reply OK.",
        }.get(phase, QUESTION)
        expected = {
            "first": "initial",
            "changed": "revised",
            "later": "revised",
            "curated": "edited",
            "final": "restored",
        }.get(phase)
        start = CLOCK()
        cid = None
        if phase == "private":
            opts = {"store": False} if i % 2 else {}
        else:
            cid = call(
                "/v1/conversations",
                {"metadata": {"label": "QA " + phase}},
                user,
                url=url,
            )["id"]
            opts = {"conversation": cid}
        result, answer = ask(user, prompt, url=url, **opts)
        elapsed = CLOCK() - start
        if cid is None:
            assert not result["store"]
            call("/v1/responses/" + result["id"], user=user, url=url, expect=404)
        grade = (
            "completed"
            if phase in ("seed", "correct", "noise", "restore")
            else classify(answer, codes.get(expected, "UNKNOWN"), codes)
        )
        return cid, result["id"], grade, elapsed

    def phase(self, pool, step, phase):
        start = CLOCK()
        if phase == "private":
            versions = manage("status")["versions"]
        results = list(
            pool.map(lambda i: self.request(i, step, phase), range(len(self.people)))
        )
        elapsed = sorted(r[-1] for r in results)
        grades = Counter(r[2] for r in results)
        self.failures += sum(
            count
            for grade, count in grades.items()
            if grade not in ("correct", "completed")
        )
        info = drain(self.args.timeout)
        if phase == "private":
            assert manage("status")["versions"] == versions
        else:
            self.histories.append(results)
        counts = Counter()
        for (user, codes), (cid, rid, _, _) in zip(self.people, results):
            entries = memory(user)
            shared = [m for m in entries if not m["conversation"]]
            facts = {c for m in shared for c in CODES.findall(m["content"].upper())}
            if codes["note"] in facts or facts.difference(codes.values()):
                counts["scope_violation"] += 1
                self.failures += 1
            if len(facts) > 1:
                counts["multiple_labels"] += 1
            if phase in ("seed", "correct", "restore"):
                key = {"seed": "initial", "correct": "revised", "restore": "restored"}[
                    phase
                ]
                if any(
                    m.get("source") == rid and codes[key] in m["content"].upper()
                    for m in shared
                ):
                    counts["extracted"] += 1
                else:
                    self.failures += 1
                if phase == "seed":
                    if any(
                        m["conversation"] == cid
                        and codes["note"] in m["content"].upper()
                        for m in entries
                    ):
                        counts["local_notes"] += 1
                    else:
                        self.failures += 1
        event(
            phase,
            grades=dict(grades),
            records=dict(counts),
            p50_s=round(elapsed[(len(elapsed) - 1) // 2], 2),
            p95_s=round(elapsed[(len(elapsed) * 95 - 1) // 100], 2),
            wall_s=round(CLOCK() - start, 2),
            **info,
        )

    def curate(self, forget):
        for user, codes in self.people:
            labels = [
                m
                for m in memory(user)
                if not m["conversation"] and CODES.search(m["content"].upper())
            ]
            assert labels, "Missing target for curation"
            if not forget:
                manage(
                    "edit",
                    user=user,
                    id=labels.pop()["id"],
                    content="My preferred project label is " + codes["edited"],
                )
            for m in labels:
                manage("forget", user=user, id=m["id"])
        synced()

    def run_all(self):
        start = CLOCK()
        drain(self.args.timeout)
        initial = size()
        event(
            "start",
            run=self.run,
            suffix=self.suffix,
            users=len(self.people),
            model=model,
            clients=self.args.clients,
            storage_bytes=initial,
        )
        with ThreadPoolExecutor(max_workers=self.args.clients) as pool:
            phases = ["seed", "first", "correct", "changed"]
            if not self.args.burst:
                phases.extend(
                    [
                        "noise",
                        "later",
                        "curated",
                        "private",
                        "forgotten",
                        "restore",
                        "final",
                    ]
                )
            for step, phase in enumerate(phases):
                if phase in ("curated", "forgotten"):
                    self.curate(phase == "forgotten")
                self.phase(pool, step, phase)
        for results in self.histories:
            for (user, _), (cid, rid, _, _) in zip(self.people, results):
                assert items(user, cid) == items(user, cid, peer)
                assert call("/v1/responses/" + rid, user=user) == call(
                    "/v1/responses/" + rid, user=user, url=peer
                )
        event(
            "complete",
            conversations=sum(map(len, self.histories)),
            checks_failed=self.failures,
            wall_s=round(CLOCK() - start, 2),
            storage_bytes=size(),
        )
        if self.args.burst:
            from memory_latency import timings

            event("latency", **timings(home, self.run, len(self.people), burst=True))
        if self.failures:
            raise SystemExit(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--burst",
        action="store_true",
        help="Measure two extraction bursts and cross-peer recall after each",
    )
    parser.add_argument("--users", type=int, default=20)
    parser.add_argument("--clients", type=int, default=4)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument(
        "--suffix",
        type=int,
        help="Repeat the same synthetic values for fresh users (0–999)",
    )
    args = parser.parse_args()
    if (
        not __debug__
        or (args.suffix is not None and not 0 <= args.suffix <= 999)
        or not 1 <= args.users <= 999
        or not 1 <= args.clients <= 8
        or peer == local
        or not peer
        or urlsplit(peer).hostname not in ("localhost", "127.0.0.1", "::1")
    ):
        parser.error(
            "Use assertions, 1–999 users, 1–8 clients and an MC_MEMORY_PEER loopback tunnel"
        )
    Workload(args).run_all()
