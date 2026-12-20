# GPT-OSS-120B on two DGX Sparks

16 December 2026 · Linux ARM64 · one NVIDIA GB10 per host · native SGLang 1.0.0, CUDA 13.0, FlashInfer MXFP4, Triton attention, RadixAttention enabled

For this four-client workload, use tensor parallelism when both Sparks are available and latency matters. Splitting the model across two hosts raised aggregate visible output by **71%** and reduced median time to first visible text by **45%**. One Spark also served the model within its unified memory budget. A two-rank deployment depends on both hosts. This comparison does not establish whether TP2 outperforms two independent 120B replicas.

## Sustained generation

| Measurement | Node1 alone | Two hosts, TP2 / PP1 |
|---|---:|---:|
| Measured wall time including drain | 121.62 s | 121.88 s |
| Streams reaching the token cap | 68 | 116 |
| Errors during the measured run | 0 | 0 |
| Visible tokens | 9,286 | 15,950 |
| Aggregate visible tokens per second | 76.35 | 130.86 |
| Median time to first visible text | 1.147 s | 0.627 s |
| 95th percentile | 2.060 s | 1.099 s |
| SGLang weight allocation on rank zero | 83.70 GiB | 42.49 GiB |
| Rank-zero KV allocation | 9.11 GiB | 4.56 GiB |
| Sampled host memory in use on Node1 | 99.3 GiB | 62.5 GiB |
| Sampled host memory in use on Node2 | — | 59.4 GiB |
| Node1 RDMA transmit / receive | 0 / 0 Gb/s | 1.62 / 1.62 Gb/s |

Four closed-loop clients used Node1's stateless streaming Responses endpoint for 120 seconds plus drain, with separate user identities, a repeated prefix, 1,171 user tokens, low reasoning effort, temperature zero and 160 output tokens per request. Each client issued 17 requests on one host and 29 on TP2. Long answers deliberately ended with `incomplete`. Separate short prompts and retrieval checks required a completed answer. This was one short sustained run per configuration after warm-up. The single worker had a longer warm-up because its first run exposed missing usage data.

SGLang returned zero usage on Harmony streams. The benchmark re-encoded concatenated visible text using the pinned tokenizer. It excludes hidden reasoning and protocol tokens. Server token throughput and cache hit rate remain unmeasured. TTFT measures from client send to the first visible text delta.

Host memory is peak sampled `MemTotal - MemAvailable`, including unrelated host activity. Node1 samples span the last 97 seconds of the single run and 120 seconds of TP2. Node2 was sampled every five seconds. RDMA rates use deltas of the active port counters on Node1 over those same samples. Both ranks logged NCCL initialization with NET/IB. The counters are host-wide.

## Practical context

| User tokens | Single, seconds to answer | TP2, seconds to answer |
|---:|---:|---:|
| 8,030 | 2.36 | 1.55 |
| 32,030 | 10.09 | 6.21 |
| 64,030 | 25.32 | 15.22 |
| 96,030 | 48.25 | 27.52 |
| 130,030 | 79.22 | 44.38 |

Each case used a fresh user and requested a code placed near the start of a repeated filler sequence. Both setups recovered the correct code at all five sizes. Single-worker requests above 32K were rerun with pauses after a health probe temporarily made the server unavailable. After the daemon fix, consecutive 32K, 64K and 8K requests succeeded without pauses. The TP2 sweep ran continuously using the fix.

The model rejected a separate input of 131,201 tokens including formatting against its 131,072-token window. Reserve space for the template, instructions, tools, reasoning and answer. For an interactive target around 15 seconds on this synthetic task, start with 32K on a single host or about 64K on TP2. The 130K probe used one request with a short answer. Long-context concurrency and complex-document accuracy remain untested.

## Provisioning and operation

The checkpoint was `openai/gpt-oss-120b` at `b5c939de8f754692c1647ca79fbf85e8c1e70f8a`. Both peers verified the same 22-file, 65,276,839,171-byte Transformers snapshot with 15 safetensors shards. The QA aliases share immutable weight files by hard link on each host. No GGUF files were used or modified.

