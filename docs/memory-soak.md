# Sustained managed memory tests

16 December 2026 · two Linux ARM64 DGX Sparks · independent GPT-OSS-120B replicas · native SGLang 1.0.0 · four concurrent clients

## Results

The final pass returned the expected answer on all 140 graded probes, including all 40 checks of corrected preferences. Three runs covered 600 saved conversations, 60 private requests and 60 distinct test users. Each pass used the same synthetic labels and prompts with fresh identities.

| Measure | Baseline | Self-contained facts and ordering | Final scope and selection changes |
|---|---:|---:|---:|
| Initial preference recalled | 18/20 | 20/20 | 20/20 |
| Correction stored globally | 20/20 | 19/20 | 20/20 |
| Immediate corrected answer after convergence | 2/20 | 19/20 | 20/20 |
| Corrected answer after unrelated task | 4/20 | 19/20 | 20/20 |
| Operator edit recalled | 20/20 | 20/20 | 20/20 |
| Private request returned UNKNOWN | 20/20 | 20/20 | 20/20 |
| After forgetting, returned UNKNOWN | 20/20 | 20/20 | 20/20 |
| Distinct replacement value recalled | 20/20 | 20/20 | 20/20 |
| Failed checks including scope | 36 | 3 | 0 |
| Total elapsed | 340.15 s | 392.43 s | 339.39 s |

The initial preference and chat-local fact were saved in their intended scopes in all three passes. The middle pass had one scope error and two stale answers for the affected user. Both peers returned identical conversation items and stored responses on all three passes. At the end, both SQLite integrity checks returned `ok` and the combined row digests matched for conversations, responses, items, memories, summaries, tombstones and replication events. No pending extraction or replication lag remained. The QA databases also contained earlier validation data.

### How soon a memory is ready

Extraction remains asynchronous. During the final initial burst the median foreground request took 1.47 seconds, including conversation creation. The median delay from response commit to the first extracted record was a further 22.46 seconds. A new chat during that interval can miss the fact. Monitor the originating peer's extraction count in **Cluster → Peer details** and inspect the specific record when immediate recall matters.

| Final pass, 20 samples per phase | Median | 95th percentile | Maximum |
|---|---:|---:|---:|
| Initial facts | 22.46 s | 39.05 s | 39.57 s |
| Corrections | 16.31 s | 24.87 s | 25.44 s |
| Replacement facts | 10.65 s | 16.67 s | 17.13 s |

Delays use the same origin's replication timestamps for the response and first derived memory, with nearest-rank percentiles. They exclude peer propagation. The stage drain figures in the JSON start after the last foreground request and include a stability check. The long-chat workload overlapped the baseline and final runs, and the capacity checks overlapped the middle pass. Treat timing differences as observations under varying load. The repeated prompts and one run per revision limit generalization.

## Where memory was lost

The baseline saved all 20 initial global preferences, but two were bare identifiers with no subject. The model answered UNKNOWN for those users. New extraction instructions request a self-contained statement and verbatim values. The first revision stored one future preference as a local note. The final instructions explicitly distinguish future changes from chat-only facts.

Every baseline user had both an old and a corrected value. The records reached the model without a clear statement of their order. The first query after correction returned 2 current answers, 8 stale answers and 10 unknowns. After the unrelated task it returned 4 current, 4 stale and 12 unknowns. The daemon now orders facts by the source turn's logical timestamp, so delayed extraction cannot reorder the user's changes. An operator edit has its own timestamp. The background text tells the model how to interpret conflicting preferences. Old values are still present and can be inspected or forgotten. The model still decides which statements conflict.

### Long conversation

Two runs of an 88-item inspection journal each triggered eight rolling updates. The summary covered 4, 15, 26, 37, 48, 59, 70 and 81 items. Three identifiers were introduced in separate batches of appended messages, outside the automatic extraction path. Each round checked that covered identifiers were absent from the remaining tail and saved memory. Both final answers recovered all three. Original items matched on both peers.

### Memory budget

A separate user had one manually saved varnish preference followed by increasing numbers of unrelated maintenance records. Each probe checked the exact memory references stored with its response as well as the answer.

| Newer records | Total selected | Prior selection | Revised selection |
|---:|---:|---|---|
| 0 | 1 | Correct | Correct |
| 40 | 41 | Correct | Correct |
| 120 | 102 | Target excluded, missed | Target included, correct |
| 240 | 102 | Target excluded, missed | Target included, correct |

The 8,192-byte text budget is unchanged. On overflow, the daemon reserves up to half for recent records and ranks the rest by distinct word overlap with the user's new input. It presents the selected records in recency order. This test uses shared vocabulary. A paraphrase with no overlapping terms may still miss.

## Test design

Each pass uses 20 fresh synthetic users. Each user creates ten saved conversations, alternating ingress between peers. One extra request per user checks private mode. Generation uses low reasoning effort, temperature zero and a 384-token output limit. Inference, automatic extraction and summary updates use the normal scheduler. All runs use the [two-peer QA configuration](managed-memory-validation.md), including its model revision and 1,600-byte compaction threshold.

Every phase waits for both extraction queues and both replication directions to drain before advancing. That separates eventual recall accuracy from the time it takes for a new memory to become available. The suite compares complete conversation item lists and stored response objects on both peers at the end. It counts requests returning an old label separately from those returning UNKNOWN. A successful HTTP response alone earns no recall credit.

1. State a durable preference alongside an unrelated chat-only fact. Check origin, content and scope, then ask for the preference in a new conversation.
2. Replace the preference using natural language. Ask for the current value immediately after convergence and again after an unrelated arithmetic task.
3. Edit a record and forget obsolete global records through management. Verify the edited value in a new conversation.
4. Use the same identity for a default stateless request or explicit `store: false`. Require UNKNOWN, no retrievable response on the ingress peer and unchanged replication cursors.
5. Forget the global preference and check that a fresh conversation returns UNKNOWN. Teach a distinct value and ask again.

## Reproduction

Use dedicated, paired test daemons. Follow the [live setup](managed-memory-validation.md#reproduce) through pairing, model deployment and the loopback tunnel. The soak expects both peers to expose extraction counts. `memory_latency.py` reads replication events, so set `event_keep_ms` on both peers above the length of the soak. Run each command separately from the repository root. Other writers can invalidate the private-mode check.

```sh
python3 tests/memory_soak.py --users 20 --clients 4 --suffix 556
python3 tests/memory_latency.py RUN_ID --users 20
python3 tests/memory_long.py
python3 tests/memory_capacity.py
```

Use the run ID from the first JSON line in place of `RUN_ID`. The suffix repeats the same test values under new identities. Omit it for randomized values. Output contains aggregate measurements and synthetic run IDs. The suite returns a nonzero exit code if an answer or extraction check fails, even when all infrastructure checks pass. The latency reader opens the local QA database read-only. Use the same `MINDCLUSTER_HOME` as the daemon.

The 20-user workload covers one specific preference pattern. Outcomes can vary with phrasing, model, load and runtime. These tests do not measure multilingual recall, synonym matching, long-term retention across model upgrades, physical deletion or performance under uninterrupted multi-day traffic.
