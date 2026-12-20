"""Read aggregate extraction timings for one synthetic memory_soak run after convergence."""

import argparse
import hashlib
import json
import math
import os
import sqlite3
from pathlib import Path


def timings(home, run, users, *, burst=False):
    tenants = {
        hashlib.sha256(f"soak-{run}-{i}".encode()).hexdigest() for i in range(users)
    }
    responses = {}
    learned = {}
    phases = {}
    with sqlite3.connect(
        (home / "state.db").resolve().as_uri() + "?mode=ro", uri=True
    ) as db:
        for origin, clock, ops in db.execute(
            "SELECT origin, clock, ops FROM events ORDER BY clock,origin"
        ):
            for op in json.loads(ops):
                if op["tenant"].split(":")[-1] not in tenants or not op["data"]:
                    continue
                data = op["data"]
                if op["kind"] == "conversations":
                    phases[op["id"]] = data["metadata"]["label"]
                elif op["kind"] == "responses":
                    responses[op["id"]] = (origin, clock, phases[op["parent"]])
                elif op["kind"] == "memories" and data["source"] != "manual":
                    learned.setdefault(data["source"], (origin, clock))
    result = {}
    for phase in ("seed", "correct") if burst else ("seed", "correct", "restore"):
        delays = []
        for rid, (origin, stamp, label) in responses.items():
            if label != "QA " + phase or rid not in learned:
                continue
            host, written = learned[rid]
            if host != origin or written < stamp:
                raise ValueError("Inconsistent extraction origin or clock")
            delays.append((written - stamp) / 1000000)
        delays.sort()
        result[phase] = {"samples": len(delays), "missing": users - len(delays)}
        if delays:
            for name, level in (("median_s", 0.5), ("p95_s", 0.95), ("max_s", 1)):
                result[phase][name] = round(
                    delays[math.ceil(len(delays) * level) - 1], 3
                )
    if len(responses) != users * (4 if burst else 10):
        raise ValueError("Incomplete run, wrong user count, or peer still behind")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run")
    parser.add_argument("--burst", action="store_true")
    parser.add_argument("--users", type=int, default=20)
    args = parser.parse_args()
    print(
        json.dumps(
            timings(
                Path(os.environ["MINDCLUSTER_HOME"]),
                args.run,
                args.users,
                burst=args.burst,
            )
        )
    )
