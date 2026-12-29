# MindCluster

MindCluster runs an inference gateway on every peer in a small Linux inference cluster. Each peer can accept requests, serve SGLang workers, and maintain a replica of managed conversations and memories. A desktop installation includes the daemon. A server can run headless.

This is a development release. The CPU simulation, replication, desktop and recording-worker suites run without model downloads. A release on actual GPUs requires the [live checks](docs/operations.md#live-acceptance).

## Quick start

The Linux desktop archive includes `MindCluster`, `resources/bin/mindclusterd`, `resources/bin/mindcluster` and `install.sh`. Extract it as root, run `install.sh` as root, then run the app as your own user, from the applications menu or the folder. Releases have an archive for ARM64 machines, such as DGX Spark, and one for x86-64. On x86-64, write `x64` for `arm64` in the commands and folder names here. Machines of both kinds can share a cluster.

```sh
sudo tar -xzf MindCluster-linux-arm64.tar.gz -C /opt
sudo /opt/MindCluster-linux-arm64/install.sh
/opt/MindCluster-linux-arm64/MindCluster
```

To upgrade, open **Settings → Updates** and choose **Check for updates**, or run `/opt/MindCluster-linux-arm64/resources/bin/mindcluster update`. Either finds the newest release built for this machine, checks that it's signed with MindCluster's release key, asks for an administrator's password and installs it, keeping the old version as `MindCluster-linux-arm64.previous` until the next update. Settings then offers to restart the app and the daemon (see [Updates](docs/operations.md#updates)). Version 0.4.0 and earlier have no updater: quit the app from its top-bar icon, extract the new archive over the old folder and run `install.sh` again. If the daemon runs as a service (Settings → Start at boot), restart it with `systemctl --user restart mindclusterd` so it runs the new version. Daemons older than 0.4.0 can't reach their helpers once their binary is replaced, so the library reports "Unable to complete request" until they restart.

Electron's sandbox needs unprivileged user namespaces, which Ubuntu 24.04 allows only for programs with an AppArmor profile that permits them, or a `chrome-sandbox` helper owned by root with mode 4755. `install.sh` checks that no account but root can change the unpacked folder or the folders above it, gives `chrome-sandbox` that mode, and where AppArmor controls user namespaces installs `/etc/apparmor.d/mindcluster`. Like Ubuntu's profiles for Chromium-based browsers, the profile allows everything and only lets this copy of `MindCluster` create user namespaces. It also adds MindCluster and its icon to the applications menu with `/usr/local/share/applications/mindcluster.desktop`. The profile and the menu entry name the folder's path, so run `install.sh` again after moving the folder. `install.sh --check` reports what it would do without changing anything, and `sudo install.sh --remove` removes the profile and the menu entry before you delete the folder. If you extracted the archive as another user, extract it again with `sudo`.

The desktop starts a local daemon if necessary. To have it start at boot and keep serving with the app closed, turn on **Settings → Start at boot**, which runs it as a systemd user service (see [Start at boot](docs/operations.md#start-at-boot)). MindCluster also shows an icon in the top bar, which keeps running when you close the window (see [Top bar](docs/operations.md#top-bar)). Open **Models**, pick a model and choose **Deploy** to acquire weights. Use **Settings** to issue application keys and **Connect** for the addresses other apps need. No model downloads or host package changes happen at first launch.

**GPU deployments default to native SGLang with uv.** Each peer reuses a verified environment or installs an isolated release under its data directory. Docker remains optional. See [native provisioning](docs/operations.md#native-provisioning) for prerequisites, source builds, and rollback.

For CPU-only development, build the daemon and the optional QA client. On Ubuntu 24.04 the build dependencies are available through apt.

```sh
sudo apt-get install build-essential cmake libboost-dev libssl-dev libcurl4-openssl-dev libsqlite3-dev nlohmann-json3-dev python3 python3-venv curl
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 4
export MINDCLUSTER_HOME="$PWD/build/dev"
build/mindclusterd --fake
```

An ARM64 machine can also build for x86-64 (see [Build for x86-64](docs/operations.md#build-for-x86-64)).

In another terminal, use the same data directory.

```sh
export MINDCLUSTER_HOME="$PWD/build/dev"
build/mindcluster status
build/mindcluster --stream respond '{"model":"test-model","input":"Hello"}'
build/mindcluster --user alice request POST /v1/conversations '{}'
```

The simulator echoes text and supplies predictable tool and streaming events. It only runs when enabled. Omit `--fake` to start with an empty model catalog. The default data directory is `~/.local/share/mindcluster`. A directory belongs to exactly one peer. Never copy a live data directory to create another peer.

## Desktop development

Use Node 24 and pnpm 11. Build the daemon first. To connect to the development daemon, export the same `MINDCLUSTER_HOME` before launching Electron.

```sh
cd desktop
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

On Ubuntu 24.04, set the same owner and mode on `node_modules/electron/dist/chrome-sandbox` before `pnpm start` or `pnpm test`.

The renderer uses React and TypeScript. Its sandboxed preload exposes a small list of operations through the main process. Application and management keys stay in the main process except when an operator explicitly issues a new credential.

Home is a map of studios, such as Chat, Audio and Image, each with branches for the inputs it takes. Chat, Agents, the Audio studio and the Image studio's Create and Edit are built so far. Audio reads text aloud with a deployed text-to-speech or omni model, composes songs from lyrics and a style with a music model such as MiniMax Music 3, and transcribes audio files or microphone recordings with a speech recognition or omni model, through the gateway's `/v1/audio` routes. It plays what it makes in a waveform editor, with every take listed beside it. Image creates pictures from a prompt and changes them by instruction, with a deployed SGLang Diffusion model such as FLUX.2 Klein or Qwen Image Edit. It shows each one on a canvas you can zoom, framed at the size it will come back, with an edit and the image it changed side by side. See [Studios](docs/studios.md) for the roadmap: the endpoints and model families behind each branch, and what the gateway still needs.

## Model library

**Models** is one page. What's running is on top, with its memory, speed and requests. Below it is every model in the library, grouped by type: text, speech and sound, images and video, search and ranking, and drafts and adapters. Each tile draws the model's own files, larger ones as larger boxes, from what goes in to what comes out, and says whether they're downloaded, running or failed to start. The built-in Qwen3 and GPT-OSS models are there too. **Disk on this machine**, at the foot, shows what fills the disk and which files no model uses.

Those diagrams come from the checkpoints. Once a model is downloaded, MindCluster reads its safetensors headers, so the size of each part is exact: the language model, a vision or audio encoder, draft layers, a codec, a VAE. Before that, only file and folder sizes are known. Weights it doesn't recognize count as the main model.

**Add a model** searches Hugging Face, opens a pasted repository or link, or starts from a tested card. Search shows safetensors repositories first, since that's what SGLang loads; choose GGUF (experimental in SGLang) or any format, a task, and the order: most downloaded, trending, most liked, recently updated or newest. It reads the repository's task, architecture, context length, checkpoint size, gated status and GGUF files, suggests a family, draws the same diagram to pick the file from, marks the largest GGUF that fits, and pins the commit `main` points to unless you choose to follow the branch. For private or gated repositories, save a Hugging Face access token under **Settings → Hugging Face**. Hugging Face checks it before it's saved. It's kept in `huggingface.json` in the daemon's data folder, readable only by the daemon's account, and takes the place of the daemon's `HF_TOKEN` if it has one. Each peer that downloads needs its own. Cards are local to the managing peer. Deploy sends the selected card and its dependencies to one peer, where the worker records the resolved commits.

Language and vision-language models share one family, text generation (`llm`). Whether a model reads images comes from its checkpoint: a vision encoder (`vision_config`) in its `config.json`, the test SGLang itself uses. Add a model shows it as the card's input, and the worker records it as `vision` each time it starts, so the gateway sends images only to models that read them. SGLang leaves images off by default for some vision-language checkpoints, such as Gemma 3 and Llama 4, so MindCluster starts a model that reads images with `--enable-multimodal`. A GGUF loads without the vision tower in its `mmproj` file, so it reads text only, and its diagram marks that file as not loaded by SGLang. Cards saved with the earlier vision-language family (`vlm`) open as text generation cards and stay as they are in `cards.json` until you save them. Their workers keep taking images. A text generation worker deployed before this change records `vision` when it's next started.

MindCluster doesn't download or run Python code from a model's repository. Qwen4 checkpoints name such code for their tokenizer, chat format and image processor, so on a native runtime MindCluster starts them with the standard tokenizer and chat template they also carry, in `tokenizer-compat`, and the image processor built into Transformers. It puts these in a `tokenizer` folder beside the weights at each start and leaves the downloaded files as they are. Qwen4 needs SGLang 1.0.1. On a Docker runtime, the image must be able to load the model by itself.

Select a model to open it. Its buttons are the next step: pin, download, deploy or try it. **Files** is the diagram, full size. Pick a part to see what it does and its commit, choose another file or weight format, or pin one that follows a branch. **Add a draft model** and **Add an adapter** attach saved cards to a text model. Changes save as you make them and apply on the next deployment. **Performance** charts speed, first-token time and the GPU's memory over the last hour or day while the model runs, and lists observed gateway request metrics and the draft acceptance published by the selected SGLang worker. Every chart can be shown as a table. **Deployments** lists where the model runs. **Benchmark** runs a short stateless text benchmark on a selected ready worker, and the worker’s peer keeps the latest successful one for its matching deployment configuration. Redeploy older draft workers to enable metrics. Logs shows a bounded worker log, the last failed launch where available, and recent inference error statuses from the running daemon. Redeploy older Docker workers to enable bounded container logging.

Use **Download** on a pinned card to stage its weights before allocating a GPU. A model card downloads its own checkpoints: the model, and the tokenizer of a GGUF. Adapters and drafts download from their own cards or from their part of the model's diagram, and deploying downloads whatever is still missing, so an adapter that can't be downloaded never stops its model. The Models page shows disk space and each transfer's progress. Pause keeps those files for Resume. Cancel releases them. The daemon handles one managed download at a time and interrupted jobs can be resumed after restart. A checkpoint downloads the files SGLang loads. Where a repository has `model.safetensors.index.json`, that means only the top-level safetensors the index names, so a second copy of the weights, such as Mistral's `consolidated.safetensors`, is skipped and not counted in size or memory estimates. Image and video pipelines with `model_index.json` load each component from its own folder, so top-level copies of the whole model, such as FLUX.1's `flux1-schnell.safetensors` and `ae.safetensors`, are skipped too. Otherwise, image, video, speech and omni models keep every file, because their pipelines read their repositories their own way. A GGUF that llama.cpp's gguf-split divided into numbered files (`name-00001-of-00003.gguf`) is chosen by its first file and listed once. All of its files are downloaded, checked and joined into one file, because SGLang loads a GGUF from a single file. Joining needs the model's size again in free space while it runs, and the split files are removed afterwards. Weights are cached per checkpoint (the model, its tokenizer, draft and each adapter), keyed by repository, revision and selected files. Renaming a card or changing settings that select no files keeps its cache, cards that share a checkpoint share its files, and adding an adapter downloads only that adapter. Snapshots from older versions are split into checkpoints by renaming, without downloading again. **Disk on this machine → Downloaded files** lists each verified checkpoint, the models that use it and when it was last deployed, and can remove it. Removing one makes the cards it belongs to uncached. A model whose adapter or draft was removed stays downloaded and fetches that part again when it deploys. Deployed workers retain their own links. Direct deployment supports branch or tag input and retries partial transfers on the target peer. A machine copies what it lacks from another machine of the cluster that has it, when that's faster than Hugging Face (see [Copy weights between machines](docs/operations.md#copy-weights-between-machines)).

**Deploy** shows the model's files, a map of your machines and their GPUs, and a bar of the memory it takes on the one you pick. It starts on the GPU with the best fit, says why any other won't do, and checks again after each change. Choose a goal, how many requests to run at once, and the name apps will use. A text model too big for any one machine can be split across machines with the same GPU: Deploy suggests it when nothing else will do, and **Split the model across** under the map turns it on or off (see [Splitting a model](docs/operations.md#splitting-a-model-across-machines)). The runtime, its version, the port and the revision are under **More settings**. The figures are what the model really took the last time it ran on that kind of machine with the same settings, or an estimate of target, adapter, draft and KV-cache memory from the checkpoint. A launch goes by the same figures (see [Placement](docs/scheduling.md)). While it deploys, the diagram fills as the files arrive.

A GPU must hold the target checkpoint at its stored size to load it. Online FP8 halves the linear layers of a 16-bit checkpoint only after loading, so it lowers the running estimate but not that load requirement. A checkpoint already stored as FP8 counts at its stored size. Placements compare eligible GPUs across peers and use shared RAM on unified-memory hosts. The target daemon checks hardware and remaining disk requirements before loading the runtime or transferring weights. The presets set context and concurrency for text-generating cards and rank hardware for specialized pipelines. To compare results on the same model, keep the checkpoint revision fixed and verify throughput and latency with your workload.

- **Weights** default to checkpoint detection. FP8 selects SGLang's FP8 quantizer. AWQ lets SGLang choose its fast Marlin kernel when the GPU (compute capability 8.0 or newer) and the checkpoint allow it, and otherwise uses the older AWQ kernel with FP16 activations; placement warns when that happens. GPTQ always loads with Marlin, the only GPTQ kernel in SGLang's CUDA builds, so a GPTQ checkpoint that Marlin can't load (it needs 4- or 8-bit symmetric weights, a `desc_act` setting and a group size of -1, 32, 64 or 128) is refused before download. Placement also checks the GPUs' compute capability against the method SGLang will load the checkpoint with, read from the whole `config.json` (where vision-language models keep it) or ModelOpt's `hf_quant_config.json`. For example, ModelOpt FP8 needs 8.9, MXFP8 10.0, and NVFP4, MXFP4 and compressed-tensors 8.0; below 10.0, NVFP4 runs weight-only. INT4 checks the checkpoint's four-bit metadata and uses its declared loader. Before anything downloads, MindCluster reads the checkpoint's `config.json` and refuses a setting that can't load it: AWQ and GPTQ need a checkpoint quantized with that method, and FP8 needs an unquantized or FP8 checkpoint. Use Auto for any other pre-quantized checkpoint. Experimental GGUF takes one file and a separate tokenizer repository. The file list leaves out drafts and llama.cpp vision projectors (`mmproj-*`) kept beside the model's files, such as Unsloth's `MTP/` and `dflash/` folders and `dflash-*.gguf` files, and the card notes them. SGLang 1.0 can't load those GGUF drafts, and a card can't name one as its model. Automatic model selection allows SGLang's Transformers fallback for compatible architectures.
- **Multi-LoRA** uses saved LoRA cards. A LoRA card needs a PEFT adapter, an `adapter_config.json` beside its weights. Add a model refuses a repository without one, such as deltas meant to be merged into a model with the repository's own scripts. When a repository holds several adapters in folders, the card names the one it loads. Attach adapters to a text generation card, set the maximum rank or leave it automatic, and choose a default. The Chat studio and the Responses API accept `alias:adapter-id` to select another loaded adapter. Restart native LoRA workers after updating to pick up the Responses adapter fix. A native worker whose SGLang release differs from what the fix was written for stops with an error rather than serve the base model. Verify adapter selection separately on Docker. On native SGLang 1.0.0 and its post releases, an adapter is refused before download if it uses DoRA, saves full copies of modules (`modules_to_save`), gives its target modules as a pattern, or targets attention projections without both `q_proj` and `v_proj`. Placement warns when an adapter was trained on a different Hugging Face model than the card’s.
- **Speculative decoding** on a text generation card uses a draft card or a draft in the model's own repository. A draft card takes the algorithm that matches its checkpoint: EAGLE3, EAGLE, STANDALONE, DFLASH or DSPARK. SpecForge marks the training source, and a draft that is one of several in its repository names its folder. Drafts in the model's repository are MTP layers in its weights (SGLang's NEXTN, as in Qwen3.5, GLM-4.5 and DeepSeek checkpoints), a DSpark head in its weights, or a folder such as `dspark/` with a `config.json` of its own. Add a model and the draft part of a model's diagram list the ones the checkpoint has; a quantized copy whose weight index dropped the MTP layers doesn't offer them, and a GGUF loads without them. These download with the model. The target and draft must be compatible.
- **Runtime selection** uses native SGLang or Docker for standard cards. Omni and Diffusion use separate native package environments. Use **API** on the model's page to copy gateway requests for the deployed family. The Chat studio lists text generation workers. Tested cards pin repository revisions. Runtime versions, GPU support and pipeline-specific dependencies determine which checkpoints can launch.

Local operators can use `POST /admin/cards` to list, save, delete, resolve, download or remove cached bundles. Send the prior saved card as `previous` for edits and deletes. Send the resolved card as `card` with `profile: "card"` to `/admin/worker`. Use `POST /admin/huggingface` with `query` for search or `repo` and `revision` for inspection.

## Inference gateway

All public inference routes authenticate with the application key, as `Authorization: Bearer` or `x-api-key`. A reply's `X-MindCluster-Node` header names the machine that answered, except on `/v1/responses`, where one reply can take several steps on different machines. Use `GET /v1/models` to discover available model names, their `endpoints` and their [`lifecycle`](#which-models-can-be-used). Supply a model or alias to target its replicas. If exactly one ready model supports an endpoint and input modality, you can omit the model on the routes below. For `/v1/responses`, that means one chat model, or one that can produce JSON-schema output when the request asks for it. If none is ready but scaling would start exactly one stopped model for the request, that model is used. Otherwise the request returns 404 when no model qualifies, or 400 asking you to specify one. A request missing a required field returns 400 with `code` set to `missing_required_parameter` and the field in `param`. The gateway shares capacity across aliases and retries transient failures on another eligible replica before it sends response bytes.

| Capability | Endpoints |
| --- | --- |
| Text and vision | `POST /v1/responses` for managed text and images, `POST /v1/chat/completions` for text and vision, `POST /v1/completions` for text, `POST /generate` for native generation including diffusion language models |
| Retrieval and scoring | `POST /v1/embeddings`, `POST /v1/rerank`, `POST /v1/classify`, `POST /v1/score`, `POST /v1/decisions` |
| Image and video | `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/videos`, `GET /v1/videos`, `GET/DELETE /v1/videos/{id}`, `GET /v1/videos/{id}/content` |
| Audio | `POST /v1/audio/speech`, `POST /v1/audio/transcriptions` |
| Apps made for Claude | `POST /v1/messages` and `POST /v1/messages/count_tokens`, for text generation models (see [Use the Anthropic SDK](#use-the-anthropic-sdk)) |

For vision, send an inline base64 image in a chat message’s `image_url` part, or in an `input_image` part of a Responses user message (see [Images in saved chats](#images-in-saved-chats)). It goes to a model whose checkpoint reads images. Naming one that doesn't returns 400 with `Choose a vision-capable model`. Transcription accepts multipart file uploads. Image edits take a multipart form with up to 10 images as repeated `image` or `image[]` files. The gateway refuses a `mask`, which SGLang Diffusion can't use, and `url` fields, which would make the worker fetch a URL. Speech responses and streamed chat responses preserve the worker’s format. SGLang text generation uses a cache scope derived from the application key and user header. Generated and edited images use `b64_json`, and the gateway removes the worker's file paths and URLs from the reply. An image model's entry in `/v1/models` lists its pipeline's tasks under `image_options`: `T2I` models take generations, `I2I` models take edits and `TI2I` models take both. A text model's entry can have `chat_options`, which its worker reads from the chat template at launch: `thinking` (`never`, `always` or `switchable`), the `efforts` it takes, its `default`, whether it calls `tools`, and its `context` in tokens. Set `reasoning.effort` to one of the efforts, or to `none` to turn off thinking that is switchable. Video jobs keep their original worker and application/user scope. Poll, download or delete using the returned gateway ID and the same application key and user header. Video submission retries explicit capacity rejections. If the worker is replaced, its video jobs are unavailable.

List routes, such as conversation items and response input items, return 20 items newest first. Pass `limit` from 1 through 100, `order` as `asc` or `desc`, and an item ID as `after` or `before` to page. Paths and query values may be percent-encoded, so `GET /v1/models/qwen3%3Aadapter` finds the `qwen3:adapter` model. A path that encodes `/`, a malformed escape, or an invalid `limit` or `order` returns 400.

`metadata` on conversations and responses follows OpenAI's limits: an object of at most 16 keys of up to 64 characters, each with a string value of up to 512 characters. Other metadata returns 400 with `param` set to `metadata`. Updating a conversation's metadata replaces all of it.

In the card’s API section, save a model alias for a deployment or an adapter. Headless operators can use `mindcluster aliases` to list mappings or `mindcluster aliases '{"action":"set","alias":"assistant","target":"qwen3"}'` to create or retarget a mapping. Use `{"action":"delete","alias":"assistant"}` to remove it. Aliases replicate across upgraded peers. Upgrade all peers before using replicated aliases or video job routing. Redeploy existing Diffusion workers to configure video output storage. On an external worker configuration, set `family` to advertise its capabilities, set `vision` to `true` for a text generation worker that reads images, and optionally set `media_kind` to `image` or `video` for a Diffusion worker. `"family": "vlm"` from earlier configurations still means a text generation worker that reads images.

### Which models can be used

Each model in `GET /v1/models` has a `lifecycle`, with the values of Anthropic's Models API:

| `lifecycle` | Meaning here | A request for it |
| --- | --- | --- |
| `active` | Loaded and ready | Is answered |
| `deprecated` | Downloaded, and not loaded | Loads it first |
| `retired` | Broken, not downloaded, stopped by hand, or not loadable by a request | Fails |

The list has the active and deprecated models. To see retired ones, ask for them: `GET /v1/models?lifecycle[]=retired`. Repeat `lifecycle[]` for several values. `GET /v1/models/{model}` finds a model whatever its lifecycle. `availability` says more: `ready`, `loading`, `sleeping`, `stopped` by hand, `failed`, `not_downloaded`, `offline` when only offline machines have it, or `unavailable`. An app that waits for a model should wait for `active`, since a model is listed while it loads. In the Anthropic shape, `deprecated_at` and `retires_at` are always null, because models change state as they load and unload.

A request that names a deprecated model makes the cluster load it on the machine that suits best. If no machine has room, the least recently used models are unloaded for it, as described in [loading on request](docs/scheduling.md#loading-on-request). Loading usually takes minutes, so until it's done requests get HTTP 503 with `model_loading` and a `Retry-After` header. The desktop app and agents retry by themselves for up to 15 minutes.

### Connect an app

**Connect** in the desktop app shows where an app's requests go: the base URL for apps made for OpenAI (`http://127.0.0.1:9091/v1`) and for apps made for Claude (`http://127.0.0.1:9091`, with nothing after it), the routes each model has, and the machines that answer. **Test** sends a small real request to that address and says which machine answered and how long it took.

A **named endpoint** is an address of its own for one model, such as `http://127.0.0.1:9091/e/coding/v1`, or `http://127.0.0.1:9091/e/coding` for apps made for Claude. Whatever model name an app sends there, the endpoint's model answers, and `GET /v1/models` lists only that one, under the endpoint's name. Point the endpoint at another model, adapter or alias, and the apps that use it stay as they are. Names take lowercase letters, digits and hyphens. Endpoints replicate, so every peer serves them. Use **Connect** or the CLI:

```sh
mindcluster endpoints '{"action":"save","name":"coding","target":"qwen3"}'
mindcluster endpoints
mindcluster endpoints '{"action":"delete","name":"coding"}'
```

Only apps on this machine can use these addresses until you turn on **Connect → Apps on other machines** (see [Take requests from other machines](docs/operations.md#take-requests-from-other-machines)).

## Agents and automation

Open **Agents** from Home or the sidebar. Give an agent a model or alias, instructions, a reply token limit, and a memory mode. Conversation-only memory stays within that chat. Agent-wide memory is shared across that agent’s chats. Memory off keeps the transcript and disables memory recall and extraction. Each agent has a separate memory namespace.

An agent’s owning daemon runs its routines even when the desktop window is closed. Create a one-time run or set a repeat interval in minutes. You can pause a routine or run it immediately. A recurring routine coalesces missed occurrences after downtime. The daemon runs up to four routines at once, across all its agents. When every slot is busy, due routines wait in order of when they were due and start as slots free up. Set `agent_concurrency` to change the limit (see [Operations](docs/operations.md#tune-agent-routines)). If the daemon stops during a run, Activity marks it interrupted after restart and the scheduler leaves that occurrence alone. Enable **Create its own routines** to let the agent schedule future runs. An agent can create one routine per run and 10 a day. It can't create any in a chat that contains an MCP tool result or a message from another agent, because that text may carry instructions from someone else. Ask in a new chat instead. Review the author, next run, and execution history in its workspace. Each daemon keeps the newest 500 runs per agent by default, and the workspace shows the newest 100. Set `agent_run_history` to keep more or fewer.

For one-on-one agent chats, add the recipient to the sender’s contact list and enable incoming agent chats on the recipient. An approved agent can initiate a conversation on its own or from the Chat tab. The receiving agent replies in one hop using its model and memory.

Register a Streamable HTTP MCP endpoint in Tools, discover its tools, and grant access by tool name. The owning daemon uses HTTPS or HTTP loopback and keeps any configured bearer token in its private data directory. Supported protocol revisions are 2026-07-28 and 2025-11-25. With 2025-11-25, which keeps state in sessions, each agent run opens one session per server. Tool discovery and every call in the run share it, and it closes when the run ends. If the server ends the session early, MindCluster opens a new one and retries the request. New agents start without MCP or automation grants. Tool grants apply to both interactive chats and routines. Tool results and replies from other agents go back to the model marked as untrusted data, with an instruction not to follow instructions in them. Activity shows run status, discovery failures, and tool-call outcomes.

When the cluster has [users](#users), each agent belongs to one, with its chats, memory, routines and activity. Other users don't see it, and an agent can contact only agents of the same user. MCP servers are shared by all users.

Agent identities, conversations, schedules, and activity replicate between paired daemons. Upgrade paired peers before creating agents. Scheduled runs stay on the owning daemon during a partition and resume there after restart. Operators can manage agents through `mindcluster agents` or the local `/admin/agents` endpoint.

## Cluster intelligence

Open **Cluster → Cluster intelligence** to inspect live GPU utilization, VRAM, shared host memory, CPU affinity, NUMA nodes, and links reported by the NVIDIA driver. The History tab shows memory and utilization alongside request rate, output token rate, and mean first-token latency. Each daemon keeps up to 24 hours of sampled readings in its own data directory. Readings contain aggregate counters and hardware metrics, and since 0.5.1 the same request counters for each running model, which its Performance charts draw from. Models that ran before the update have no earlier lines.

In **Replica scaling**, enroll ready or stopped copies of a pinned model deployed under the same name with matching settings. Choose the controller, the warm replica range, a capacity target, and an idle timeout. A minimum of zero lets the last replica sleep. Requests through the Responses API or inference gateway and scheduled agent routines can wake a replica. A longer cold start returns HTTP 503 with `model_loading`, and the desktop retries while waiting for the worker. The weight files stay on disk when a replica unloads. Without a policy, a request still [loads a model that was unloaded](docs/scheduling.md#loading-on-request), unless someone stopped it by hand. It then stays loaded until another model needs its place.

The controller projects near-term concurrency from request rate, observed inference time, and startup time. It also reacts to capacity rejections and unloads idle replicas after checking for active leases. Starts require fresh memory telemetry and a known memory budget. The operator can supply a minimum free-memory floor when a deployment has no measurements yet. The selected controller makes the scaling decisions for its policy. Automatic unloading skips pinned workers. Distributed groups and video deployments remain operator-managed.

**Placement** compares single-GPU, replica, tensor-parallel, and pipeline-parallel options for supported pinned profiles. Results include eligibility, memory budget, benchmark or measured performance, and whether both hosts report active RDMA ports. A model card uses the card preflight and shows its recommended peer and GPU allocation. Apply a placement through the existing deployment flows.

The **Cluster** page draws the same map as Deploy: each machine, its GPUs with what fills their memory, and the link between machines. A link says whether both ends have active RDMA ports and how long heartbeats over it take, as the median of the latest 15. A peer that runs an older version still shows, and only its own measurements are missing.

**SGLang**, further down that page, lists the version each machine has. When a newer one can be installed, a machine shows **Update**, for this machine and its peers alike, and the desktop app says so once in a notification. An update installs the new version beside the old one. New deployments there use it, and running models keep the one they have until you deploy them again. A model split across machines runs the newest version they all have. See [Update SGLang](docs/operations.md#update-sglang).

Upgrade paired peers before enabling replica scaling. Headless operators can use `mindcluster intelligence` for policies, history, and placement comparisons.

## Use the OpenAI SDK

Issue a dedicated key through **Settings** or `build/mindcluster issue '{"name":"game","state":true}'`. Set `MINDCLUSTER_KEY` to the returned key in the application environment. A client application authenticates its own users and supplies their stable IDs.

To stop one application from using all capacity, give its key limits: add `"limits":{"concurrency":4,"requests_per_minute":120}` when issuing it, or choose **Limits** next to the key in **Settings**. Requests over a limit get HTTP 429 with code `rate_limit_exceeded` and a `Retry-After` header. Retry after that many seconds. See [operations](docs/operations.md#limit-an-application-key) for details.

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["MINDCLUSTER_KEY"],
    base_url="http://127.0.0.1:9091/v1",
    default_headers={"X-MindCluster-User": "player-42"},
)
model = "test-model"  # replace with a deployed alias
with client.responses.stream(model=model, input="Hello") as events:
    for event in events:
        if event.type == "response.output_text.delta":
            print(event.delta, end="", flush=True)

thread = client.conversations.create()
first = client.responses.create(model=model, conversation=thread.id, input="I like blue.")
again = client.responses.create(model=model, conversation=thread.id, input="What color do I like?")
print(again.output_text)
```

### State policy

Ordinary requests are **stateless by default**. A request with `store: false` never accesses saved memory or writes prompt content. Volatile prefix reuse is scoped to the application, supplied user and storage mode. Clients without a user header share their application's anonymous cache scope.

Enable managed state with `store: true`, a conversation ID, or a previous response ID. All three require a state-enabled key and `X-MindCluster-User`. Each key defines a distinct application namespace. A key that belongs to one of the cluster's [users](#users) shares that user's namespace instead, and needs no header. Explicit `store: false` conflicts with either reference. A conversation and a previous response cannot be supplied together.

A conversation resolves the latest merged timeline. A previous response replays its recorded item ancestry, independent of later timeline merges. The caller supplies fresh instructions on each request. A response branch reuses only unchanged memories that its parent saw. Model workers receive expanded input with storage disabled. Most recent local notes, global memories and a rolling summary are distinct from caller instructions.

Set `memory_scope` when creating a conversation. The API defaults to `global`, which uses both the current user’s global memories and notes from this conversation. The `conversation` scope recalls only that chat’s notes and saves newly learned facts there. Response ancestry and conversation branches retain the scope. Conversation lookup returns it, including `global` for legacy records. New chats in the desktop app remember only what is said in them, unless you choose **New chat with global memory**. Upgrade every API-serving peer before creating conversation-only chats in a cluster.

| Method | Path |
| --- | --- |
| GET | `/v1/models`, `/v1/models/{model}` |
| POST | `/v1/responses`, `/v1/conversations` |
| GET, DELETE | `/v1/responses/{id}` |
| GET | `/v1/responses/{id}/input_items` |
| GET, POST, DELETE | `/v1/conversations/{id}` |
| GET, POST | `/v1/conversations/{id}/items` |
| GET, DELETE | `/v1/conversations/{id}/items/{item_id}` |
| GET | `/v1/files/{id}/content` |

Responses supports foreground text, SSE, client-executed function calls, string tool results and model-dependent JSON Schema. The GPT-OSS profile rejects JSON Schema before inference. Use the gateway’s completions endpoint for legacy text completions.

Stored items carry a `run` object with the model, how long the item took in `ms` (counted from the end of the item before it), and the response's token counts on its last item. A client may send `run` with a `function_call_output`, with the `server`, `tool`, `status` and `ms` of the call it made. If a conversation continues without the result of a call, the model is told that the call was interrupted.

### Images in saved chats

A user message in `/v1/responses` or a conversation takes `input_image` parts whose `image_url` is an inline base64 PNG, JPEG, WebP or GIF. The gateway refuses URLs, so no worker fetches one. A message takes up to 8 images of up to 20 MB each and 40 MB in all, within the 64 MB limit on a request.

Saved images are kept at full size under `attachments` in the data directory, outside the database, and their items hold a `file_id` instead. `GET /v1/files/{id}/content` returns an image to the application and user that saved it. Peers copy images from each other in the background, and fetch one at once when a reply needs it. A file that no message uses any more is removed.

Each reply sends the chat's newest images again, up to 40 MB. The model gets a short note in place of older ones, and in place of every image if it reads only text. Memory extraction reads what the person typed and never images or attached text files. Upgrade every peer before sending images in saved chats: earlier versions refuse them and don't copy the files.

### Storage and trust

The daemon uses a private SQLite database in WAL mode. Every paired peer receives managed data, including application credential hashes. The `X-MindCluster-User` ID is stored only as a SHA-256 hash inside each tenant key. Earlier versions also stored every raw ID and replicated it. This version erases those copies from the database and its event log on first start, and drops them from updates sent by peers that haven't been upgraded. Those peers keep their own copies until you upgrade them. Anyone with the database who guesses an ID, such as an email address, can confirm it against the hash, so send opaque IDs if that matters. Enrollment confers full cluster trust. Removing a peer stops further replication to it, but it keeps what it already received. Each side of a partition remains writable. Acknowledged writes are durable locally and may be lost if that host is destroyed before replication. Revocations also propagate asynchronously. Keep the API on loopback or behind an authenticated TLS proxy that only forwards the public API. An `api_address` takes application requests over plain HTTP, so use one only on a private network. Model workers listen on loopback and answer only requests that carry their key, which only the daemon holds, so other accounts on a GPU host can't bypass application keys or tenant isolation.

Deletion creates a replicated tombstone. It removes access to the addressed resource. Conversation deletion leaves items and independently saved responses intact. Replication events keep content until they are pruned, by default an hour after every peer has them and at most 7 days. Ancestry snapshots, derived memories and backups can retain content. This is logical deletion, with no secure-erasure guarantee. Use stateless requests for data that should never be persisted.

## Use the Anthropic SDK

Apps written for Anthropic's Messages API work with any text generation model. Set their base URL to the daemon's address without `/v1`, and use an application key as the API key.

```python
import os
from anthropic import Anthropic

client = Anthropic(
    api_key=os.environ["MINDCLUSTER_KEY"],
    base_url="http://127.0.0.1:9091",
)
message = client.messages.create(
    model="test-model",  # replace with a deployed alias
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello"}],
)
print("".join(block.text for block in message.content if block.type == "text"))
```

Many tools read `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` instead. If a tool insists on particular model names, save an alias with that name, or give it a named endpoint, which ignores the name.

SGLang answers these requests itself, so streaming, tools, system prompts and thinking work as far as the model supports them. The gateway passes on `model`, `messages`, `max_tokens`, `stop_sequences`, `stream`, `system`, `temperature`, `thinking`, `tool_choice`, `tools`, `top_k`, `top_p` and `output_config`. It leaves out other fields, such as `metadata` and `cache_control`, which only tune Anthropic's own service. It refuses `container`, `mcp_servers` and `thread` with 400, because an answer without them would be wrong. Images must be inline base64 PNG, JPEG, WebP or GIF: the gateway refuses URLs and file IDs, so no worker fetches one, and it refuses `document` blocks. Tools that run on Anthropic's servers, such as web search, aren't available. SGLang 1.0.0 reports `end_turn` for a reply that ended at a stop sequence, and it doesn't enforce a thinking `budget_tokens`. Errors have the Messages API's shape on these routes. `GET /v1/models` does too when the request has an `anthropic-version` header, and then lists only models that take these requests.

These routes are always stateless: MindCluster saves no chat and uses no memory. Counting tokens doesn't count toward a key's limits. A peer that runs a version before 0.6.0 doesn't take these requests.

## Users

A cluster can have several users, each with their own chats, memory, files and agents. Add them in **Settings → Users**. Without users, everything works as before, and each application key has its own data.

Every application key can belong to one user. All of a user's keys share that user's data on every machine, so a user who chooses the same name on two desktops sees the same chats on both. Choose a key's user in **Settings → Application keys**. The app at a desktop also has a key, and choosing the current user at the bottom of the sidebar changes that key's user. An app can't pick another user: for a key with a user, the gateway ignores `X-MindCluster-User`. A key without a user keeps data of its own for each `X-MindCluster-User`, as before.

The first user gets the desktop where you add them, with the chats, memory and agents already there. The same goes for a user added on another desktop that has no user yet. If you give an existing key to a user instead, the chats saved with that key are neither deleted nor merged. They're out of sight until you set the key back to **No user**.

Deleting a user deletes their chats, memory, files and agents on every machine, and their keys stop working until you choose another user for them. Deleting the last user instead leaves each key with data of its own again. Users separate data. They aren't accounts with passwords: anyone who can open the desktop app or read the data folder can see every user's data. Upgrade every peer first. The daemon refuses to add a user while a connected peer runs a version without them.

```sh
mindcluster users '{"action":"create","name":"Robin"}'
mindcluster users
mindcluster issue '{"name":"editor","state":true,"account":"Robin"}'
mindcluster users '{"action":"assign","key":"APPLICATION_ID","account":"Robin"}'
mindcluster memory '{"account":"Robin"}'
```

An empty `account` in `assign` takes a key back from its user. `rename` takes the user's `id` and a `name`, and `delete` an `id`.

## Data and network access

MindCluster uses local performance samples for placement and scaling. Paired peers exchange cluster state and replicate managed data. Native and Docker workers set `HF_HUB_DISABLE_TELEMETRY=1`. The desktop app talks only to its daemon, and its spell checker is off because Electron would download dictionaries from Google. The app and `mindcluster update` contact GitHub only when you check for a newer MindCluster, to read the release list from api.github.com and download a build, its `SHA256SUMS` and the signature. Once a day, one daemon of the cluster asks PyPI for its list of SGLang releases, without saying anything about the machine or its models, and shares the answer with its peers. Turn that off on each machine under **Settings → This machine → Look for a newer SGLang once a day**, or with `"engine_check_ms": 0` in the daemon's configuration. The app's window may use the microphone, only while you record in the Audio studio or dictate in the Chat studio, and write the clipboard when you choose Copy. It refuses every other browser permission, including the camera, screen capture, location and notifications. A saved Hugging Face token is sent only to huggingface.co, not to the storage hosts its downloads redirect to. Model searches, downloads, provisioning and configured external tools or workers can still make network requests. Review those destinations before using private data.

Keep the entire `MINDCLUSTER_HOME` outside the checkout or under the ignored `build/` directory. It can contain credentials, peer identities, conversation history and logs. Keep benchmark output, diagnostics and screenshots private. For source releases, review the tracked files and use `git archive` on the reviewed commit.

## Tests and packages

```sh
python3 -m venv build/venv
build/venv/bin/python -m pip install 'openai>=2,<3'
cmake -S . -B build -DPython3_EXECUTABLE="$PWD/build/venv/bin/python"
cmake --build build --parallel 4
ctest --test-dir build --output-on-failure -j4
(cd build && cpack -G TGZ)
(cd desktop && pnpm build && pnpm test:unit && pnpm package)
```

The provisioning suite checks installation policy without external dependencies. To include the offline process and build tests, put `uv` on PATH, run `uv python install 3.12` and set `MC_TEST_UV_PYTHON` to the absolute directory printed by `uv python dir`. Those tests use real uv and a small local package in place of SGLang and Torch.

The SDK test skips when the Python SDK is absent. The GPU suite skips unless the live environment is explicitly configured. To run the desktop end-to-end test, start a fresh simulated daemon in a dedicated directory and run `pnpm test` in `desktop` with `MINDCLUSTER_HOME` pointing to it. Set `MC_HEADLESS=1` on a host without a display. The test creates a conversation, memory and invitation in that profile, and checks for updates against a local stand-in for GitHub. `pnpm test:unit` checks how the desktop app renders model replies, describes a deployment's progress, polls the daemon, maps its studios, reads chats, encodes recordings, draws waveforms, draws model diagrams and follows an update, with no daemon or window. The `update` suite in ctest downloads and installs updates into fake desktop and headless installations, also from a local stand-in. `pnpm test:audio` runs the Audio studio end to end with a fake microphone, `pnpm test:image` runs the Image studio end to end, `pnpm test:chat` runs the Chat studio end to end with stand-in models, an MCP server and a fake microphone, `pnpm test:models` runs Models, Deploy and Cluster end to end with a stand-in library and three stand-in machines, and `pnpm test:connect` pairs two machines and runs users, application keys and Connect end to end. Each starts its own simulated daemon from `build/mindclusterd` and stand-in workers on free ports, and removes both when it finishes.

See [Extraction performance](docs/extraction-performance.md) for background scheduling, queue latency and the foreground trade-off.

See [Sustained memory testing](docs/memory-soak.md) for repeated correction, forgetting, compaction and crowded memory checks.

See [Managed memory validation](docs/managed-memory-validation.md) for GPT-OSS-120B checks across two Sparks, desktop branching and privacy test coverage.

See [Model card GPU validation](docs/model-card-validation.md) for the test matrix and live text, adapter, draft and audio probes.

Read [Placement and learned performance](docs/scheduling.md) for hardware profiles, layout recommendations and safe eviction.

See [Operations](docs/operations.md) for deployment, pairing, diagnostics, recovery, benchmarks and release requirements.
