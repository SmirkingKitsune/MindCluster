# Operating MindCluster

## Host setup and networking

Build natively on each Linux architecture. The daemon uses Python 3.11+ and curl for runtime provisioning. Native inference needs an NVIDIA driver, the CUDA 13 toolkit with development headers and a C++ compiler. Check `nvidia-smi`, `nvcc --version` and `c++ --version` as the daemon account. Set `CUDA_HOME` when nvcc is outside PATH and the toolkit is outside `/usr/local/cuda`. A peer without a GPU can still accept requests and replicate state.

Launch `mindclusterd --config node.json --data /path/to/private/directory`. These defaults work on a single host.

```json
{
  "bind": "127.0.0.1",
  "port": 9091,
  "peer_bind": "127.0.0.1",
  "peer_port": 9092,
  "advertise": "https://127.0.0.1:9092",
  "extract": true,
  "extraction_concurrency": 4,
  "compact_bytes": 48000
}
```

Set `peer_bind` to a LAN address or `0.0.0.0` and `advertise` to the corresponding reachable HTTPS URL before pairing. Use stable addresses. Keep the API listener on loopback when using the desktop. The public listener uses HTTP and the peer listener uses TLS 1.3. Restrict the latter to trusted cluster networks. Set the system clocks accurately on all hosts.

Both listeners keep a connection open after a response for the client's next request, and close it after 30 seconds without one. Responses announce this with `Keep-Alive: timeout=30`. A streamed response still ends its connection. The daemon reuses its own connections to peers and workers the same way, so a peer's syncs, about four a second, share one TLS connection instead of repeating the handshake for every request. A weight transfer streams each 64 MiB on a connection of its own. It keeps at most 8 idle connections per server and closes any that have been idle for 20 seconds, before the other side would. A peer still presents its certificate on each new connection, and the daemon checks the caller on every request, so a removed peer is refused at once, even on a connection that is already open.

Each listener runs every request on a thread of its own, up to `request_threads` at once. The default is 1024; set an integer from 4 through 16384. A stream holds its thread until it ends, so long generations, including those forwarded from other peers, don't hold up other requests. Past the limit, a listener refuses a request at once with HTTP 503, code `busy` and `Retry-After: 1`, instead of queueing it. A generation that a peer refuses this way moves to another peer that serves the model, if there is one. Peers' heartbeats and conversation leases don't count toward the limit, so a busy peer stays online. Threads idle for a minute end, except for a few kept ready. `mindcluster status` shows the value in effect as `options.request_threads`.

Peers know each machine by its hostname, up to the first dot. Set `name` in the configuration to use another, of up to 63 letters, digits, dots, underscores and hyphens. If two machines share a name, MindCluster adds the start of the machine's ID. The name is only a label: machines still identify each other by certificate. A peer that runs a version before 0.6.0 shows by its ID.

Optional timing settings, in milliseconds:

- `peer_timeout_ms`, default 5000: a peer shows as offline when it has not completed a sync for this long. Peers sync independently about four times a second, and each sync can take up to 3 seconds, so keep this above 3500. Requests that fail against a peer mark it offline at once.
- `inference_timeout_ms`, default 600000: how long a non-streaming inference or gateway request waits for the worker to respond. Video and audio requests always get at least 10 minutes. Image requests and songs from music models get at least an hour, since those models reply only once every image, or the whole song, is made.
- `stream_idle_timeout_ms`, default 120000: a streamed response ends with an error after this long without data. There is no limit on total stream length.
- `event_keep_ms`, default 3600000: once every enrolled peer has a replicated event, it is deleted after this long. The newest event from each peer is always kept.
- `event_retention_ms`, default 604800000 (7 days): events older than this are deleted even if a peer hasn't received them. Set 0 to keep them until every peer has them.

