"""Measure a running two-peer deployment, using SSH for read-only counters."""

import argparse
import concurrent.futures
import contextlib
import json
import os
import shlex
import statistics
import subprocess
import time
import urllib.request
import uuid
from pathlib import Path

# Sample both machines without installing anything on the remote peer.
MONITOR = """
from pathlib import Path
import sys, time, json, select
net = Path('/sys/class/net') / sys.argv[1] / 'statistics'
ports = [p/'counters' for p in Path('/sys/class/infiniband').glob('*/ports/*')
         if 'ACTIVE' in (p/'state').read_text()]
def memory():
    info = {line.split(':')[0]: int(line.split()[1]) for line in
        Path('/proc/meminfo').read_text().splitlines() if line.startswith(('MemTotal:', 'MemAvailable:'))}
    return (info['MemTotal']-info['MemAvailable']) / 1048576
def snapshot():
    out = dict(t=time.monotonic(),used_gib=memory())
    for key in ('rx_bytes','tx_bytes'):
        out[key]=int((net/key).read_text())
    for key in ('port_xmit_data','port_rcv_data'):
        out[key]=sum(int((p/key).read_text()) for p in ports)*4
    return out
print(json.dumps([str(p) for p in ports]),flush=True)
while sys.stdin.readline():
    samples=[snapshot()]
    while not select.select([sys.stdin],[],[],0.25)[0]:
        samples.append(snapshot())
    if not sys.stdin.readline(): break
    samples.append(snapshot())
    print(json.dumps(samples),flush=True)
"""


def summary(samples):
    begin, end = samples[0], samples[-1]
    dt = end["t"] - begin["t"]
    out = {"seconds": dt, "peak_used_gib": max(s["used_gib"] for s in samples)}
    for key in ("port_xmit_data", "port_rcv_data", "tx_bytes", "rx_bytes"):
        delta = end[key] - begin[key]
        assert delta >= 0, "network counter reset"
        out[key] = delta
        out[key + "_mbps"] = delta * 8e-6 / dt
    return out


def counts():
    status = json.loads(subprocess.check_output(["mindcluster", "status"]))
    return {
        k: p["metrics"]["requests"] for k, p in status["peers"].items() if p["online"]
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--interface", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--trials", type=int, default=5)
    parser.add_argument("--tokens", type=int, default=96)
    args = parser.parse_args()
    if args.host.startswith("-") or min(args.trials, args.concurrency, args.tokens) < 1:
        parser.error("Invalid arguments")
    root = Path(os.environ["MINDCLUSTER_HOME"])
    url = (root / "endpoint").read_text().strip() + "/v1/responses"
    key = (root / "app.key").read_text().strip()
    ssh = [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=8",
    ]
    if args.identity:
        ssh += ["-o", "IdentitiesOnly=yes", "-i", str(args.identity)]
    cmd = ["python3", "-u", "-c", MONITOR, args.interface]
    prefix = "Read the following reference. " + "The planet is blue. " * 400
    tenant = uuid.uuid4().hex

    def request(i, user):
        data = {
            "model": args.model,
            "stream": True,
            "store": False,
            "instructions": prefix,
            "input": f"Task {i}. Write a numbered list of 100 detailed facts about the blue planet. Begin at one. /no_think",
            "max_output_tokens": args.tokens,
            "temperature": 0,
        }
        req = urllib.request.Request(
            url,
            json.dumps(data).encode(),
            headers={
                "Authorization": "Bearer " + key,
                "Content-Type": "application/json",
                "X-MindCluster-User": user,
            },
        )
        start = time.perf_counter()
        first = final = None
        with urllib.request.urlopen(req, timeout=240) as stream:
            for line in stream:
                if not line.startswith(b"data:") or line[5:].strip() == b"[DONE]":
                    continue
                event = json.loads(line[5:])
                if (
                    event["type"] == "response.output_text.delta"
                    and event["delta"]
                    and first is None
                ):
                    first = time.perf_counter()
                if event["type"] in ("response.incomplete", "response.completed"):
                    final = event["response"]
        elapsed = time.perf_counter() - start
        if first is None or not final or final["store"]:
            raise RuntimeError(
                "Expected stateless streamed text and a terminal response"
            )
        usage = final["usage"]
        return {
            "ttft_ms": (first - start) * 1000,
            "elapsed": elapsed,
            "tokens": usage["output_tokens"],
            "input": usage["input_tokens"],
            "cached": usage["input_tokens_details"]["cached_tokens"],
            "status": final["status"],
        }

    result = {
        "model": args.model,
        "concurrency": args.concurrency,
        "token_limit": args.tokens,
        "runs": [],
    }
    with contextlib.ExitStack() as stack:
        monitors = []
        for argv in [cmd, ssh + [args.host, shlex.join(cmd)]]:
            proc = subprocess.Popen(
                argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
            )
            stack.enter_context(proc)
            stack.callback(proc.stdin.close)
            monitors.append(proc)
        result["ports"] = [json.loads(p.stdout.readline()) for p in monitors]
        # Warm kernels before using fresh user IDs for each trial.
        request(0, tenant)
        request(1, tenant)
        pool = stack.enter_context(
            concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency)
        )
        list(pool.map(lambda i: request(i, tenant), range(2, 2 + args.concurrency)))
        time.sleep(0.8)
        for trial in range(args.trials):
            user = tenant + "-" + str(trial)
            for phase, ids in (
                ("first", [1]),
                ("repeat", [2]),
                ("batch", range(3, 3 + args.concurrency)),
                ("isolated", range(3, 3 + args.concurrency)),
            ):
                before = counts()
                for p in monitors:
                    p.stdin.write("start\n")
                    p.stdin.flush()
                start = time.perf_counter()
                futures = [
                    pool.submit(
                        request, i, f"{user}-{i}" if phase == "isolated" else user
                    )
                    for i in ids
                ]
                records = [f.result() for f in futures]
                duration = time.perf_counter() - start
                for p in monitors:
                    p.stdin.write("stop\n")
                    p.stdin.flush()
                samples = [json.loads(p.stdout.readline()) for p in monitors]
                for _ in range(15):
                    after = counts()
                    if after.keys() == before.keys() and sum(after.values()) - sum(
                        before.values()
                    ) == len(records):
                        break
                    time.sleep(0.1)
                workers = {k: after[k] - v for k, v in before.items()}
                if sum(workers.values()) != len(records):
                    raise RuntimeError(
                        "Request accounting mismatch. Use an idle test cluster."
                    )
                run = {
                    "phase": phase,
                    "trial": trial,
                    "seconds": duration,
                    "workers": workers,
                    "tps": sum(r["tokens"] for r in records) / duration,
                    "ttft_ms": statistics.median(r["ttft_ms"] for r in records),
                    "cached": sum(r["cached"] for r in records)
                    / sum(r["input"] for r in records),
                    "hosts": [summary(s) for s in samples],
                    "records": records,
                    "samples": samples,
                }
                result["runs"].append(run)
                args.output.write_text(json.dumps(result, indent=2) + "\n")
                print(
                    trial,
                    phase,
                    round(run["ttft_ms"], 1),
                    round(run["tps"], 1),
                    round(run["cached"], 4),
                    [r["tokens"] for r in records],
                    list(workers.values()),
                    flush=True,
                )


if __name__ == "__main__":
    main()
