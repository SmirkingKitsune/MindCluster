"""Long streams must not hold up other requests, on either listener."""

from common import *
import http.client
import subprocess
import threading


def online(node, peer):
    return node.admin("status")["peers"][peer]["online"]


def active(node, model, seen_by=None):
    """Streams running on `node`'s worker, as `seen_by` sees them through heartbeats."""
    return (seen_by or node).admin("status")["peers"][node.id]["workers"][model][
        "active"
    ]


def pair(a, b, model):
    b.admin("pair", a.admin("invite"))
    wait(lambda: online(a, b.id) and online(b, a.id))
    wait(lambda: any(m["id"] == model for m in a.call("/v1/models")["data"]))


def stream(node, model, results, i):
    """Stream one response through `node`. Records status, completion, seconds, body and Retry-After."""
    begin = time.monotonic()
    c = http.client.HTTPConnection("127.0.0.1", node.cfg["port"], timeout=60)
    c.request(
        "POST",
        "/v1/responses",
        json.dumps({"model": model, "input": "x", "stream": True}),
        {
            "Authorization": "Bearer " + node.key,
            "Content-Type": "application/json",
            "X-MindCluster-User": "u",
        },
    )
    r = c.getresponse()
    body = r.read().decode()
    results[i] = (
        r.status,
        "response.completed" in body,
        time.monotonic() - begin,
        body,
        r.getheader("Retry-After"),
    )
    c.close()


def start(node, model, count):
    results = [None] * count
    threads = [
        threading.Thread(target=stream, args=(node, model, results, i))
        for i in range(count)
    ]
    for t in threads:
        t.start()
    return threads, results


def seconds(f):
    begin = time.monotonic()
    f()
    return time.monotonic() - begin


def health(node):
    urllib.request.urlopen(node.url + "/health", timeout=30).read()


def watch(node, peer, threads):
    """Samples whether `node` sees `peer` online until the streams end."""
    samples = []
    while any(t.is_alive() for t in threads):
        samples.append(online(node, peer))
        time.sleep(0.15)
    for t in threads:
        t.join()
    return samples


# 1. More streams than the daemon once had threads for (24 on the API listener, 16 on
# the peer listener), forwarded from A to B. They must all run at once, while other
# requests on both nodes answer at once and A keeps seeing B online. The fixed pools
# made /health wait for the streams, and A's heartbeats to B queued behind them until
# A took B for offline and answered the waiting requests with "Model not found".
delay = 6
a = Node(fake_model="local", extract=False)
b = Node(fake_model="slow", extract=False, capacity=128, fake_delay_ms=delay * 1000)
pair(a, b, "slow")
count = 48
threads, results = start(a, "slow", count)
wait(lambda: active(b, "slow") == count, timeout=4)
assert seconds(lambda: health(a)) < 0.5
assert seconds(lambda: health(b)) < 0.5
assert seconds(lambda: a.call("/v1/responses", {"input": "x", "model": "local"})) < 0.5
samples = watch(a, b.id, threads)
assert all(samples), f"A saw B offline in {samples.count(False)}/{len(samples)} samples"
failed = [r[:3] for r in results if not (r[0] == 200 and r[1])]
assert not failed, failed
assert max(r[2] for r in results) < delay + 2, sorted(r[2] for r in results)
print(f"{count} forwarded streams ran at once; other requests answered at once")
a.stop()
b.stop()

# 2. A listener refuses requests beyond request_threads at once with 503 and Retry-After,
# instead of queueing them behind streams. Heartbeats and conversation leases may run
# past the limit. Each listener has its own limit.
c = Node(
    fake_model="slow", extract=False, capacity=16, fake_delay_ms=4000, request_threads=4
)
d = Node(fake_model="local", extract=False)
pair(d, c, "slow")
assert c.admin("status")["options"]["request_threads"] == 4
assert d.admin("status")["options"]["request_threads"] == 1024
# Four streams from D take C's four peer threads.
threads, results = start(d, "slow", 4)
wait(lambda: active(c, "slow") == 4, timeout=3)
late = [None]
stream(d, "slow", late, 0)
status, _, took, body, _ = late[0]
assert status == 503 and json.loads(body)["error"]["code"] == "busy" and took < 1, late
# C's API listener has threads of its own.
assert seconds(lambda: health(c)) < 0.5
samples = watch(d, c.id, threads)
assert all(samples), f"D saw C offline in {samples.count(False)}/{len(samples)} samples"
assert all(r[0] == 200 and r[1] for r in results), [r[:3] for r in results]
# Four streams on C's own API take its four API threads. Even /health is then refused.
# Ask D for C's load, since a status request to C would take one of them. D learns it
# from C's heartbeats, so first wait until D has seen the streams above end. Otherwise
# their count still stands and the wait below passes before C's own streams have begun.
wait(lambda: active(c, "slow", seen_by=d) == 0)
threads, results = start(c, "slow", 4)
wait(lambda: active(c, "slow", seen_by=d) == 4, timeout=3)
try:
    health(c)
    raise AssertionError("expected 503")
except urllib.error.HTTPError as e:
    assert e.code == 503 and e.headers["Retry-After"] == "1"
    assert json.load(e)["error"]["code"] == "busy"
# The peer listener still answers: D keeps seeing C online and reaches C's model.
samples = watch(d, c.id, threads)
assert all(samples), f"D saw C offline in {samples.count(False)}/{len(samples)} samples"
assert all(r[0] == 200 and r[1] for r in results), [r[:3] for r in results]
assert d.call("/v1/responses", {"input": "x", "model": "slow"})["status"] == "completed"
health(c)
print("Requests beyond request_threads are refused at once; heartbeats still run")
c.stop()
d.stop()

# 3. request_threads must be an integer from 4 through 16384.
for bad in (3, 16385, 8.5, "64"):
    config = Path(tmp.name) / "bad.json"
    config.write_text(
        json.dumps(
            {"fake": True, "port": port(), "peer_port": port(), "request_threads": bad}
        )
    )
    out = subprocess.run(
        [daemon, "--config", config, "--data", Path(tmp.name) / "bad"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert out.returncode and "request_threads" in out.stderr, (bad, out.stderr)
print("Invalid request_threads is refused at startup")
