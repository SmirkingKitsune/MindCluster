# Live GPU validation for model cards

Run these checks on an isolated QA daemon before qualifying a runtime and checkpoint combination. Use a dedicated application key, public test prompts and synthetic or consented audio. Keep the deployment fixed while measuring. Disable auto-scaling for the comparison and test it separately at the end.

## Initial smoke tests on December 18, 2026

The initial smoke run used one NVIDIA GB10, driver 580.196.07, CUDA 13.0, native SGLang 1.0.0 and cached Qwen3 0.6B at `c1899de289a04d12100db370d81485cdf75e47ca`. Temporary card deployments used the memory preset. These runs exercised local caches and the gateway. Hub transfer, trained checkpoint quality and speed comparisons remain open.

| Check | Observed | Still open |
| --- | --- | --- |
| Baseline and scaling | The schema-enabled Qwen3 GPU suite passed. The GB10 worker unloaded after ten idle seconds, stayed stopped for another three seconds, woke for a new request and served inference. Topology and sampled throughput were present. | Repeat on discrete GPUs and physical multi-peer deployments. |
| Forced Transformers and online FP8 | Each reported its requested setting in server info and returned the expected word through Chat Completions and Responses. | Automatic fallback and all pre-quantized checkpoints. |
| STANDALONE diagnostic | Target and draft used the same weights. The first longer trial returned HTTP 503. Two fresh launches each completed four longer Responses requests. The card reported 0.992 acceptance and 3.975 mean length. A separate 128-token native probe reported 1.0 and 4.0. | Investigate the intermittent 503 under repeated cold starts. Test distinct target and draft pairs before making performance claims. |
| Multi-LoRA routing | Synthetic rank-eight output-projection adapters used zero and perturbed weights. Responses originally ignored the selection. After the native compatibility fix, both routes distinguished the adapters, the default was restored and concurrent Responses streams stayed distinct. The perturbed output reached the generation limit. | Trained adapters and Docker remain unqualified. A separate synthetic value-projection-only fixture crashed the scheduler on the first chat request with a fused-module mapping error. Retain this as a negative case. |
| Omni | The recording-worker suite checked gateway WAV transfer and multipart transcription. | The live ASR result is recorded below. |

Restart native LoRA workers after updating MindCluster. Every native SGLang release starts LoRA cards through the compatibility entry point, which binds the registered adapter to each Responses request inside the worker process. It patches a private SGLang generation method, so it first checks that the release's Responses code has the shape verified for 1.0.0, and stops the worker with an error naming the difference otherwise. It keeps an adapter SGLang selected itself. Recheck the upstream behavior before relying on another runtime version. On 1.0.0 and its post releases, preflight and launch reject, for any base model, attention target lists missing either `q_proj` or `v_proj`, because SGLang 1.0.0 fuses every model’s query, key and value adapter weights. They also reject DoRA adapters, adapters with `modules_to_save` and target modules given as a pattern.

## Cross-host results

The tests used two ARM64 NVIDIA GB10 systems (Node1 and Node2) and an x86-64 RTX 2000E Ada with 16 GiB of VRAM (discrete GPU). External workers exercise gateway routing only. Managed workers also exercise the deployment lifecycle.

