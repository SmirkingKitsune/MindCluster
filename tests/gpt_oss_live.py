"""Opt-in GPT-OSS context and sustained-load checks on a private MindCluster instance."""

import argparse
import concurrent.futures
import http.client
import json
import math
import os
import statistics
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["smoke", "context", "load"])
    parser.add_argument("--model", default="gpt-oss")
    parser.add_argument("--duration", type=int, default=120)
    parser.add_argument("--clients", type=int, default=4)
    parser.add_argument(
        "--sizes", type=int, nargs="+", default=[8000, 32000, 64000, 96000, 130000]
    )
    parser.add_argument("--tokens", type=int, default=160)
    parser.add_argument(
        "--tokenizer", type=Path, help="Local checkpoint tokenizer.json"
    )
    args = parser.parse_args()
    if min(args.duration, args.clients, *args.sizes, args.tokens) < 1:
        parser.error("Expected positive sizes, durations and counts")
    root = Path(os.environ["MINDCLUSTER_HOME"])
    endpoint = (root / "endpoint").read_text().strip() + "/v1/responses"
    key = (root / "app.key").read_text().strip()
    run = uuid.uuid4().hex
    tokenizer = None
    if args.tokenizer:
        from tokenizers import Tokenizer

        tokenizer = Tokenizer.from_file(str(args.tokenizer))

    def generate(text, user, limit, expected=None):
        body = {
            "model": args.model,
            "input": text,
            "reasoning": {"effort": "low"},
            "stream": True,
            "temperature": 0,
            "max_output_tokens": limit,
            "store": False,
        }
        req = urllib.request.Request(
            endpoint,
            json.dumps(body).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + key,
                "X-MindCluster-User": run + "-" + str(user),
            },
        )
        start = time.monotonic()
        first = result = None
        output = []
        with urllib.request.urlopen(req, timeout=900) as stream:
            for line in stream:
                if not line.startswith(b"data:") or line[5:].strip() == b"[DONE]":
                    continue
                event = json.loads(line[5:])
                if event["type"] == "response.output_text.delta" and event["delta"]:
                    output.append(event["delta"])
                    if first is None:
                        first = time.monotonic()
                if event["type"] in ("response.completed", "response.incomplete"):
                    result = event["response"]
                if event["type"] in ("error", "response.failed"):
                    raise RuntimeError("generation error")
        elapsed = time.monotonic() - start
        if not result or not first or result.get("store") is not False:
            raise RuntimeError("no visible text or terminal response")
        if result["status"] not in ("completed", "incomplete"):
            raise RuntimeError("unexpected terminal status")
        usage = result["usage"]
        record = {
            "status": result["status"],
            "elapsed": round(elapsed, 3),
            "ttft_ms": round(1000 * (first - start), 1),
            "input": usage["input_tokens"],
            "tokens": usage["output_tokens"],
            "cached": (usage.get("input_tokens_details") or {}).get("cached_tokens", 0),
        }
        if tokenizer:
            record["user_tokens"] = len(
                tokenizer.encode(text, add_special_tokens=False).ids
            )
            record["visible_tokens"] = len(
                tokenizer.encode("".join(output), add_special_tokens=False).ids
            )
        if expected is not None:
            record["correct"] = (
                result["status"] == "completed" and expected in "".join(output).upper()
            )
        return record

    log_lock = threading.Lock()

    def log(data):
        with log_lock:
            print(json.dumps(data), flush=True)

    if args.mode == "smoke":
        response = generate(
            "What is the color of a clear daytime sky? Reply with one word.",
            0,
            256,
            "BLUE",
        )
        log(response)
        if not response["correct"]:
            raise RuntimeError("Wrong short answer")
        return
    if args.mode == "context":
        failed = []
        for n in args.sizes:
            # A unique end user prevents accidental reuse between context sizes.
            prompt = (
                "The archive code is MAPLE-7392. Remember the code. Background follows.\n"
                + " blue" * n
                + "\nWhat is the archive code? Reply only with the code."
            )
            try:
                row = generate(prompt, n, 256, "MAPLE-7392")
                log({"padding": n, **row})
                if row["correct"]:
                    continue
            except urllib.error.HTTPError as e:
                log(
                    {
                        "padding": n,
                        "http_error": e.code,
                        "detail": e.read(320).decode(errors="replace"),
                    }
                )
            except (
                OSError,
                ValueError,
                RuntimeError,
                KeyError,
                http.client.HTTPException,
            ) as e:
                log({"padding": n, "error": str(e)[:160]})
            failed.append(n)
        if failed:
            raise SystemExit(f"Context probes failed at {failed}")
        return

    # Closed-loop calls, each client with its own stable prefix. Measure after warm-up.
    barrier = threading.Barrier(args.clients + 1, timeout=120)

    def client(user):
        barrier.wait()
        sequence = 0
        prefix = "Reference. " + "Our planet has oceans, clouds and seasons. " * 128
        rows = []
        while time.monotonic() < deadline:
            text = (
                prefix
                + f"\nRequest {sequence}. Write an extensive numbered list of 50 facts about oceans."
            )
            try:
                result = generate(text, user, args.tokens)
            except (
                OSError,
                ValueError,
                RuntimeError,
                KeyError,
                http.client.HTTPException,
            ) as e:
                result = {"error": type(e).__name__, "http": getattr(e, "code", None)}
                time.sleep(0.5)
            row = {"client": user, "sequence": sequence, **result}
            rows.append(row)
            log(row)
            sequence += 1
        return rows

    with concurrent.futures.ThreadPoolExecutor(args.clients) as pool:
        futures = [pool.submit(client, i) for i in range(args.clients)]
        start = time.monotonic()
        deadline = start + args.duration
        barrier.wait()
        rows = [row for f in futures for row in f.result()]
    elapsed = time.monotonic() - start
    good = [r for r in rows if "error" not in r]
    if not good:
        raise RuntimeError("All calls failed")
    ttft = sorted(r["ttft_ms"] for r in good)
    reported = all(r["tokens"] > 0 and r["input"] > 0 for r in good)
    log(
        {
            "summary": True,
            "seconds": round(elapsed, 2),
            "clients": args.clients,
            "successful": len(good),
            "errors": len(rows) - len(good),
            "limited": sum(r["status"] == "incomplete" for r in good),
            "tokens_per_second": round(sum(r["tokens"] for r in good) / elapsed, 2)
            if reported
            else None,
            "visible_tokens_per_second": round(
                sum(r["visible_tokens"] for r in good) / elapsed, 2
            )
            if tokenizer
            else None,
            "ttft_p50_ms": statistics.median(ttft),
            "ttft_p95_ms": ttft[math.ceil(len(ttft) * 0.95) - 1],
            "cached_fraction": sum(r["cached"] for r in good)
            / sum(r["input"] for r in good)
            if reported
            else None,
        }
    )
    if len(rows) != len(good) or len({r["client"] for r in good}) != args.clients:
        raise RuntimeError("Load run contained errors")


if __name__ == "__main__":
    main()