The initial mapped load exhausted system RAM. Serial, non-mapped loading and a capped KV pool allowed single-host serving. Cold kernel compilation also consumed substantial RAM, so provisioning now builds the SM121 MoE kernel before loading the weights. Keep CUDA paths consistent to reuse the build. A cold rank missed the original ten-minute rendezvous. The distributed timeout now follows the startup budget, tested at 1,800 seconds with warm kernels. See the [operations guide](operations.md#gpt-oss-120b-on-dgx-spark) for the launch and test commands.

## Failure and recovery

A graceful termination request on rank one waited for rank zero. The test then terminated only the verified rank-one SGLang process group while idle, leaving the daemons and network running. Node1 observed rank one failed after 3.2 seconds. A new Responses request returned HTTP 503 with code `unavailable`. Both ranks were marked failed at 8.3 seconds, with no remaining GPU compute processes. This measures group loss between requests. It does not test replay of a partially delivered stream.

An operator-initiated group redeploy reused the verified local snapshot on each host. Both ranks became ready 192.4 seconds after the command. The first correct streamed answer finished at 193.4 seconds. The recovered service then handled 20 capped streams across four clients in 20.63 seconds with zero errors and 133.88 visible tokens/s. There was no automatic failover or automatic group restart.

Both QA deployments and test daemons were stopped after validation. The GPUs showed no remaining compute processes. The verified weights and compiled kernels were retained. All nine non-GPU CTest suites passed.

## Stable package set

19 December 2026 · one DGX Spark · same checkpoint, profile and procedure as the single-host run above

SGLang 1.0.0's lock now holds stable releases only. It differs from the set above in six packages. einops 0.8.2, lxml 6.2.1, safetensors 0.8.0, sympy 1.14.0 and mpmath 1.3.0 replace prereleases and their dependency. nvidia-cuda-nvcc 13.5.37 replaces 13.5.79, which PyPI yanked because its commands shadow the system CUDA Toolkit. Both sets were installed through the daemon's native provisioning and served by the same daemon build on the same day. The runs alternated: stable, previous, previous, stable. Each had a 30-second warm-up first.

| Measurement | Previous set, two runs | Stable set, two runs |
|---|---:|---:|
| Aggregate visible tokens per second | 84.61 / 85.63 | 93.23 / 98.02 |
| Streams reaching the token cap | 76 / 76 | 84 / 88 |
| Mean visible tokens per stream | 137.7 / 136.7 | 137.5 / 137.4 |
| Mean time from first visible text to the end | 5.43 / 5.26 s | 4.84 / 4.60 s |
| Median time to first visible text | 1.027 / 1.027 s | 1.007 / 0.962 s |
| 95th percentile | 1.627 / 1.869 s | 1.674 / 1.592 s |
| Errors | 0 / 0 | 0 / 0 |
| Peak sampled host memory in use, first run | 103.2 GiB | 103.0 GiB |

| User tokens | Previous set, seconds to answer | Stable set, seconds to answer |
|---:|---:|---:|
| 8,030 | 2.24 | 2.34 |
| 32,030 | 9.44 | 9.89 |
| 64,030 | 23.65 | 24.60 |
| 96,030 | 44.57 | 44.53 |
| 130,030 | 71.75 | 72.11 |

Both sets answered the smoke prompt and recovered the code at all five context sizes, run one after another. Prefill matched within 5%. Answers had the same length, but the stable set finished them 10 to 13% sooner in every run. Which of the six packages accounts for that was not isolated. Both sets exceed the 76.35 tokens/s of 16 December, which used an earlier daemon. Memory peaks span the measured run and about a minute after it.

Both environments compiled the MoE kernel with the system CUDA 13.0 `nvcc`. The stable environment has no `nvcc` or `ptxas` of its own. FlashInfer's build records the environment's path, so each new environment compiled the kernel again, in 11 to 12 minutes with four jobs.

The daemons ran with `FLASHINFER_WORKSPACE_BASE` set, as the 16 December daemons did. Without it, provisioning built the kernel in `~/.cache/flashinfer`, but SGLang 1.0.0 loads it from `~/.cache/sglang/.cache/flashinfer`. The first deployment on a fresh cache therefore compiled the kernel a second time during startup and failed when its 1,800-second budget ran out. With the daemon restarted with the variable set, the redeployed worker became ready in 350 seconds. All workers and daemons were stopped afterwards, and no GPU compute processes remained.

Provisioning now imports SGLang before it builds the kernel, as the server does, so the kernel goes into SGLang's cache. On 20 December a daemon with an empty home directory and no `FLASHINFER_WORKSPACE_BASE` deployed GPT-OSS-120B from a copy of an environment that matches the previous set exactly. The kernel build took 11 minutes 53 seconds and went into `~/.cache/sglang/.cache/flashinfer`. The server loaded it without rebuilding it, compiled four small FlashInfer modules in about 2 minutes, and became ready about 5 minutes after it started, 18 minutes after the deployment request. The smoke prompt and the 8K and 32K context checks answered correctly in 0.79, 2.38 and 9.82 seconds. `~/.cache/flashinfer` was never created.