| Host and test | Result |
| --- | --- |
| Node2, managed Qwen3 0.6B BF16 | Chat Completions, Responses and the GPU SDK suite passed. The SDK covered streaming, cache reuse and user isolation, JSON Schema, function result replay and 16 requests at concurrency four. |
| Discrete GPU, external Qwen3 0.6B BF16 | Chat Completions and Responses passed through the gateway and a loopback SSH tunnel. The worker used SGLang 1.0.0, Torch 2.14.1 with CUDA 13.0, eager execution, Triton attention and PyTorch sampling. An isolated compiler, Ninja and the CUDA wheel libraries supplied the JIT dependencies. Managed deployment on the discrete GPU remains untested. |
| Discrete GPU, external Qwen3 0.6B GPTQ INT4 | Passed Chat Completions and Responses through the same gateway path with `vllm/Qwen3-0.6B-GPTQ-Int4` at `c992f7354effaed77435f2649497789615e650da`. The worker loaded four-bit weights and selected Marlin. The first 120-second readiness deadline expired during JIT compilation. The retry completed with a longer window. |
| Node1, managed Qwen3 0.6B FP8 | Passed both gateway probes with a published pre-quantized checkpoint at `e5be08033360965ceca7b0ffd72d521a51331ce0`. The worker reported `fp8`. |
| Node2, managed Qwen3 0.6B Q8 GGUF | Passed both gateway probes with `Qwen3-0.6B-Q8_0.gguf` at `23749fefcc72300e3a2ad315e1317431b06b590a` and the pinned upstream tokenizer. Split GGUF remains unqualified. |
| Node1 and Node2, Qwen3 0.6B AWQ | Node1's first launch rejected BF16 activations. Node2 passed both gateway probes after MindCluster started passing FP16 for explicit AWQ cards. The test used `Orion-zhen/Qwen3-0.6B-AWQ` at `9f607bee5fca19cba0bd2b383ba804c89385ea18`. |
| Node1, direct SGLang launch, Qwen3 0.6B AWQ and GPTQ kernels | SGLang 1.0.0 ran with the flags and environment that MindCluster's native launcher builds, without a daemon or gateway. It used the same AWQ and GPTQ revisions. For the AWQ card, the original flags forced the older AWQ kernel with FP16 and decoded 146 tokens/s from a single stream. The new flags let SGLang choose `awq_marlin` with BF16: 247 tokens/s. A GPTQ card, and Auto with the GPTQ checkpoint, both chose `gptq_marlin` with BF16: 248 tokens/s. All four returned `Paris`. The first `awq_marlin` launch took 154 s to become ready while its kernels compiled. |
| Node1, direct SGLang launch, Qwen3-8B with synthetic adapters | SGLang 1.0.0 ran through MindCluster's LoRA entry point with the native launcher's environment, without a daemon or gateway. It used the Qwen3-8B checkpoint from the local cache and random rank-eight adapters. An adapter on `q_proj` and `v_proj` loaded and changed the output. A `v_proj`-only adapter started and answered base requests, then the first request that used it stopped the worker with a fused-module mapping error. A `q_proj`-only adapter failed to load, so the server never started. MindCluster now refuses both before download. |
| Node1, managed Qwen3-ASR 1.7B | Omni 0.3.0 deployed the cached checkpoint. Multipart transcription matched all 13 words in a synthetic WAV, and the stage stopped cleanly. The ARM64 installation required a user-space OpenFst 1.8.3 prefix for Pynini 2.1.6.post1. Cold startup took 194 seconds. The default ASR policy allocated about 95 GiB after setting up its cache, so budget for measured runtime use as well as checkpoint size. |
| Node1, managed Qwen3-Omni Thinking | Passed with the cached checkpoint in Thinker mode. Chat Completions received an inline synthetic WAV and returned `cars` as the subject of the spoken question. Startup took 488 seconds. All six stages stopped cleanly. Speech output requires a separate validation run. |
| GB10, managed Gemma 3 4B with images | On 21 December, `unsloth/gemma-3-4b-it` at `bf46152c47f5dd20b896357cb51abc4c03b8ee8c`, an ungated copy, deployed as a text generation card with the memory preset and native SGLang 1.0.0 installed from its lock. The worker recorded `vision`, launched with `--enable-multimodal`, and SGLang reported `has_image_understanding`. A synthetic red PNG sent through the gateway's Chat Completions returned `Red` with 256 image tokens, and a text question returned `Paris`. The same flags without `--enable-multimodal` reported no image understanding and refused the image with HTTP 400. With images on, SGLang turns off prefill CUDA graphs. On a short text prompt, time to first token (57 ms) and decoding (20.8 tokens/s) were the same in both launches. Restarting the worker detected `vision` again. |
| GB10, managed MiniMax Music 3 | On 21 December, `MiniMaxAI/MiniMax-Music3` at `1b525ccb685ae809f33027c51c351eeb5833cf72` deployed as a text-to-speech card on SGLang-Omni 0.3.0, and the worker marked it as music. Compose's requests returned 32 kHz stereo WAV. A 54-second song took about 319 seconds, and a second request with the same seed, style and lyrics returned identical bytes. A 146.6-second song took 882 seconds, past the 10-minute limit that had cut it off before music models got an hour. |
| GB10, managed Fish Audio Drama 3 | On 21 December, `fishaudio/drama-3` at `78e5ab79e49aa9a25abe8799eff2c4d73a1c3216` deployed as a text-to-speech card on SGLang-Omni 0.3.0 with its `fishaudio` extra, loading the DAC codec its checkpoint ships. A speech request in the default voice returned 2 seconds of 44.1 kHz mono WAV. The model names no voices and refuses other voice names, so Speak offers none for it. |
| GB10, managed FLUX.2 Klein 4B | On 23 December, `black-forest-labs/FLUX.2-klein-4B` at `e7b7dc27f91deacad38e78976d1f2b499d76a294` deployed as an image card on native SGLang Diffusion 1.0.0. The worker reported the `TI2I` task with 4 steps and guidance 1, so the model appears in both Create and Edit. Through the gateway, four 1024 × 1024 images took 10.2 seconds and four 1360 × 768 images 10.4. An edit of one 1360 × 768 image took 5.7 seconds and kept its size. With a second, square image it took 9.4 seconds and came back square, because SGLang follows the last image's shape, so Edit now asks for the first image's size when it sends references. Replies were JPEG, without the worker's file paths. |
| GB10, managed Qwen Image Edit 2511 | On 23 December, `Qwen/Qwen-Image-Edit-2511` at `6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9` deployed as an image card on native SGLang Diffusion 1.0.0 and loaded in about 2 minutes. SGLang's warmup failed until the worker's key check let its own `/liveness` request through without a key. The worker reported `I2I` only, with 40 steps and guidance 4, so the model appears in Edit and not Create. An edit of one 1360 × 768 image took 232 seconds, about 5.7 seconds a step. With two reference images, steps took about 15 seconds and the edit 628 seconds. Four images from one edit are made one after another, about 4 minutes each. Both went past the 10-minute limit images had then, so image requests now get an hour. |

