# Placement and learned performance

Request routing adapts automatically. A request for a downloaded model that isn't loaded [loads it](#loading-on-request), and can unload others for it. Deployment planning is advisory. A plan cannot start downloads, reserve devices, stop workers or change how an application addresses a model.

## Where a library model fits

Deploy asks this of every GPU, of 2, 4, 8 or 16 matching free GPUs on a machine, and of the same GPUs on 2, 4, 8 or 16 matching machines for models that can be split over them. The answer goes by the same rules as the launch, so a placement that Deploy shows as fitting isn't refused for memory a moment later unless something else took that memory in between.

- When the model has run on that kind of machine with the same settings, its measured memory is used. Otherwise it's an estimate from the checkpoint, and on unified memory at least what the [first launch check](operations.md#transfer-upgrade-and-recover) asks for. The page says which one it is.
- Each candidate in `mindcluster plan` has `fits`: `yes`, `maybe` when it's worth a try but the estimate is above what's free, or `no` with the reason in `errors` or `short`. `held_by` names the models on its GPUs, `remaining` is what that machine still has to download, and `startup_ms` is how long the last start took.
- A model [split across machines](operations.md#splitting-a-model-across-machines) has `members`, the machines in order with the one that takes the requests first. Its memory figures are for one machine, the one with the least room, and `fetches` is what each still has to download. Its measured memory is used once every one of those machines has run it. To check a choice of your own, add `members`, `gpus` and `pp` to the request, and read `selected`.
- Candidates come best first. One that fits always comes before one that may not. A split model stops when any of its machines does, so one machine that may fit comes before several that do.

## Compare layouts

For a built-in model, open **Deploy → More settings → Compare placements** and select a tested revision, or supply a full commit under **Model revision**. Choose concurrency, prefix sharing and the performance goal. The desktop shows the recommended layout, host GPUs, per-host memory budgets and any workers that would need to stop. Run the comparison again after changing the cluster. A worker with observations has a **Learned performance** section on its model's page.

The CLI and desktop use the same private management operations. These are examples for the tested Spark configurations.

```sh
mindcluster profiles
mindcluster plan '{"profile":"qwen3-small","revision":"c1899de289a04d12100db370d81485cdf75e47ca","clients":8,"shared_prefix":false}'
mindcluster plan '{"profile":"qwen3-small","revision":"c1899de289a04d12100db370d81485cdf75e47ca","clients":8,"shared_prefix":true}'
mindcluster plan '{"profile":"gpt-oss","revision":"b5c939de8f754692c1647ca79fbf85e8c1e70f8a","clients":4,"goal":"throughput"}'
```

On two idle GB10 hosts with active RDMA and the matching CUDA and SGLang versions, the initial recommendations are two replicas, tensor parallelism and tensor parallelism respectively. The [GPT-OSS validation](gpt-oss-validation.md) compared TP2 with one GPU. The throughput of two independent GPT-OSS replicas is still unknown.

- `clients` defaults to 1. Use `goal: "latency"` for time to first visible text or `"throughput"` for aggregate rate. Use `long_prompt: true` for requests with at least 32 KiB of serialized input. `sglang_version` defaults to the one new deployments on this machine use.
- The planner enumerates one GPU on a host, independent replicas on two matching hosts, and two-host tensor and pipeline parallelism. A group requires matching GPU indices. Manual deployment still supports other GPU layouts.
- Inspect `options` for memory rejections and unmeasured configurations. A null recommendation means no eligible option was found. An unmeasured deployment can still be provisioned manually. Benchmark rates apply only to the recorded model revision, hardware, runtime, layout, short workload and tested client count. Shared-prefix benchmarks apply to requests with a reusable prefix in the same cache scope.
- Use the [deployment commands](operations.md) after reviewing a plan. Independent replicas need the same model alias. For a group, put rank zero first, set the rendezvous address and use `pp` of 1 for tensor or 2 for pipeline parallelism. The owning host checks reservations and measured memory again. Plans use recent heartbeat data and do not guarantee capacity.

## How learning works

`profiles/benchmarks.json` holds the initial measurements. Each pair contains aggregate tokens per second in the indicated unit and median milliseconds to first visible text. Qwen3 0.6B used five trials of roughly 2,048 input tokens and a 96-token cap. GPT-OSS used closed-loop 160-token streams for two minutes. Peak memory budgets use above-idle samples rounded up per host, including the larger rank of a distributed launch. The GB10 profiles reserve an additional 10% or 1 GiB, whichever is larger.

The daemon maintains up to 64 local profiles in `performance.json` in its private data directory. It replaces the file atomically during periodic probing and on orderly shutdown. A crash can lose the last interval. `mindcluster profiles` exposes the catalog, records and a storage error flag. Peers exchange current worker statistics through authenticated heartbeats and request deployment histories on demand. These observations remain local to their source host.

A profile distinguishes the model and resolved revision, GPU name, host architecture, unified memory, runtime version, CUDA version, host count, tensor and pipeline widths and active RDMA presence for groups. External workers without a model profile use a hash of the endpoint and alias. Simulated workers are excluded. No prompts, outputs, cache fingerprints, keys or user identities are saved in the observation file.

- Successful requests update rolling averages with 20% weight on the newest sample. Short and long inputs each have separate buckets for 1, 2–4 and 5+ active requests. A first visible text delta contributes TTFT. Missing token usage or cache counts stay unknown. Visible UTF-8 bytes per second are tracked separately.
- Live routing excludes unhealthy, incomplete, schema-incompatible and full workers. It uses current load, free memory, failure history and transient scoped prefix affinity. Replacing a worker invalidates its cache hints. After three samples, relative latency and throughput contribute a bounded penalty, reaching full confidence at eight samples. The peer that receives a request chooses the worker itself, from heartbeat data at most about a quarter second old and its own requests still in flight, without asking the coordinator. Hosts enforce the actual leases.
- Plans use measured startup cost, memory and failure history. Estimated aggregate throughput multiplies per-request rates by the expected load and assumes balanced independent replicas. These are estimates. Local rates or TTFT start contributing after three observations and replace matching benchmarks at 16. When Harmony reports no tokens, relative visible byte rates can update throughput rankings once all eligible benchmark candidates have comparable samples. No fixed conversion from bytes to tokens is assumed. Scores are for ordering options within one query.
- Memory is the sampled change in available unified RAM or discrete VRAM during launch. Sampling can miss transient peaks or include other processes. Member ranks wait for the group leader to become ready before finalizing the estimate. The larger of the learned peak and measured baseline determines the budget. Unknown memory blocks a recommendation. The planner favors options that need fewer evictions.

## Loading on request

When a request names a model that is downloaded and not loaded, which `GET /v1/models` calls `deprecated`, the machine that takes the request chooses where to load it:

1. Only online machines that have the model count: with a deployment of it that nobody stopped by hand, or with its card, adapters and draft downloaded and the SGLang it needs installed. Nothing is downloaded for a request.
2. A machine with room for it comes first. The model needs its measured memory if it ran there before, or else the estimate that a first launch goes by.
3. If no machine has room, models are unloaded, the least recently used first. Whatever is on the GPU or the port it needs has to go. On shared memory, other models follow only while they add memory that is still missing, counted at 90% of what was measured, and one that turns out not to be needed stays. Between machines, the one whose models went unused the longest gives way.
4. If unloading everything that may be unloaded still wouldn't make room, nothing is unloaded and the request fails.

The chosen machine checks this again with its own current state, unloads, waits until the memory shows as free, and starts the model. A stopped deployment starts with its own settings. A card without a deployment is deployed under its own name on one GPU, with the settings Deploy suggests. The unloaded models keep their files, and the next request for one loads it again.

These are never unloaded for a request: a [pinned](#eviction) model, one that answers a request or did in the last 60 seconds, a part of a split model, a video model, an external server, and a replica that its scaling policy needs for its minimum. `evict_idle_ms` in a machine's configuration sets another time than 60 seconds.

| Reply | Meaning |
| --- | --- |
| 503 `model_loading` | It's loading. Retry after the seconds in `Retry-After`. |
| 503 `no_capacity` with `Retry-After` | The models in its place are in use, or the machine is busy with another change. |
| 503 `no_capacity` without it | The models in its place are pinned or can't be unloaded for a request, or there isn't enough memory. |
| 503 `unavailable` | It didn't start, and its page in Models says why, or someone stopped it by hand. |
| 404 `model_not_found` | It isn't downloaded, or no machine can load it for a request. |

A model whose start fails is `retired` until you start or deploy it again, so that requests for it don't keep unloading others. One that only ended because its machine or daemon restarted isn't: the next request loads it. A model split across machines, and one bigger than a machine's memory, can't be loaded by a request. Deploy those yourself. A due agent routine loads its model too, and waits for it.

**A model that you stop by hand stays off** until someone starts or deploys it. **Stop** in the app counts, and so does `{"action":"stop"}` from the command line, **Dismiss** on a failed model, and stopping one to make room for a deployment. Until then it's `retired` with the availability `stopped`, requests for it get `unavailable`, and no other machine loads it from its library or starts a copy that was off by then. Copies that were still running go on answering, and one of those can load again after it's unloaded. To keep a model off that was unloaded for another one, press **Keep off** beside its deployment. Two things still start a stopped model: an enabled scaling policy that has it enrolled, and a request, if it was stopped before its machine ran MindCluster 0.6.1, which has no record of who stopped it.

To keep requests from loading or unloading anything on a machine, set `"load_on_request": false` in its configuration and restart its daemon. Its models that aren't loaded are then `retired`. Every peer that should load models for requests needs MindCluster 0.6.1 or later.

## Eviction

Set `"pinned":true` when deploying, or tick **Never unload this one to make room for another** in Deploy, to exclude a worker from eviction. An unpinned, managed standalone worker must be ready and idle for at least 60 seconds, or the machine's `evict_idle_ms`. The planner considers idle time, measured startup cost and a conservative 90% of measured resident memory as reclaimable. It never proposes removing a group rank, an external server or a worker serving a request.

An `evict_first` placement includes the worker ID, node and lease epoch. To release it explicitly, substitute those values in the following command.

```sh
mindcluster worker '{"action":"evict","node":"NODE_ID","id":"WORKER_ID","lease_epoch":"EPOCH_FROM_PLAN"}'
```

The host rechecks eligibility under its admission lock and blocks new requests before stopping the worker. A new lease, restart or deployment invalidates the old epoch. A conflict returns HTTP 409. Wait for `stopped` and fresh hardware counters, then plan again. Eviction retains the model files. Explicit administrative drain and stop remain available for planned maintenance.

For a full timed regression, set `MC_TEST_IDLE_EVICTION=1` when running CTest. The normal suite covers eligibility boundaries without a one-minute delay.