Two settings control how a machine [loads models for requests](scheduling.md#loading-on-request). Restart the daemon after changing them:

- `load_on_request`, default true: whether a request that names a downloaded model may load it here, and unload others for it.
- `evict_idle_ms`, default 60000: how long a model here must go unused before it may be unloaded for another.

A newly enrolled peer, or one that was offline past the retention period, can't replay the deleted events. It copies the current state from a peer instead and logs `Copying cluster state from peer …`. Until the copy finishes it shows partial data, and requests that need a conversation lock return HTTP 503 with code `catching_up`. Older versions can't copy state, so upgrade every peer before enrolling new ones. Deleted events free space inside `state.db` for reuse, but the file doesn't shrink unless you run `VACUUM` while the daemon is stopped.

For local administration, set `MINDCLUSTER_HOME` or pass `--data` to the CLI. The first launch creates a persistent EC identity, private enrollment credentials, local administrator key, and initial application key. Protect the entire directory and its backups. A fresh data directory generates a different peer identity. The daemon passes each helper job a `job-…` file in this directory, holding the request, which can include a worker's key, and then the result. The file is removed when the job ends. If the daemon is killed during a job, the helper removes the file. At startup the daemon removes any job files that remain, and the temporary files of writes that never finished, named like `workers.json.` followed by 12 hex digits. Helpers get only the daemon's standard input, output and error, not its sockets, so a helper still stopping after the daemon was killed doesn't keep the daemon's ports bound, and the daemon can start again at once.

### Take requests from other machines

The API listener answers only on `bind`, which is loopback by default. To let apps on other machines use the cluster, choose one of this machine's addresses in **Connect → Apps on other machines**, or set it in the configuration and restart the daemon:

```json
{ "api_address": "100.64.0.12" }
```

The daemon then also takes requests at that address, on the same `port`. Every request there needs an application key, and `/admin` routes refuse every request, even with the administrator's key. The connection is plain HTTP, so keys and prompts cross that network unencrypted. Use an address on a private network you trust, such as a VPN like Tailscale, or put a TLS proxy in front of it. It must be a single IP address: `0.0.0.0` is refused, because it would open every network the machine joins.

If the address isn't there yet, as before a VPN connects, the daemon starts without it and tries again every 5 seconds. `mindcluster status` shows `options.network` with `listening` and, if it isn't, the `error`. A firewall can still block the port.

### Start at boot

The desktop app starts the daemon when it opens, and the daemon keeps running when the window closes, but nothing starts it again after a restart. To run it as a systemd user service instead, turn on **Settings → Start at boot**. The app writes `~/.config/systemd/user/mindclusterd.service` for the default data folder, or `mindclusterd-` and 8 hex digits for any other, enables it, and hands the running daemon over to it. If your account lingers, the service starts when the computer boots, before anyone logs in. Otherwise it starts when you log in. Run `loginctl enable-linger` to let it start at boot. With the service on, the app starts the daemon through systemd, and **Save and restart** restarts the service. Turning the setting off stops the service and removes the unit, and the app starts the daemon again. Deployed models keep running through either switch. A reboot still stops native workers, and the daemon marks them failed until you start them again.

The service doesn't inherit the desktop session's environment. When you turn the setting on, the app copies its `PATH`, its `HF_`, `NCCL_`, `GLOO_`, `CUDA_`, `UV_` and `PIP_` variables, `LD_LIBRARY_PATH` and its proxy settings to `service.env` in the data folder, with mode 600. That includes a copy of `HF_TOKEN`. Edit that file to change them, then run `systemctl --user restart mindclusterd`. The file stays when you turn the setting off. The daemon's errors go to `desktop-daemon.log` in the data folder, as they do when the app starts it, and its other output goes to `journalctl --user -u mindclusterd`.

Under the service, each native worker runs in a systemd scope of its own, named `mindcluster-worker-` followed by its folder name. `systemctl --user list-units 'mindcluster-worker-*'` lists them. Stopping or restarting the service leaves them running. The daemon asks for scopes when `MC_SYSTEMD_SCOPE=user` is in its environment. If systemd can't create one, the worker runs in the service's own group, and `KillMode=process` still leaves it running when the service stops.

On a headless server, write the unit yourself as the account that owns the data folder. Name it `mindclusterd.service` for the default data folder, and adjust the paths:

```ini
[Unit]
Description=MindCluster daemon

[Service]
Type=exec
ExecStart=/usr/local/bin/mindclusterd --data %h/.local/share/mindcluster --config %h/.config/mindcluster/node.json
EnvironmentFile=-%h/.local/share/mindcluster/service.env
Environment=MC_SYSTEMD_SCOPE=user
KillMode=process
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

Then run `systemctl --user daemon-reload`, `systemctl --user enable --now mindclusterd` and `loginctl enable-linger`. If the desktop app runs on that machine too, it starts and uses this service, but leaves the unit alone: its Settings say the service was set up outside the app, and its configuration is yours to change.

### Top bar

Where the desktop shows app icons in its top bar, the desktop app adds one. On Ubuntu that needs the Ubuntu AppIndicators extension, which is on by default. The icon fades to grey when the daemon isn't connected and gets a red dot when a model has failed. Its menu shows the daemon's state and how many models are ready, starting or failed, and opens the window, starts the daemon when it's down, or quits the app. Quitting the app leaves the daemon running. Closing the window hides it, unless you turn off **Settings → Top bar → Keep running in the top bar when you close the window**. Without a place for the icon, as on GNOME without that extension, closing the window quits the app as before.

**Show in the top bar when you log in** writes `~/.config/autostart/mindcluster.desktop`, which starts the app with `--hidden`: the icon appears, the window doesn't. Another data folder gets `mindcluster-` and 8 hex digits, and its entry sets `MINDCLUSTER_HOME`. Together with Start at boot, the daemon runs from boot and the icon appears at login. Without it, the login entry also starts the daemon at login.

Opening the app again, from the applications menu or the login entry, shows the window of the copy that is running, for the same data folder. A development build with another data folder runs separately.

### Updates

**Settings → Updates → Check for updates** in the desktop app, or `mindcluster update` on any installation, asks GitHub for MindCluster's releases and finds the newest signed one, prereleases included, with a build for this kind of installation and processor: `MindCluster-linux-ARCH.tar.gz` for the desktop app and `MindCluster-VERSION-linux-ARCH.tar.gz` for a headless installation, where ARCH is `arm64` or `x64`. A release needs those names, a `SHA256SUMS` that lists them, and its signature in `SHA256SUMS.sig` (see [Sign a release](#sign-a-release)). A newer release without a signature is reported, never installed. MindCluster never looks for its own updates unless you ask. It does look for newer SGLang releases: see [Update SGLang](#update-sglang). `mindcluster update --check` only reports, and `--yes` installs without asking.

The build downloads as your account to `~/.cache/mindcluster/updates`, with the release's `SHA256SUMS` and `SHA256SUMS.sig`, which stay there until it's installed. The signature must be an Ed25519 signature of `SHA256SUMS` by one of the release keys listed in the installed `update.py`, never a key the release supplies, and the build must have the SHA-256 that `SHA256SUMS` and GitHub both give it. A release changed on GitHub by anyone without the signing key is refused, as is a damaged download. A genuine build of another release fails the version check below, and one older than the installed version is refused. When root owns the installation, the install step runs as root: the app asks through the desktop's password dialog (pkexec), and `mindcluster update` through `sudo`. That step makes no network requests. It reads `SHA256SUMS` and its signature again, copies the build where only root can change it, and checks all three itself, so it relies on nothing the download step says. Where the desktop can't show a password dialog, as over SSH, Settings shows the command to run in a terminal instead.

The new version is unpacked beside the old one, and its daemon must run and report the release's version before anything is replaced. A desktop installation's two folders then swap and the new `install.sh` runs. If it fails, the old folder goes back. The old folder stays as `MindCluster-linux-arm64.previous` until the next update, because the running app and daemon still use it, and the next update refuses to remove it while a program from it still runs. To go back a version, quit the app, stop the daemon, swap the two folders and run `install.sh` again. A headless installation is a prefix such as `/usr/local`, where `bin/mindclusterd`, `bin/mindcluster` and `share/mindcluster` are replaced together and nothing else changes. A development build only checks: update the checkout and build it again.

The app and the daemon keep running the old version until they restart. Settings → Updates says so and offers **Restart MindCluster**, which stops the daemon if the app started it, or restarts its systemd service, and opens the app again. Deployed models keep running, but a deployment or download in progress stops with the daemon. Restart a daemon you run yourself where it runs. For an active `mindclusterd` user service, `mindcluster update` prints the command. `mindclusterd --version` shows the installed version, and `version` in `mindcluster status` the running daemon's.

### Build for x86-64

A release has a desktop and a headless archive for each processor. On an x86-64 machine, the commands in the [README](../README.md#quick-start) build for x86-64. An ARM64 machine running Ubuntu 24.04, such as a DGX Spark, can build both. It needs Ubuntu's cross-compiler and the x86-64 libraries, which a script downloads from Ubuntu's archive, checks against Ubuntu's signature and unpacks into a folder without installing them:

```sh
sudo apt-get install g++-x86-64-linux-gnu
python3 scripts/x64_packages.py build/deps-x64
cmake -S . -B build/x64 --toolchain scripts/x86_64-linux.cmake -DMC_SYSROOT="$PWD/build/deps-x64" -DCMAKE_BUILD_TYPE=Release
cmake --build build/x64 --parallel 4
(cd desktop && pnpm build && MC_ARCH=x64 pnpm package)
```

The last line writes `desktop/out/MindCluster-linux-x64.tar.gz`. The first time, it downloads Electron for x86-64 to `build/electron` and checks it against the checksum in the `electron` package. The packager refuses a daemon built for another processor. For the headless archive, install to an empty folder with `cmake --install build/x64 --prefix FOLDER`.

An ARM64 machine can't run the result. Copy the archives and `tests` to an x86-64 machine and run the suites there before a release. Both builds use Ubuntu 24.04's libraries, so they need its versions or newer: glibc 2.38, the C++ library of GCC 13.2, OpenSSL 3, SQLite 3 and libcurl 4.

### Sign a release

Updates install only releases signed with MindCluster's release key, an Ed25519 key whose public half is in `TRUSTED` in `scripts/update.py`. 0.5.0 is the first release that checks. Make the key once with OpenSSL, keep the private half out of the repository, and back it up:

```sh
mkdir -p ~/.config/mindcluster
openssl genpkey -algorithm ed25519 -out ~/.config/mindcluster/release-signing.pem
chmod 600 ~/.config/mindcluster/release-signing.pem
openssl pkey -in ~/.config/mindcluster/release-signing.pem -pubout -outform DER | tail -c 32 | base64
```

The last command prints the public key to add to `TRUSTED`. For each release, list its archives in `SHA256SUMS`, sign that file, and check the signature against the keys in the release's own `update.py` before uploading `SHA256SUMS.sig` with the other files:

```sh
cd build/release-X
sha256sum MindCluster-X-linux-arm64.tar.gz MindCluster-X-linux-x64.tar.gz MindCluster-X-source.tar.gz MindCluster-linux-arm64.tar.gz MindCluster-linux-x64.tar.gz > SHA256SUMS
openssl pkeyutl -sign -rawin -inkey ~/.config/mindcluster/release-signing.pem -in SHA256SUMS -out SHA256SUMS.sig
python3 ../../scripts/update.py verify SHA256SUMS
```

`verify` also checks each archive that `SHA256SUMS` lists and that sits beside it. Anyone can check a downloaded release the same way with `mindcluster update verify SHA256SUMS`.

An installation trusts only the keys in its own `update.py`, so a new key reaches it through a release signed with a key it already trusts. Add the new key to `TRUSTED`, sign that release with the old key, and sign later releases with the new one. If the private key is lost, installations can't update on their own again: publish a release that trusts a new key and have everyone install it by hand, as in the [Quick start](../README.md#quick-start). If it may have been copied, do the same and remove the old key from `TRUSTED`, because until they install that release by hand, installations would accept a release signed with the copy.

### Enroll a peer

1. On the first machine choose **Settings → Create invitation**, or run `mindcluster invite`.
2. Transfer the resulting JSON privately. On the joining machine paste it into Settings, which shows the name of the machine it came from, or run `mindcluster pair -` and supply it on stdin.
3. Run `mindcluster status` on both peers. Check that both appear online and agree on the coordinator. The one-time invitation expires after five minutes. Trusted peers discover the other members through synchronization.

A peer pins the remote TLS public key and presents its own certificate, so every peer can tell which enrolled machine is calling. Peers running an older version authenticate with a shared peer token instead. All members share their peer connection descriptors with enrolled machines. Never enroll an untrusted computer.

### Remove a peer

Choose **Settings → Paired machines → Remove**, or run `mindcluster unpair '{"id":"PEER_ID"}'` on any remaining peer. The removal reaches the other peers at their next sync and is permanent. They stop sending the removed machine data and refuse its requests, and its pending events no longer hold back event log pruning. A dead peer that blocks new scaling policies can be removed the same way. The removed machine keeps everything it already received, including application credential hashes, so wipe it if it might be compromised.

Upgrade every peer before removing one. Once a peer has been removed, peers accept only enrolled certificates, so a peer running an older version can no longer sync with upgraded ones, and it would keep syncing with the removed machine. To pair the same machine again, stop its daemon, delete `key.pem` and `cert.pem` from its data directory so it gets a new identity, and pair it like a new machine.

### Limit an application key

By default an application key can use all the capacity of the cluster. Each key can have two limits:

- `concurrency`, from 1 through 1024: how many inference requests the key can have in progress at once.
- `requests_per_minute`, from 1 through 100000: how many inference requests the key can start in a minute. The allowance refills steadily, so a key with 120 can make one request every half second, or a burst of 120 after a quiet minute.

Set them when you issue a key, or change them later in **Settings → Application keys → Limits** or with the CLI. The new limits replace the old ones, and `{}` removes them:

```bash
mindcluster issue '{"name":"game","state":true,"limits":{"concurrency":4,"requests_per_minute":120}}'
mindcluster limits '{"id":"APPLICATION_ID","limits":{"concurrency":2}}'
```

`mindcluster applications` lists each key's ID and limits. Limits count `POST /v1/responses` and every gateway route that sends work to a model. Reading or downloading results doesn't count, and neither do agent routines. A request over a limit gets HTTP 429 with code `rate_limit_exceeded` and a `Retry-After` header, in seconds.

Limits replicate to every peer with the key, but each daemon counts only the requests it receives. If clients use the same key on several peers, the key can use its limits on each one. Counts start again when a daemon restarts.

## Serving models

Open a model under **Models** and choose **Deploy**, or provide equivalent JSON to the local CLI.

```sh
mindcluster worker '{"action":"deploy","profile":"qwen3","id":"qwen3","gpus":[0],"port":30000}'
mindcluster status
mindcluster --timeout 180000 --stream respond '{"model":"qwen3","input":"Explain prefix caching."}'
```

`--timeout` sets how many milliseconds the CLI waits for a reply to start and, once a stream has started, for each next event. A stream that keeps sending runs as long as it needs. The default is 120000, and 0 waits without a limit.

The default profiles use `Qwen/Qwen3-8B` and `openai/gpt-oss-120b`. The latter uses profile `gpt-oss`. For multiple GPUs on one host, use a list such as `[0,1]` for tensor parallelism. Choose a separate worker port and unused GPUs for each replica. A target peer ID in `node` places the worker on that machine. For an existing server use a local config entry such as `"workers":[{"id":"qwen3","url":"http://127.0.0.1:30000","capacity":8,"schema":true}]`. Match its served model name and disable worker-side storage and content logging.

### Native provisioning

For a first GPU check use the **Qwen3 0.6B** profile. It uses an 8,192-token context, a 32,768-token pool and at most eight concurrent requests. The model weights are about 1.4 GiB. Allow additional space for the CUDA runtime, compiler caches, and a second copy of the weights during upgrades. The existing `qwen3` profile still selects 8B.

```sh
mindcluster worker '{"action":"deploy","id":"qwen3-small","profile":"qwen3-small","runtime":"native","install":"wheel","sglang_version":"1.0.0","revision":"c1899de289a04d12100db370d81485cdf75e47ca","gpus":[0],"port":31000}'
mindcluster status
```

Wait for `ready` before sending requests. A new environment can take several minutes to download dependencies and compile GPU kernels. A model's first start on a machine may take up to 45 minutes before it counts as failed. Later starts get 15. After startup, the daemon tolerates one missed HTTP health reply from a ready worker. Two consecutive missed replies mark it unhealthy. A failed process check or an explicit failing HTTP status takes it out of rotation immediately.

When a native server exits, its worker shows why: that the system ran out of memory, the error SGLang gave, or the signal that ended it. A crash is shown as `SGLang crashed (SIGSEGV)`, and a server ended from outside MindCluster as `Another program ended SGLang (SIGKILL)`. `models/ID/server.log` in the data directory has the rest.

Before it starts a model, the helper checks every file against its SHA-256. It checks up to eight files at once, using at most half the processor cores, and one at a time on a spinning disk. On a DGX Spark, 167 GB takes about 40 seconds.

Native is the default for new deployments. The helper looks for `uv` on PATH. If missing, it uses `python3 -m pip` to put uv 0.13.15 under the daemon's private `runtimes` directory. Debian and Ubuntu leave pip out of Python, so without pip it downloads the same release from PyPI and checks it against a stored SHA-256. No global Python environment is modified. Install the full CUDA 13 toolkit, not only its compiler: SGLang compiles its sampling code on the first request, which needs `curand.h`, and the helper refuses to deploy without that file. **Settings → Diagnostics** lists compiler and toolkit issues for each online peer.

Each peer selects an environment by architecture, CUDA toolkit version, managed CPython 3.12, SGLang release and install method. The default is the newest release from the table under [Update SGLang](#update-sglang) that the machine has installed, and SGLang 1.0.0 on a machine without any. Staging includes a Responses handler import, version and Python header checks, and a PyTorch GPU visibility check with the selected GPU indices. A failed candidate never receives a ready marker. A successful candidate records package versions in `requirements.txt` and deployment details in `ready.json`. Keep runtime directories in place because their interpreters use absolute paths.

Which packages an install gets:

- **SGLang 1.0.0 on ARM64 with CUDA 13:** `scripts/locks/sglang-1.0.0-aarch64-cuda13.txt` holds exact versions, stable releases only, validated with GPT-OSS-120B on DGX Spark. An install that would add a package or change a version fails.
- **Other platforms and engines of a release with a recorded index time** (16 December 2026 for 1.0.0, 28 December for 1.0.1), such as x86_64 or Diffusion, resolve against the package index as it stood then. Peers that install at different times still get the same versions.
- **SGLang 1.0.1** needs PyTorch 2.15 built for CUDA 13.4, and PyPI has the CUDA 13.2 build. Its torch, torchvision and torchaudio come from `download.pytorch.org/whl/cu134`, and everything else from PyPI. The install fails if PyTorch reports another CUDA version or can't use the GPU with the installed driver.
- **SGLang Omni, and releases without a recorded time,** resolve the newest compatible versions at install time, so peers that install at different times can still differ.
- **SGLang Omni** adds its `fishaudio` extra, the DAC codec that Fish Audio's Drama 3 and S2 Pro load, after the plain install. The extra's descript-audiotools 0.7.2 caps protobuf below 3.20, which SGLang 1.0.0's protobuf>=6.33.5 rules out, so protobuf stays at the version the plain install chose.
- **SGLang Omni on ARM64** leaves out pynini, which nemo-text-processing and dots.tts require. pynini publishes x86_64 wheels only and would otherwise compile against OpenFst, which hosts rarely have. Without it, Zonos2 and Ming-Omni skip text normalization, and dots.tts models can't load.

A prerelease is installed only when a requirement names one, or when a package has no other release. `ready.json`, and the worker's `environment` in status, show the `lock`, the lock file's `lock_sha256`, the `resolved_before`, the `torch_index`, the packages `left_out` and the `extras` that applied. A peer reuses an environment only if it was installed under the same ones. It replaces an older environment, including one installed from an earlier edition of the lock, at its next deployment, which downloads the packages that changed. The helper uses uv from PATH when there is one. Give every peer the same uv version, or none.

| Deploy → More settings → Installation | CLI value | Behavior |
| --- | --- | --- |
| Automatic | `auto` | Reuse a validated environment, then prefer a wheel. Try source when uv specifically reports an incompatible or missing SGLang wheel. |
| Wheel only | `wheel` | Require a binary SGLang distribution. |
| Build from source | `source` | Reuse a validated source build or fetch the official release tag and build the Python project and its extensions through uv. |

The source path requires Git, Rust, Cargo and the release's build dependencies. It checks out `sgl-project/sglang` at `v<sglang_version>`, checks a release MindCluster knows against its pinned commit and records the resolved commit for each build. Torch, SGLang kernel packages and other dependencies must still be available for the host. A source build cannot repair an incompatible driver or missing dependency wheels. Network and dependency errors appear on the deployment.

```sh
mindcluster worker '{"action":"deploy","runtime":"native","install":"source","sglang_version":"1.0.0","id":"qwen3","profile":"qwen3","gpus":[0],"port":30000}'
```

Set `revision` to a full Hugging Face commit for reproducible weights. For gated downloads, save a Hugging Face token under **Settings → Hugging Face**, or set `HF_TOKEN` in the daemon environment. The native worker runs with the selected GPUs, offline model loading and loopback HTTP. Every managed worker, native or Docker, requires a key that the daemon generates and keeps in `workers.json` in its private data directory, so other local accounts can't call it directly. The key reaches the server in an environment variable, never a command line, and status output omits it. SGLang's language-model server checks it with its own `--api-key` option. For the Omni and Diffusion servers, which have no such option, `scripts/serve.py` adds the same check to uvicorn. `/health`, `/ready`, `/liveness` and `/metrics` stay open for probes, including the liveness check SGLang Diffusion makes on itself before it warms up. SGLang-Omni warms some models up, such as Qwen3-Omni and Qwen3-TTS, with requests to its own address, and `serve.py` adds the key to those. Before a worker enters service, the helper checks that it refuses a request without the key, and stops it otherwise. A worker deployed before keys existed gets one the next time it's started or deployed. The worker's session ID, process start time and Linux boot ID guard against signaling a reused PID. The process can survive a daemon restart. If it exits, MindCluster marks it failed and the operator can start it again. About every three seconds, the daemon checks each native worker's process and samples memory and GPU use. One long-lived `worker.py monitor` process does these checks for the daemon's whole run. It measures GPU topology, CUDA tools and RDMA ports again every five minutes, so changes there take up to five minutes to appear. If that process hangs or dies, the daemon stops it and starts another at the next check, and no worker is marked failed in the meantime. Stop workers before moving data or decommissioning a node. The native worker runs with the daemon account's filesystem permissions. SGLang's warnings and errors go to `server.log` in the model's folder, and a worker that exits during startup reports the last line.

### Update SGLang

Every machine reports its SGLang to the cluster. **Cluster → SGLang** lists them, and `peers[ID].engine` in `mindcluster status` has the same: `version`, which new deployments there use, everything `installed`, the `releases` this MindCluster can install, and the `update` it offers.

**Update** installs the newest of those releases on that machine, whichever machine you press it on. From the command line, with the ID of a peer or without `node` for this machine:

```sh
mindcluster engine '{"action":"install","node":"PEER_ID"}'
```

`mindcluster engine` alone lists every machine, and `"version"` picks another of the `releases`. The install runs in the background, and `engine.job` shows its progress or its error. It needs about 15 GB of free disk space, and as much again for the Diffusion engine if the machine has it. The new release goes beside the old one, and nothing running is stopped or changed. If the install fails, the machine goes on using the release it had.

Once it's installed, new deployments on that machine use it. A running model keeps its release until you deploy it again: the Cluster page lists those with a **Deploy with** button. If the new release can't start the model, the previous deployment comes back, as described under [Transfer, upgrade and recover](#transfer-upgrade-and-recover). To keep using an older release, name it as **SGLang version** under More settings, or as `sglang_version`.

A model split across machines runs the same release on each: the newest that all of them have, unless the request names one. A machine that doesn't have it installs it first.

| Release | Installs with | Run by this project |
| --- | --- | --- |
| 1.0.0 | MindCluster 0.4.0 and later | Yes, on DGX Spark |
| 1.0.1 | MindCluster 0.6.1 and later | Only Qwen3 0.6B and Qwen4 35B A3B, on one DGX Spark |

MindCluster offers only the releases in this table, because a release can need rules of its own, as 1.0.1 does. Each needs a MindCluster that knows it, so a deployment that names 1.0.1 is refused on a peer that runs a version before 0.6.1, which would install it with the wrong PyTorch. Such a peer reports no `engine` either. Update its MindCluster first. You can still name a release this MindCluster doesn't know in a deployment, which installs it with the general rules above.

Once a day, a daemon asks PyPI for the list of SGLang releases, to say when one is out that needs a newer MindCluster. Peers share the answer, so one machine asks for all of them. The request names only the package. **Check now**, or `mindcluster engine '{"action":"check"}'`, asks at once. Turn the daily check off under **Settings → This machine**, or set `"engine_check_ms": 0` in the configuration, which otherwise holds the time between checks in milliseconds. To ask a mirror instead, set `MC_ENGINE_INDEX` in the daemon's environment to its simple index, such as `https://pypi.example/simple`. It must answer in PyPI's JSON format.

The desktop app shows one notification for each new release, and **SGLang update** beside Cluster while a machine can be updated. For machines without the app, the daemon's log says when an update can be installed.

### Optional Docker runtime

Select Docker under **Deploy → More settings** or set `"runtime":"docker"`. Existing image-based deployments continue to select Docker. Only this path requires Docker Engine and NVIDIA Container Toolkit. The helper resolves image tags to digests. Supply an explicit `image` of the form `lmsysorg/sglang@sha256:…` for reproducibility. Both runtimes use a lower memory fraction on ARM64. Verify actual available memory before loading large checkpoints.

Submission queues a job. Watch `peers[peer_id].workers[alias].state` and the worker's `error` field. A request can be submitted once rank zero is ready. External servers must expose `/health` and `/v1/responses`. MindCluster only schedules loaded replicas. It does not download arbitrary model names requested by clients.

### Transfer, upgrade and recover

- To copy weights from another peer, use `mindcluster --timeout 7200000 transfer '{"node":"SOURCE_ID","id":"qwen3"}'` on the destination. Deploy with the same alias and profile plus `"import":true`. The source sends raw bytes, up to 64 MiB per request, and the destination writes them as they arrive. A source running an older version sends base64 chunks of 768 KiB instead, which carry a third more data and are much slower. If a transfer stops partway, the bytes received are kept, and running it again continues from the local file length. Every file is verified against the source manifest at the end. Preserve or move a corrupted partial directory before retrying.
- To upgrade, submit `worker` with `action` set to `drain`, wait for `active` to reach zero, then deploy the same alias with the new pins. The helper keeps one previous deployment and attempts restoration on launch failure. After successful automatic restoration, the previous worker returns to service with its original environment and a description of the failed upgrade in `error`. Check both `state` and `sglang_version`. If the previous deployment never started, or its last start failed, there is nothing to restore: the worker's record then keeps the settings you just tried, with the reason they failed. A previous deployment that ended after it had been running is still tried. If a deployment that worked doesn't start again either, the record keeps that deployment, and `error` gives both reasons. Use `mindcluster worker '{"action":"rollback","id":"qwen3-small"}'` to swap the current and previous deployments.
- Use `stop` to end the native worker with every process it started, or remove the container, while retaining the model and runtime. Use `start` to launch it again. Docker manages restarts of active containers. Check `staging`, `previous` and the worker error after an interrupted install. Preserve these directories until recovery is confirmed.
- A peer runs one deployment, start or rollback at a time. Another one returns HTTP 409 until it finishes. While it runs, you can still drain or stop the peer's other workers, and a group can release its reservation. A worker stopped while a launch on the same GPUs is in progress frees memory there, so that launch doesn't learn its memory needs from that run.
- A GPU runs one model at a time. Stop its model before starting another there.
- On a DGX Spark, where the GPU shares the system's memory, a speech recognition model's attention cache holds 40,960 tokens, and each engine of a voice, music or omni model holds 65,536. Without a limit SGLang-Omni takes most of the free memory. Requests that don't fit wait for others to finish: MiniMax Music 3 makes three full-length songs at a time. Models that size their own cache keep doing so. Restart a model started by MindCluster 0.4.0 or earlier to apply the limit.
- **Requests at once** in Deploy (`"tuning":{"preset":"latency","concurrency":4}` on the CLI) changes that for voice, music, speech recognition and omni models. It sets how many requests the engine takes, and on a DGX Spark it sizes the cache for that many of the longest request the model allows, so fewer requests take less memory. Most requests are shorter, so the cache can be larger than they need. Models that set their own request limit don't offer it. The **Memory efficiency** goal uses a quarter of the usual number.
- The first time a model starts on a DGX Spark, nothing has measured the memory it needs. MindCluster estimates it as the size of the weights it loads plus 15% (at least 2 GiB), and 16 GiB for its cache and the rest of the system (32 GiB for a voice, music or omni model, which runs more stages), and holds the model back when that much isn't free. When at least 75% of the memory is free, only weights that can't fit hold it back. Later starts use what was measured. Deploy shows the same answer before you launch.
- Stopping or restarting the daemon ends a deployment in progress, including its downloads, installs and builds, and the worker reports why. Deploy again to continue. Downloaded weights are kept, and a partial file resumes. A download that drops mid-file resumes automatically while each attempt makes progress.
- To upgrade the daemon, stop it, snapshot the entire data directory, replace the binaries and helper files together, and restart. `mindcluster update` replaces them together (see [Updates](#updates)). Restore the snapshot only with the corresponding daemon build. Do not run duplicate instances of an identity.

### Copy weights between machines

When a machine downloads or deploys a model it doesn't have, it first asks the other online machines of the cluster. If one has the same files at the same commit, they're copied from it when that is faster than Hugging Face:

- Machines share the addresses and link speeds of their network ports. A machine tries the networks both are on, fastest port first, such as a ConnectX cable before the LAN, and the address they were paired at last. So a cluster paired over a VPN still copies over the cable.
- A port's speed is only a limit. A 10 Gb/s port may sit behind a 2.5 Gb/s switch. For 64 MiB or more, each link that could be the fastest is timed for about two seconds, and so is Hugging Face, unless the link is already about as fast as the port that leads to the internet. What arrives meanwhile is kept. Hugging Face is used when it's at least a quarter faster. Less than 64 MiB is copied over a shared network without timing, or downloaded.
- Four files are copied at once, and each is checked against Hugging Face's own hash. A damaged file is downloaded again from Hugging Face. If the other machine goes away, the next link or Hugging Face carries on from the same byte.
- Copies use the peer port and its authentication. `peer_bind` has to include the faster network: `0.0.0.0` does, and one address allows only that one. A firewall must let `peer_port` through there.

The file list and hashes still come from Hugging Face, so a machine needs to reach it, and a gated model needs a token on each machine. If no machine has all of a checkpoint yet, each one downloads it. A GGUF that was joined from several files is always downloaded. Every machine involved needs MindCluster 0.6.2 or later.

The Models page and the deployment say which machine the files come from.

### Splitting a model across machines

A model too big for one machine can run on two or more, each holding an equal share. In Deploy, turn on **Split the model across** under the map. When no single machine will do, Deploy turns it on by itself. Splitting is experimental and has these limits:

- The machines need the same architecture and kind of GPU, and each uses the same GPU numbers, all of them free. They also need a private network between them that lets every port through, because SGLang's own traffic runs outside MindCluster's authenticated connection. That traffic stays on the network of the meeting address, and tensors use RDMA between the machines where NCCL finds it.
- Every machine needs a MindCluster version that starts split models together (0.5.1 or later). Update any that Deploy names.
- Voice, music, speech recognition, omni, image and video models run on one machine. Other library models and the built-in ones can be split.
- Each machine gets its own copy of the whole model, from another machine that has it or from Hugging Face, [whichever is faster](#copy-weights-between-machines). The model, its tokenizer, draft and adapters all use exact commits. Deploy pins them for you. For a built-in model, enter the commit under **More settings**.

The figures in Deploy are for one machine, the one with the least room.

Each machine first installs SGLang, downloads the model and checks it. One that's done shows `waiting` until the others are too, and holds its GPU meanwhile. Then all of them load at once. The first machine shows `ready` and takes the requests, and the others show `member`.

- If a machine can't get its part ready or load it, the others stop too and say which one it was. Fix the cause and choose **Deploy again**. What was downloaded is used again, so loading starts sooner.
- **Stop** works at any point. While the model is running, it waits for active requests to finish.
- When a running part fails, or its machine can't be reached for 15 seconds, the other parts drain and stop. Nothing restarts a split model by itself. Deploy it again once every machine is back.

From the command line, pass a document like this to `mindcluster group -`. For a library model, use `"profile": "card"`, the `card` that `mindcluster plan` returns, and its `settings` as `tuning`. Leave `revision` out.

```json
{
  "action": "deploy",
  "members": ["FIRST_PEER_ID", "SECOND_PEER_ID"],
  "id": "large",
  "profile": "gpt-oss",
  "runtime": "native",
  "install": "wheel",
  "sglang_version": "1.0.0",
  "revision": "REPLACE_WITH_40_HEX_DIGITS",
  "gpus": [0],
  "pp": 1,
  "port": 30000
}
```

The first member is rank zero. The machines meet at its address, on the first free port from 28000, 28010 and so on, and SGLang uses the seven ports after it as well. Add `"rendezvous": "rank-zero.lan:50000"`, or **Meeting address** under More settings, to choose another address, for example on a faster network. Each native machine finds the interface it reaches that address through and sets `GLOO_SOCKET_IFNAME`, `NCCL_SOCKET_IFNAME` and `NCCL_SOCKET_FAMILY` for SGLang. If the daemon's environment has any of these, its value is used instead. `pp` is the number of pipeline stages, and the tensor-parallel width is the total number of GPUs divided by it. Docker needs an image given by its digest. Stop with `action: "stop"` and the same `id` and `members`.

### Two-host NCCL check

Run this separately from inference on a trusted private network. It needs CUDA 13 and working GPU drivers on both machines. The hosts must be able to run the same Linux executable and library. The test uses GPU 0 in the visible device list on each machine. It allocates two 64 MiB GPU buffers plus CUDA and NCCL runtime overhead. It leaves existing workers in place.

From the source directory on the first host, build the small test against the same NCCL package selected by SGLang 1.0.0 on ARM64.

```sh
uv pip install --no-deps --target build/nccl-test nvidia-nccl-cu13==2.30.7
g++ -O2 -std=c++20 tests/nccl_smoke.cpp -I/usr/local/cuda/include \
    -Ibuild/nccl-test/nvidia/nccl/include -L/usr/local/cuda/lib64 \
    -Lbuild/nccl-test/nvidia/nccl/lib -Wl,-rpath,'$ORIGIN/nvidia/nccl/lib:/usr/local/cuda/lib64' \
    -l:libnccl.so.2 -lcudart -o build/nccl-test/nccl_smoke
timeout 60 build/nccl-test/nccl_smoke local
```

A local pass checks CUDA and collective correctness with a single participant. It gives no network throughput measurement. For two ranks, use a verified SSH host with a working noninteractive login, Python 3, and a temporary directory that allows execution. Identify the IPv4 bootstrap interfaces with `ip -br -4 address` on both machines. Use `rdma link show` to identify active RDMA adapters. Replace the host and interface names in this example.

```sh
python3 tests/nccl_pair.py user@peer --local-if eth0 --remote-if eth0 --transport Auto
python3 tests/nccl_pair.py user@peer --local-if eth0 --remote-if eth0 --transport Socket
python3 tests/nccl_pair.py user@peer --local-if eth0 --remote-if eth0 --transport IB
```

Start with `Auto` to let NCCL choose the transport and GID. The test pins only the IPv4 bootstrap interfaces in this mode. Check both logs for `Using network IB` and the selected GID before relying on RDMA. Use `Socket` for a TCP baseline and `IB` to require RDMA. A split model picks this interface by itself, from its meeting address. To choose another for native workers, set `NCCL_SOCKET_IFNAME='=eth0'` and `NCCL_SOCKET_FAMILY=AF_INET` in each daemon's launch environment, substituting that host's interface. Leave GID selection automatic when it works.

Use `--identity /path/to/key` for a non-default SSH identity. The runner transfers the binary and NCCL library to a private temporary directory and sends the NCCL bootstrap ID through SSH. The payload uses the requested NCCL transport. For matching adapter names on both hosts, `--hca` accepts a comma-separated list. Pass `--gid-index` only when both hosts have a known matching RoCE GID index. The runner sets a two-minute timeout per process and saves separate rank logs under `build/nccl-test`.

Require `PASS` and `world=2` on both ranks. Confirm the selected network in the NCCL logs. The test checks every output element after repeated all-reduce, all-gather and reduce-scatter at 4 KiB, 1 MiB, 16 MiB and 64 MiB. Reported algorithm bandwidth is the full tensor size divided by average wall time per operation, in decimal GB/s. It is a smoke measurement, sensitive to concurrent workloads. A passing collective test still needs a separate SGLang model launch for inference qualification.

## Consistency and memory

A connected component elects its lowest reachable node ID as coordinator, which grants the locks that keep a conversation's turns in order. The coordinator can change while a turn holds a lock, for example when a peer with a lower ID comes back or the coordinator restarts. Before it grants a lock, the coordinator asks the other peers whether they hold or granted one for that conversation, and waits while one does. If a peer finished a turn under another coordinator in the last `peer_timeout_ms`, the coordinator first copies that peer's writes. A peer that doesn't answer within 2 seconds counts as holding no lock. The peer that receives a request chooses the worker itself, using load, available memory and recent tenant-scoped prefix fingerprints from heartbeats, plus its own requests still in flight. It doesn't ask the coordinator. The worker's local reservation is authoritative. Replication and coordination operate outside the response token stream.

Peer updates carry an origin, sequence number and hybrid logical timestamp. A complete turn is one transaction. Peers exchange per-origin cursors and merge missing events. Equal timestamps use origin ID as a stable ordering key. The same conversation on disconnected components can acquire two independent continuations. Both become visible in the merged timeline. A model cannot see turns from an unreachable component until reconnection. Check `pending`, `behind`, `last_seen` and the per-origin `versions` map in status.

Automatic extraction runs asynchronously after a completed stored text response. Editing and forgetting are available in Memory or with `mindcluster --user alice memory`, `edit` and `forget`. An optional `app` selects the application ID returned by `applications`. A memory with a conversation ID is local to that conversation. Summaries cover an item prefix and are discarded from recall when the prefix digest changes. Response chains are summarized the same way. The compaction threshold is a byte budget, not an exact tokenizer count. Raw history and stored response inputs remain available. Extraction jobs commit locally with the response. The originating peer retries interrupted or unavailable inference with backoff. Inspect `extraction_backlog` on that peer. Disabling extraction pauses the queue.

### Inspect a saved chat

In **Memory**, select the application and user. When the cluster has users, select whose memory to show. The queue status is local to this peer. Select a learned entry to see its source conversation and response ID. The CLI returns the same provenance through `source_conversation` and `source`. The `extraction.pending` count includes the `retrying` subset. Malformed extraction results retry with backoff. A malformed summary leaves the previous summary and uncovered turns in context. Context can still exceed the worker limit if compaction repeatedly fails.

### Tune agent routines

Set `agent_concurrency` in the daemon configuration to an integer from 1 through 16. The default is 4. It limits how many scheduled routines the daemon runs at once, across all the agents it owns. Chats and **Run now** don't count toward it. When every slot is busy, due routines wait in order of when they were due. A waiting routine keeps its place and isn't skipped. Restart the daemon to change the limit. `mindcluster status` shows the value in effect as `options.agent_concurrency`. Each running routine sends its own inference requests, so leave room in the model worker's capacity.

Set `agent_run_history` to an integer from 20 through 100000 to choose how many runs each daemon keeps per agent. The default is 500. Every peer keeps a copy of each agent's activity and applies its own setting to it, at startup and then every 10 seconds. Older finished runs are deleted. A run in progress is never deleted. The deletion isn't replicated, so give every peer the same value if their Activity views should match. The workspace shows the newest 100 runs.

### Tune asynchronous extraction

Set `extraction_concurrency` in the daemon configuration to an integer from 1 through 16. The default is 4 per originating peer. Restart the daemon to change it. Use 1 to serialize local jobs, or `extract: false` to pause extraction. Peers running the new build use a dedicated authenticated peer operation for background inference. Upgrade both the originating and serving peers before benchmarking.

While a peer is handling foreground Responses requests, it starts an extraction only if none of its own jobs is already active. After 150 ms without foreground requests the remaining pool can process the backlog. Work already in inference continues. At placement and again at host reservation, an extraction can start only while total active requests are below half the worker capacity, rounded down with a minimum of one. On an eight-slot worker a fourth background request may start when three requests are active. A single-slot worker has no capacity to reserve for foreground traffic while extraction is running.

The **Cluster** view shows pending and active extraction counts under **Peer details**. The same counts appear in `mindcluster status` as `peers[<id>].extraction_backlog` and `peers[<id>].extraction_active`. Pending includes jobs currently being processed and those waiting to retry. Active counts local job claims even when inference is routed elsewhere. Trust a remote count only while that peer is online. Both counts are snapshots. A completed response can be available on every peer before its memories are extracted.

A full worker causes a short deferral of approximately 250 ms. Inference failures retain exponential backoff. Each job has a process-local claim and a durable SQLite queue entry. The origin commits the derived records and removes the job in one transaction. A restart releases claims and allows unfinished jobs to be retried. The scheduler never combines prompts from separate jobs.

See the [extraction benchmark](extraction-performance.md) for the measured trade-offs.

### Recall and branching

For new managed turns, the daemon presents memories newest first and describes that order to the model. Automatically extracted records use their original response's logical timestamp. Manual edits use the edit time. Older records without a source timestamp use the stored record timestamp. Corrections can coexist with earlier values. To remove an obsolete record from recall, forget that record as well.

A fact stated again doesn't add a second copy. The existing record moves to the front with the new statement's timestamp and keeps its ID, so branches that already used it still do. Forgetting or editing a record removes its wording from recall, and nothing said before that change can teach it again, even an extraction that was still running. Saying the fact again in a later turn teaches it again. Forgets made by earlier versions block only statements made before the upgrade.

Recall budgets 8,192 bytes of memory text before JSON encoding. When records exceed the budget, up to half is reserved for recent entries. The remaining candidates are ranked by the number of distinct matching words in the current user input, breaking ties by recency. The selected records are presented in recency order. The matcher uses simple word boundaries and ASCII case folding. It can miss paraphrases. Very large records may be skipped. See [sustained memory tests](memory-soak.md) for measured limitations.

**Branch here** copies the saved items through a completed assistant reply into a new chat. Item IDs are fresh. Tool call links are preserved. The copy has independent history and summaries and uses current global memories. The original chat's local notes stay with that chat. The copied messages can still contain facts mentioned in the original conversation.

```sh
mindcluster --user alice branch '{"id":"conv_...","through":"msg_...","label":"Alternative"}'
```

For exact response ancestry use `previous_response_id` instead. Only memory references recorded on the parent and still matching their original content are reused. Older stored responses without references replay their original items without injecting newly learned memories. Prior messages can themselves mention forgotten facts.

A stored response keeps only its own input and points to the response it continues, so a chain is replayed from all of its ancestors. Long chains are compacted like conversations. Each summary belongs to the response it was made for, and every branch from that point reuses it. Deleting a response breaks every chain that continues it: continuing or listing `input_items` for those responses returns `409 chain_broken`. A chain that starts from a conversation response replays that conversation's earlier items as they are now, so items deleted since then are left out. Upgrade every peer: an older peer returns 400 when it replays a chain stored by an upgraded peer. Responses stored by older versions keep working after an upgrade.

**Peer sync pending** indicates an offline peer or observed replication lag. The indicator uses periodic status updates. A private chat keeps its unsaved messages in the window for follow-up requests, which may still run on a paired inference worker. Switching chats clears the draft.

See [Managed memory validation](managed-memory-validation.md) for the two-host acceptance workflow.

## Live acceptance

Use the [model card GPU validation plan](model-card-validation.md) for quantized checkpoints, Multi-LoRA, speculative decoding, Transformers fallback and Omni. The general SDK suite below covers the baseline text profile.

Install the Python SDK in the test interpreter. With the deployed model ready, use the same profile directory as the daemon.

```sh
export MC_LIVE_URL=http://127.0.0.1:9091
export MC_LIVE_KEY_FILE="$MINDCLUSTER_HOME/app.key"
export MC_LIVE_MODEL=qwen3-small
ctest --test-dir build -R '^gpu$' -V
```

Use a private, idle test instance. The suite sends stateless requests through the OpenAI Python SDK. It checks text generation, streamed deltas, long prefix reuse, isolation across users, and 16 requests at concurrency four. On Qwen3 it also checks strict JSON output and a required function call with result replay. Timing starts at submission and ends at the first visible text delta. The first long request follows a short generation check and can share a few initial tokens with it.

For an upgrade check, deploy the small model with `sglang_version` set to `0.5.23`, run the suite, drain and deploy `1.0.0` at the same model revision, then run the suite again. Drain, roll back and verify the original package inventory and model revision before repeating the suite. Use a separate test instance for deliberate startup failures. Run Qwen3 on both Spark and x86-64 CUDA hardware. Repeat on a sufficiently large host with the GPT-OSS alias `gpt-oss`. Validate multi-host rank loss and recovery separately.

The CLI emits JSON or one SSE payload per line with `--stream`. Exit codes are 0 for success, 2 for argument problems, 3 for HTTP client errors and 4 for service or stream failure. Set timeouts in milliseconds. An HTTP timeout does not roll back a submitted deployment. Inspect status before retrying.

### Two-Spark inference comparison

Use two idle, paired GPUs and the same native runtime, model commit, token pool and scheduler capacity in each run. Keep the benchmark client on the same peer. Record the idle values of `MemTotal` and `MemAvailable` from `/proc/meminfo` before starting each configuration. On a Spark the difference is host-wide unified memory usage, including CPU processes. Treat the change from idle as an estimate of the deployment footprint.

1. Start the small validation profile on the first peer only. Wait for `ready`.
2. Deploy the same alias and revision on the other peer. Wait for both to be ready. Check the per-peer request counts in the results to verify that both replicas served the burst.
3. Stop both replicas and wait for both stops to finish. Use the [example for splitting a model](#splitting-a-model-across-machines) with `profile` set to `qwen3-small`, the small model revision, a new alias and `pp` set to 1. The two GPUs form a tensor-parallel group. Expect `ready` on rank zero and `member` on rank one.
4. Stop the group and repeat with a new alias and `pp` set to 2. This forms a two-stage pipeline. Verify the worker's local `/server_info` fields `tp_size`, `pp_size` and `nnodes` before each run. Capture `NCCL_DEBUG=INFO` with `NCCL_DEBUG_SUBSYS=INIT,NET` and a separate `NCCL_DEBUG_FILE` per process to check transport selection.

Run the following from the first peer after each setup, substituting the current alias, output file, peer SSH name and common bootstrap interface. Set `MINDCLUSTER_HOME` and put the local CLI on PATH. The script needs Python 3 on both peers and a verified SSH host key. For a non-default key add `--identity /path/to/key`.

```sh
python3 tests/distributed_bench.py user@peer --interface eth0 \
    --model qwen3-small --output single.json
```

The runner uses SSH only to read counters and the local Responses endpoint for inference. It sends stateless, bounded text requests, warms up kernels, then runs five trials. Each uses a new end user for a first and repeated prompt, a shared-prefix burst and a burst with separate user caches. The 96-token ceiling intentionally limits generation, so an incomplete terminal event at the length limit is expected. Timing ends at the first nonempty output text delta for TTFT and at stream close for throughput. For concurrent throughput divide total output tokens by batch wall time.

Results include each request, worker counts, token usage and 250 ms host samples. Network rates are directional. The runner sums active RDMA ports and converts their counters to bytes using the [Linux kernel counter definitions](https://cdn.kernel.org/doc/html/latest/admin-guide/abi-stable.html). It measures bootstrap interface traffic separately. Both include background traffic. Avoid adding a sender's transmit bytes to the matching receiver's bytes.

### GPT-OSS-120B on DGX Spark

Use a dedicated QA instance on each idle host. Pin the Transformers checkpoint
`openai/gpt-oss-120b` at `b5c939de8f754692c1647ca79fbf85e8c1e70f8a`.
The helper skips the duplicate checkpoint under `original/` and reconstructs
the hash-checked Harmony vocabulary from the pinned tokenizer for offline use.
Existing GGUF files are outside the deployment.

On native ARM64 with SGLang 1.0.0 or 1.0.1, deployment prepares the SM121 FlashInfer MoE
kernel before loading the model. Model cards with 4-bit experts use the same kernel
and get the same preparation: NVFP4 ones, and DeepSeek V4, GPT-OSS and Bailing V3 as
their makers publish them. Allow several minutes for a cold compile. Each compile
job takes about 6.5 GB, so at most four run at once, or fewer when less memory is
free. Kernels compiled during startup, with the weights loaded, use at most two jobs
where the GPU shares the system's memory. Set `MAX_JOBS` in the daemon's environment
to choose the number yourself for those.
Use the same CUDA toolkit path and cache directories on subsequent launches.
The kernel goes where SGLang loads it from: `~/.cache/sglang/.cache/flashinfer`,
or under the folder `FLASHINFER_WORKSPACE_BASE` names if the daemon's
environment sets it. Each new runtime environment compiles the kernel once, in
about 12 minutes on a GB10.
The Spark launch reads one shard at a time with mmap disabled to avoid retaining
private copies in unified memory. It uses a 0.91 static memory fraction, a
147,456-token pool, 4,096-token prefill chunks and at most eight running requests.
The pool is shared across requests. Check `MemAvailable` on each host and the
worker's local `/server_info` under `internal_states[0].memory_usage` for the
actual capacity. Avoid co-locating other large workloads.

```sh
mindcluster worker '{"action":"deploy","id":"gpt-oss","profile":"gpt-oss","runtime":"native","sglang_version":"1.0.0","install":"wheel","revision":"b5c939de8f754692c1647ca79fbf85e8c1e70f8a","gpus":[0],"port":31000,"capacity":8,"startup_seconds":1800}'
```

Once ready, run the checks from the source directory with `MINDCLUSTER_HOME`
set to the private daemon directory. Use a Python environment with the
`tokenizers` package, such as the provisioned worker environment.

```sh
model=gpt-oss
tokenizer="$MINDCLUSTER_HOME/models/$model/weights/tokenizer.json"
python3 tests/gpt_oss_live.py smoke --model "$model" --tokenizer "$tokenizer"
python3 tests/gpt_oss_live.py load --model "$model" --tokenizer "$tokenizer" --clients 4 --duration 120
python3 tests/gpt_oss_live.py context --model "$model" --tokenizer "$tokenizer"
```

Repeat after stopping the single worker and deploying a group with the same
profile and revision, a distinct alias, two members and `pp` set to 1.
Run from the first rank. Keep the client count and generation caps constant.
The load phase issues closed-loop streaming requests until the duration expires
and waits for outstanding calls. Output capped by the token limit is counted
separately. TTFT includes reasoning time until the first visible text delta.
When the upstream Harmony stream reports zero usage, the benchmark returns
null for server throughput and cache fraction. The tokenizer separately counts
visible output and user text, excluding hidden reasoning and template overhead.
The context probe retrieves a marker near the start of repeated filler, which
tests transport and retrieval rather than general long-document quality.

See the [two-Spark GPT-OSS validation results](gpt-oss-validation.md) for
measured throughput, practical prompt lengths and worker-loss recovery.
