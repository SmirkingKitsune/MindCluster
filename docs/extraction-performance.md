# Asynchronous extraction performance

16–17 December 2026 · two DGX Sparks · one native SGLang 1.0.0 GPT-OSS-120B replica per host · eight request slots per replica

The adaptive pool reduced the median time to a first extracted fact by **36%** and the 95th percentile by **52%** in the initial burst. Every variant stored 20 global preferences and 20 local notes, applied all 20 corrections to global memory, and returned the expected value in all 40 cross-peer recall probes.

## Matched bursts

| Seconds | Serial baseline | Fixed pool experiment | Adaptive default |
|---|---:|---:|---:|
| Initial fact, median delay | 20.22 | 11.48 | 13.02 |
| Initial fact, 95th percentile | 32.72 | 14.85 | 15.76 |
| Initial fact, maximum | 35.83 | 15.06 | 17.67 |
| Correction, median delay | 12.67 | 6.56 | 10.65 |
| Correction, 95th percentile | 20.62 | 10.80 | 13.18 |
| Correction, maximum | 22.93 | 11.57 | 13.32 |
| Foreground initial turn, median | 1.42 | 1.88 | 1.63 |
| Foreground initial turn, 95th percentile | 1.76 | 3.78 | 3.28 |
| Foreground correction turn, median | 1.85 | 2.71 | 1.93 |
| Foreground correction turn, 95th percentile | 3.11 | 3.96 | 3.12 |
| Whole run, including drain and verification | 143.79 | 98.83 | 104.24 |

The fixed pool always allowed four extraction threads per origin, subject to worker capacity. It delivered the fastest background results. Its median initial and correction requests took 0.46 and 0.86 seconds longer than the serial baseline. The adaptive default reduces this cost. Its median increases were 0.21 and 0.08 seconds. Foreground tail latency still increased in the initial burst. Single-slot workers cannot serve an interactive request until a running extraction finishes.

The adaptive policy limits new admissions to one concurrent job per ingress during foreground activity. After 150 ms of quiet, up to four jobs per origin can run by default. Host limits continue to apply independently. See [extraction configuration](operations.md#tune-asynchronous-extraction) for the queue policy and controls. The fixed pool was an intermediate experiment. Setting the final build's `extraction_concurrency` changes the adaptive pool ceiling.

## Full regression

The adaptive build completed the full 200-conversation workload in 237.95 seconds with zero failed checks. All 140 graded answers passed, including 20 private requests. Initial facts, corrections and replacement preferences took a median of 13.58, 9.65 and 8.74 seconds respectively to commit. Both extraction queues and replication lag reached zero. SQLite integrity checks passed and both peers had matching digests over conversations, responses, items, memories, summaries, tombstones and events.

In each stage, `peak_at_drain` measures the highest observed backlog after foreground replies have completed. Drain time includes a stability check. The older full-run measurements in the [sustained memory report](memory-soak.md) included overlapping workloads, so the matched bursts above are the basis for speed comparisons.

## Measurement

The same 20 synthetic users' prompts were replayed under fresh identities for each variant, using four concurrent clients, alternating ingress and the same model revision as the [sustained memory test](memory-soak.md). Each pass created 80 saved conversations. Requests carried the same extraction instructions, low reasoning effort and separate tenant cache salts. The suite waited for the extraction queues and replication lag to clear between phases. It compared the original response and conversation items on both peers.

Delay starts at the durable response event and ends at its first derived memory event on the same origin. It includes queueing and inference. It excludes peer propagation. Foreground times cover conversation creation and response generation. Percentiles use nearest rank. These are single passes with live hardware, variable generation times and different warm-up conditions. The figures describe this workload. No latency guarantee is implied.

## Reproduce

Use the [isolated two-peer setup](managed-memory-validation.md#reproduce). Install the same daemon version on both peers. Run the following commands separately while both models are ready. Keep the cluster otherwise idle.

```sh
python3 tests/memory_soak.py --burst --suffix 556
python3 tests/memory_soak.py --suffix 556
```

The burst prints extraction delays after convergence. The full run also checks retention after unrelated traffic, edits, private requests, forgetting and relearning. Use `python3 tests/memory_latency.py RUN_ID` to compute extraction delays from a completed full run. Use `--burst` for a burst run. Both commands read the same QA profile through `MINDCLUSTER_HOME`. They read replication events, which are pruned an hour after every peer has them by default, so set `event_keep_ms` on the QA peers above the length of the run.

For CPU coverage, run `ctest --test-dir build -R '^(extraction|managed|api)$' --output-on-failure`. The tests exercise host admission from two peers, interactive demand, in-flight deletion, duplicate facts, retries and restart recovery.