The 0.3.0 default Qwen3-Omni speech topology placed the Talker on a second GPU, which blocked the initial Thinking launch. MindCluster now selects the upstream text-output pipeline when the checkpoint explicitly sets `enable_audio_output: false`. It continues to accept multimodal chat input through the gateway. The [Qwen3-Omni cookbook](https://sgl-project.github.io/sglang-omni/cookbook/qwen3_omni.html) documents the Thinker pipeline and the separate speech topologies.

## Entry checks

1. Build the daemon, run the non-GPU suites and run the desktop TypeScript check. Follow [Live acceptance](operations.md#live-acceptance) with the schema-enabled Qwen3 profile as a control. Model cards have a different capability set.
2. Start on one idle GB10. Repeat the supported combinations on a discrete x86-64 CUDA GPU. Qualify Docker separately from native deployments. Use native workers for Omni. Record driver, GPU and compute capability, CUDA, runtime version, package hash or image digest, MindCluster revision or build hash and free memory. Record shared host memory on GB10.
3. Pin every repository revision, including adapters, tokenizer and draft. Save the resolved card, preflight budget, context, concurrency, GPU IDs and actual selected backend. Confirm free disk, license and access before downloading. Start with the memory preset. Do one cold download, then a restart from verified local files with the Hub offline.
4. Require readiness and actual inference. Check the local worker's `/server_info` and startup log for the loaded implementation, quantization, adapters and draft. A requested flag alone cannot confirm the selected kernel or automatic fallback. Use worker-specific diagnostics for Omni. Keep keys, signed URLs, private audio and raw prompts out of the report.

## Test matrix

| Priority | Case | Positive evidence | Negative or comparison case |
| --- | --- | --- | --- |
| 1 | Quantized checkpoints | Run separate **pre-quantized** FP8, INT4, AWQ, GPTQ and experimental GGUF cards. Verify checkpoint metadata, actual loader, generation, peak memory and cached restart. Pin a separate tokenizer for GGUF. | Compare with the same base revision in full precision on identical prompts. Reject a false INT4 declaration, missing GGUF file or incompatible GPU. Record online FP8 conversion separately. |
| 1 | Multi-LoRA | Attach two trained adapters for one base revision. Choose a prompt with distinct known answers. Verify default A, explicit A, B, then default A on Chat Completions and Responses. Repeat concurrently, through an alias, with streaming and after restart. | Reverse the default. Reject an unknown adapter and a per-layer rank over the cap. Any silent base-model response or cross-adapter output blocks release. |
| 1 | Speculative decoding | Start with target-only Qwen3 8B. Add the pinned EAGLE3 draft from the starter library, then a compatible SpecForge-trained draft with documented target and tokenizer. Verify accepted drafts on real requests, card metrics and greedy answer agreement. | Reject a mismatched draft or corrupted dependency. Measure against target-only with identical context and concurrency. Same-model STANDALONE is a diagnostic control only. |
| 1 | Transformers fallback | Run one checkpoint in native and forced Transformers modes. Separately choose an architecture supported by the pinned Transformers backend without a native SGLang implementation. Verify automatic selection from runtime evidence and compare with forced Transformers. | Force native for the fallback-only checkpoint and capture the failure. A generic auto setting or forced Transformers pass alone leaves automatic fallback unverified. |
| 1 | Omni audio | Deploy the pinned TTS and ASR starter cards in turn. Synthesize a known phrase with a supported voice, decode and listen to the WAV, and transcribe it. Also transcribe an independent reference clip. Repeat over a paired ingress. | Reject malformed uploads and unsupported voices. Verify recovery after a failed request. Check a longer clip and simultaneous clients. |
| 2 | Full Omni pipeline | Deploy the pinned Omni starter separately. Send inline WAV plus text to chat, check the answer depends on the clip, then exercise supported audio output. Verify all stages stop and restart together. | Compare two clips with identical prompts and different content. Record missing dependencies, unsupported routes and memory limits individually. |

## Run the probes

Run from the source tree. Use the actual gateway URL and deployed alias. Each invocation issues stateless requests and exits nonzero on a failed check. The script prints timings, hashes or metrics as JSON lines. Keep the command and exit status with the results. Use one output directory per run.

```sh
export MC_LIVE_URL=http://127.0.0.1:9091
export MC_LIVE_KEY_FILE="$MINDCLUSTER_HOME/app.key"
export MC_LIVE_MODEL=qa-target
python3 tests/card_live.py text
python3 tests/card_live.py draft
```

Run the draft command only with speculation enabled. It checks per-request acceptance from `/generate`. If the runtime omits these fields, capture independent evidence and mark the automated check unresolved. Compare with the card's Speculation tab during sustained decoding.

Replace the example adapter names, prompt and answers with the known fixture values. Run against the base alias with the first adapter configured as default.

```sh
python3 tests/card_live.py lora --default-adapter red --other-adapter green \
    --prompt "Return the fixture color." --expected red --other-expected green
```

For speech, choose a voice supported by the pinned checkpoint. The WAV must be a new file. On a single GPU, drain and stop TTS before starting ASR if needed. Use the same phrase for both commands. The short fixture requires an exact transcript after normalizing case and punctuation.

```sh
MC_LIVE_MODEL=qa-tts python3 tests/card_live.py tts --voice "$QA_VOICE" --wav sample.wav
MC_LIVE_MODEL=qa-asr python3 tests/card_live.py asr --wav sample.wav
```

## Release decision

- Run one warm-up and five measured rounds per configuration, at concurrency one and then up to four within the configured capacity. Use fixed prompts, output caps, seeds where supported and cache conditions. Record request count, errors, time to first visible token, end-to-end latency, output tokens/s, peak memory, startup time and disk bytes. For audio record duration, real-time factor and transcript errors. Include the raw samples and compare medians against the matched baseline. Report a speedup only if reproduced across runs.
- Exercise stop, start, rollback, a failed deployment and a peer disconnect. Verify a previously healthy deployment still serves after rollback. Re-enable scaling on the isolated replicas and verify idle unload, no unsolicited reload, first-request wake and active lease protection. Drain and stop test workers and confirm memory returns to baseline.
- Mark each combination **pass**, **fail**, **blocked** with reason, or **untested**. Require the intended backend, correct results, zero unexplained failures and clean recovery for a pass. Investigate any silent fallback, wrong adapter, missing stage, reproducible regression or process crash before recommending that combination. Track experimental GGUF separately. Preserve sanitized logs and the exact repro command for failures.
