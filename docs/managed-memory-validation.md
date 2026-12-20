# Managed memory on two DGX Sparks

On 16 December 2026, both Sparks ran independent GPT-OSS-120B replicas with native SGLang 1.0.0. Each Linux ARM64 host had one GB10. Both workers used the same verified weights at revision `b5c939de8f754692c1647ca79fbf85e8c1e70f8a`. All data was synthetic. The two dedicated profiles used `extract: true` and a deliberately small `compact_bytes` threshold of 1,600 to exercise multiple summary updates.

## Observations

| Check | Result |
| --- | --- |
| Automatic extraction | A single request produced one global preference for millimeters and one chat-only bench name. Both referenced the originating response and conversation. |
| Cross-conversation recall | A new conversation entered through the other peer recalled the units and omitted the local name. |
| Rolling summary | Coverage grew from 6 to 19 items. All 26 original items remained readable. The final answer recovered an identifier absent from both the visible tail and extracted records. Deleting a covered item on the other peer invalidated the summary. Stored response inputs retained their original history. |
| Branches | Two siblings and a descendant retained their own paths. A saved fork copied three items through the selected reply with fresh IDs. Continuing it left the parent unchanged. |
| Partition | Two concurrent writes succeeded on opposite sides. A shared three-item history converged to nine items with both turns intact. Each original response kept its own input. A forgotten note remained absent and the next answer recalled both results. |
| Privacy | A managed control recalled a random label. Another user and application could neither retrieve the control nor recall its label. Default and explicit stateless requests returned no label, had no retrievable response on either peer and advanced no event cursors. |
| Desktop | Headless Electron streamed a real reply, branched from it, displayed learned records and provenance, showed pending sync during a split, cleared the warning after reconnect and opened a private chat without recall. |

Two real failures informed the fixes. Reasoning text was being concatenated with the extraction JSON. A plain-text refusal then replaced a valid summary in a separate test. The daemon now reads message text separately, extracts from the current user input and checks completed JSON results. Failed extraction remains queued. Invalid summary output keeps the last valid summary and replays the remaining turns. A syntactically valid summary can still omit or misstate facts. Inspect the source items when precision matters.

The privacy check searched for a literal synthetic marker in seven files per peer while the daemons were running. These were SQLite, WAL, shared memory, worker configuration, performance profiles, the SGLang log and the daemon log. The marker was absent. This check covers those application files and the tested API behavior. It cannot certify erasure from volatile caches, swap, external infrastructure or backups. Stored conversations are subject to the [documented retention limits](../README.md#storage-and-trust).

## Reproduce

Use two dedicated test profiles on a trusted network. The suite creates persistent synthetic conversations and a temporary application key, changes test records, and disconnects peer traffic. Keep other clients idle for the replication checks. The built-in CPU regression needs no GPUs and runs with `ctest --test-dir build -R '^managed$' --output-on-failure`.

1. Choose two distinct LAN IPv4 addresses. On each host set `port` to 19391, `peer_bind` to that host’s LAN address and `peer_port` to 19392. Keep both application listeners on loopback. Set the first peer’s `advertise` to `https://FIRST_IP:19393` and the second’s to `https://FIRST_IP:19394`. Both URLs point to the first host. Set the extraction and compaction options above. Route daemon logs to `daemon.log` in the parent of each data directory.
2. On the first host start the relay below before [pairing](operations.md). It forwards opaque TLS traffic from the two specified addresses. Only peer traffic passes through the relay. The SSH tunnel takes client requests to the second daemon even during a split.
3. Pair the daemons and deploy the same model as `gpt-oss` on both. Wait for both workers to become ready. Build the desktop before its test. Run the checks from the repository root on the first host with an absolute marker path shared by the test and relay.

```sh
export MINDCLUSTER_HOME=/path/to/first-qa/data
export MC_TEST_PARTITION_MARKER="$MINDCLUSTER_HOME/../split"
export MC_MEMORY_PEER=http://127.0.0.1:19395
python3 tests/memory_relay.py FIRST_IP SECOND_IP &
relay=$!
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:19395:127.0.0.1:19391 SECOND_HOST &
tunnel=$!

# After pairing and deployment
python3 tests/managed_live.py privacy compact branches fork recall partition scan
node desktop/memory-live.cjs
```

Run `python3 tests/managed_live.py scan` on the second host with its own `MINDCLUSTER_HOME` while its daemon is still running. The first host's script can also be piped to `python3 - scan` over SSH. Check for zero extraction backlog and replication lag on both hosts. Stop the QA workers and daemons, then stop the two background processes with `kill "$relay" "$tunnel"`. If a test was interrupted during a split, clear the dedicated marker before waiting for convergence.

Each test uses a fresh user except the desktop, which uses the local Desktop application and user. Live outputs vary by model and runtime. These runs establish functional behavior for the tested prompts and split, without measuring general recall accuracy or long-term reliability.
